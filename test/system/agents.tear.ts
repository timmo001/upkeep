/**
 * Wave 3's milestone, an agent asks and is answered, over the real server
 * and two real workers talking over real WebSockets, as a local-host suite
 * (`local.ts` says why). The server keeps its store and a real git wiki,
 * cloned from a bare remote, in a temporary folder. Each worker is the
 * binary's own runtime in a Bun process (`local-worker.ts`), running W2's
 * headless runner, its relay and, on `worker-a` only, its Inbox door.
 *
 * Nothing reaches this machine's own OpenCode or Inbox. Each worker's
 * OpenCode is W2's in-memory stand-in behind a real HTTP server here, found
 * through the registration in the worker's own `XDG_STATE_HOME`. Its Inbox
 * is W2's stand-in `FakeInbox`, served over a real loopback socket that the
 * registry under each worker's own `HOME` names. As the live Inbox does,
 * the stand-in gives a message with a question block its question, keyed
 * `q-<message>`.
 *
 * Each trial runs every scenario once, in an order the seed picks, and each
 * call to the server draws its ids from a `Random` seeded by the trial:
 *
 * - `inboxReply`: a builder session under Kestrel's work asks an urgent
 *   question, which the Inbox door sends; his answer in the Inbox is read
 *   by the door's watcher (every 30 seconds), answers the held item and
 *   wakes the session with it, and the question isn't withdrawn.
 * - `dashboardAnswer`: the same, answered in the dashboard instead: the
 *   session is woken and the Inbox question is withdrawn, once.
 * - `child`: a session started from another, on the other worker, has its
 *   parent's coordinator and work.
 * - `compact`: Kestrel's own session is compacted through the worker's
 *   OpenCode, and the brief the plugin then reads, with a plugin token over
 *   HTTP, has Kestrel's open work and its wiki pages, and no one else's.
 * - `agentStep`: a by-hand run fails, `heal` is fired by it and sends it to
 *   an investigator, so an `agent` step runs on a worker with its worker
 *   token: the session starts under the failed run's coordinator, in the
 *   heal run's name.
 *
 * Across the trial: every answer reaches its session exactly once, no
 * session is unowned, and no Inbox question is withdrawn twice.
 */
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { Service as Held } from "@upkeep/api/held/Service";
import {
  AutomationId,
  CoordinatorId,
  type HeldId,
  MachineId,
  RepoSlug,
  type SessionId,
  type WorkId,
} from "@upkeep/api/ids";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { rpcPath } from "@upkeep/api/protocol";
import { Fired } from "@upkeep/api/runs/Schema";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { ServerRpcs } from "@upkeep/api/server";
import type { Owner, StartSpec } from "@upkeep/api/sessions/Schema";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Service as Work } from "@upkeep/api/work/Service";
import { FakeOpenCode, register } from "@upkeep/opencode-client/testing";
import { seedToken } from "@upkeep/server/tokens/testing";
import { FakeInbox } from "@upkeep/worker/door/testing";
import {
  Effect,
  Exit,
  FileSystem,
  Layer,
  ManagedRuntime,
  Random,
  Redacted,
  Schema,
  Scope,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpServer,
} from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { fileURLToPath } from "node:url";
import {
  io,
  removeTrial,
  roomOn,
  type ServedOpenCode,
  type ServerLayer,
  serveOpenCode,
  serverLayer,
  spawnBun,
  waitFor,
} from "./local.ts";

const scenarios = [
  "inboxReply",
  "dashboardAnswer",
  "child",
  "compact",
  "agentStep",
] as const;

type Scenario = (typeof scenarios)[number];

type Act = { readonly op: Scenario };

interface State {
  readonly done: Array<Scenario>;
}

const machineId = Schema.decodeSync(MachineId);

const workerA = machineId("worker-a");
const workerB = machineId("worker-b");
const workers = [workerA, workerB] as const;

const kestrel = Schema.decodeSync(CoordinatorId)("kestrel");

const secretOf = (machine: MachineId) => `upk_${machine}-secret`;

/** The wiki's pages: Kestrel's own and its repository's, and one of Upkeep's that its brief must leave out. */
const wikiPages = {
  "coordinators/kestrel.md": "# Kestrel coordinator\n\nStanding notes.\n",
  "repos/timmo001/kestrel.md": "# Kestrel\n\nCameras and recordings.\n",
  "repos/timmo001/upkeep.md": "# Upkeep\n\nKeeps repositories current.\n",
  "automations/failing.md": [
    "---",
    "id: failing",
    "title: Failing",
    "description: A by-hand run that fails at once, for heal to settle",
    "coordinator: kestrel",
    "enabled: true",
    "when: any-time",
    "coalesce: none",
    "triggers:",
    "  - by-hand: {}",
    "steps:",
    "  - machine-stages:",
    "      stage: clean",
    "      machine: nowhere",
    "---",
    "",
    "Fails in its script check, before anything runs.",
    "",
  ].join("\n"),
  "automations/heal.md": [
    "---",
    "id: heal",
    "title: Heal",
    "description: Settle a failed run, or send it to an investigator",
    "coordinator: by-repo",
    "enabled: true",
    "when: any-time",
    "coalesce: none",
    "triggers:",
    "  - upkeep:",
    "      event: automation.failed",
    "steps:",
    "  - heal: {}",
    "  - agent:",
    "      role: investigator",
    "      prompt: section:heal",
    "      output: change",
    "      timeBox: 30",
    "---",
    "",
    "Consumes `automation.failed`.",
    "",
    "## Prompt: heal",
    "",
    "Find the cause of the failed run and, when you can't fix it, say so.",
    "",
  ].join("\n"),
} as const;

const kestrelPages = ["coordinators/kestrel", "repos/timmo001/kestrel"];

const compactCall = "POST api/session/:id/compact";

/** One worker's OpenCode: W2's stand-in, served over real HTTP. */
type OpenCode = ServedOpenCode;

/** An answer of his that must reach its session exactly once. */
interface Expected {
  readonly machine: MachineId;
  readonly session: SessionId;
  readonly text: string;
}

type Reply =
  | {
      readonly op: "inboxReply";
      readonly owner: string;
      readonly from: string | undefined;
      readonly choice: string | undefined;
      readonly delivered: number;
      readonly question: string | undefined;
    }
  | {
      readonly op: "dashboardAnswer";
      readonly from: string | undefined;
      readonly delivered: number;
      readonly question: string | undefined;
      readonly notes: ReadonlyArray<string>;
    }
  | {
      readonly op: "child";
      readonly parent: Owner;
      readonly child: Owner;
      readonly work: WorkId;
      readonly parentId: SessionId;
      readonly machine: string;
      readonly onItsWorker: boolean;
    }
  | {
      readonly op: "compact";
      readonly compacted: number;
      readonly state: string;
      readonly coordinator: string;
      readonly hasWork: boolean;
      readonly wiki: ReadonlyArray<string>;
    }
  | {
      readonly op: "agentStep";
      readonly role: string;
      readonly owner: string;
      readonly run: string | undefined;
    };

interface App {
  readonly folder: string;
  readonly base: string;
  readonly seed: string;
  readonly server: ManagedRuntime.ManagedRuntime<
    Layer.Success<ServerLayer>,
    Layer.Error<ServerLayer>
  >;
  /** Where the workers' processes live; closing it stops them. */
  readonly processes: Scope.Closeable;
  readonly opencode: ReadonlyMap<MachineId, OpenCode>;
  readonly inbox: FakeInbox;
  readonly inboxServer: BunServer;
  /** The plugin's token, as `upkeep pair` would give it. */
  readonly plugin: Redacted.Redacted;
  readonly expected: Array<Expected>;
  calls: number;
  turn: number;
  /** The latest scenario's reply, which `check` judges. */
  last: Reply | undefined;
}

interface Snap {
  readonly last: Reply | undefined;
  /** How many times each expected answer reached its session. */
  readonly deliveries: ReadonlyArray<{
    readonly text: string;
    readonly times: number;
  }>;
  readonly flagged: number;
  /** How many withdrawals each Inbox message got. */
  readonly withdrawals: Readonly<Record<string, number>>;
}

/** Runs `effect` against the server, its ids drawn from a `Random` seeded by the trial and the call's turn. */
const on = <A, E>(
  app: App,
  effect: Effect.Effect<A, E, Layer.Success<ServerLayer>>,
) =>
  app.server.runPromise(
    effect.pipe(Random.withSeed(`${app.seed}:${app.calls++}`)),
  );

/** `git` in `cwd`, as a test author who never signs. */
const git = (cwd: string | undefined, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const handle = yield* spawner.spawn(
        ChildProcess.make(
          "git",
          [
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
            ...args,
          ],
          { cwd, stdout: "ignore", stderr: "ignore" },
        ),
      );

      const code = yield* handle.exitCode;

      if (code !== 0)
        return yield* Effect.die(`git ${args.join(" ")} exited ${code}`);
    }),
  );

type BunServer = ReturnType<typeof Bun.serve>;

/** W2's Inbox stand-in, answering over a real loopback socket as the live Inbox does, at the port each worker's registry names. */
const serveInbox = (inbox: FakeInbox) => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (incoming) => {
      inbox.now = Date.now();

      const answer = inbox.http(
        incoming.method,
        new URL(incoming.url),
        await incoming.text(),
      );

      return answer === undefined
        ? new Response(null, { status: 503 })
        : new Response(answer.text, {
            status: answer.status,
            headers: { "content-type": answer.type },
          });
    },
  });

  inbox.port = server.port ?? 0;

  return server;
};

const messageOf = (app: App, message: string) =>
  [...app.inbox.threads.values()].flat().find((each) => each.id === message);

const questionState = (app: App, message: string) =>
  messageOf(app, message)?.questions.find(
    (question) => question.key === `q-${message}`,
  )?.state;

/** What Upkeep posted under `message`: in this suite, only withdrawals of its question. */
const withdrawalsOf = (app: App, message: string) =>
  [...app.inbox.threads.values()]
    .flat()
    .filter(
      (each) =>
        each.author === "agent" &&
        each.replyTo === message &&
        each.questions.length === 0,
    )
    .map((each) => each.body);

const delivered = (app: App, expected: Expected) =>
  app.opencode
    .get(expected.machine)
    ?.fake.prompts.filter(
      (prompt) =>
        prompt.session === expected.session &&
        prompt.text.includes(expected.text),
    ).length ?? 0;

const startWorker = async (
  app: Omit<App, "opencode">,
  machine: MachineId,
  tools: ReadonlyArray<string>,
): Promise<OpenCode> => {
  const dir = `${app.folder}/${machine}`;
  const config = `${dir}/worker.json`;
  const script = fileURLToPath(new URL("./local-worker.ts", import.meta.url));
  const opencode = serveOpenCode(new FakeOpenCode(machine));

  register(dir, opencode.server.url.origin);

  await io(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;

      yield* fs.writeFileString(
        config,
        JSON.stringify({
          tools,
          checkouts: {
            mirrors: `${dir}/git`,
            worktrees: `${dir}/worktrees`,
            remote: `file://${app.folder}/origins/{repo}.git`,
          },
        }),
      );

      // Where the door finds the Inbox: the registry under the worker's own HOME
      yield* fs.makeDirectory(`${dir}/.plannotator/inbox`, { recursive: true });
      yield* fs.writeFileString(
        `${dir}/.plannotator/inbox/inbox.json`,
        JSON.stringify({ v: 1, port: app.inboxServer.port }),
      );
    }),
  );

  await spawnBun(
    app.processes,
    script,
    [app.base, machine, secretOf(machine), config, String(process.pid)],
    {
      PATH: `${app.folder}/bin:${process.env.PATH ?? ""}`,
      HOME: dir,
      XDG_STATE_HOME: `${dir}/state`,
      XDG_CACHE_HOME: `${dir}/cache`,
      XDG_CONFIG_HOME: `${dir}/config`,
      XDG_DATA_HOME: `${dir}/data`,
    },
  );

  return opencode;
};

const open = async (ctx: { readonly seed: bigint }) => {
  const inbox = new FakeInbox();
  const inboxServer = serveInbox(inbox);

  const folder = await io(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const made = yield* fs.makeTempDirectory({ prefix: "upkeep-agents-" });
      const remote = `${made}/wiki.git`;
      const wiki = `${made}/wiki`;

      yield* fs.makeDirectory(`${made}/state`, { recursive: true });
      yield* fs.makeDirectory(`${made}/bin`, { recursive: true });

      for (const machine of workers)
        yield* fs.makeDirectory(`${made}/${machine}`, { recursive: true });

      // The door asks the command only when the Inbox's own routes fail, and nothing here reaches this machine's Inbox
      yield* fs.writeFileString(
        `${made}/bin/plannotator`,
        `#!/bin/sh\necho 'inbox_off: no Inbox here' >&2\nexit 1\n`,
        { mode: 0o755 },
      );

      yield* git(undefined, [
        "init",
        "--bare",
        "--quiet",
        "--initial-branch=main",
        remote,
      ]);
      yield* git(undefined, ["clone", "--quiet", remote, wiki]);

      for (const [file, text] of Object.entries(wikiPages)) {
        yield* fs.makeDirectory(
          `${wiki}/${file.split("/").slice(0, -1).join("/")}`,
          {
            recursive: true,
          },
        );
        yield* fs.writeFileString(`${wiki}/${file}`, text);
      }

      yield* git(wiki, ["add", "-A"]);
      yield* git(wiki, ["commit", "--quiet", "-m", "Start"]);
      yield* git(wiki, ["push", "--quiet", "-u", "origin", "HEAD:main"]);
      // The repository the failing automation is run for: any history will do
      yield* git(undefined, [
        "clone",
        "--bare",
        "--quiet",
        remote,
        `${made}/origins/timmo001/kestrel.git`,
      ]);

      return made;
    }),
  );

  const server = ManagedRuntime.make(serverLayer(folder));

  const base = await server.runPromise(
    HttpServer.addressFormattedWith(Effect.succeed),
  );

  const partial = {
    folder,
    base,
    seed: String(ctx.seed),
    server,
    processes: Effect.runSync(Scope.make()),
    inbox,
    inboxServer,
    plugin: Redacted.make(""),
    expected: [],
    calls: 0,
    turn: 0,
    last: undefined,
  };

  const issued = await server.runPromise(
    Effect.gen(function* () {
      for (const machine of workers)
        yield* seedToken({
          scope: "worker",
          machine,
          secret: secretOf(machine),
        });

      const infra = yield* Infra;

      return yield* infra.issueToken({
        name: "agents-plugin",
        scope: "plugin",
      });
    }),
  );

  const opencode = new Map<MachineId, OpenCode>([
    [workerA, await startWorker(partial, workerA, ["opencode", "plannotator"])],
    [workerB, await startWorker(partial, workerB, ["opencode"])],
  ]);

  const app: App = {
    ...partial,
    plugin: issued.secret,
    opencode,
  };

  await waitFor("both workers to connect", async () => {
    const all = await on(
      app,
      Effect.flatMap(Machines, (machines) => machines.list()),
    );

    const connected = all
      .filter((each) => each.connected)
      .map((each) => each.id);

    return workers.every((machine) => connected.includes(machine))
      ? true
      : undefined;
  });

  for (const machine of workers) await on(app, roomOn(machine));

  await waitFor("worker-a's Inbox door", async () => {
    const doors = await on(
      app,
      Effect.flatMap(Inbox, (each) => each.doors()),
    );

    return doors.some(
      (door) => door.machine === workerA && door.primary && door.reachable,
    )
      ? true
      : undefined;
  });

  return app;
};

const newWork = (app: App, title: string) =>
  on(
    app,
    Effect.flatMap(Work, (work) =>
      work.create({
        kind: "task",
        title,
        stages: ["build"],
        coordinator: kestrel,
      }),
    ),
  );

const start = (app: App, spec: StartSpec) =>
  on(
    app,
    Effect.flatMap(Sessions, (sessions) => sessions.start(spec)),
  );

const getHeld = (app: App, held: HeldId) =>
  on(
    app,
    Effect.flatMap(Held, (each) => each.get({ held })),
  );

/** A builder session under new Kestrel work on `worker-a`, which asks an urgent question, sent by the door. */
const asking = async (app: App, n: number) => {
  const work = await newWork(app, `Ship change ${n}`);

  const session = await start(app, {
    title: `Change ${n}`,
    role: "builder",
    why: "Makes a change and asks before shipping it",
    prompt: "Make the change, then ask before shipping it.",
    work: work.id,
    machine: workerA,
  });

  const item = await on(
    app,
    Effect.flatMap(Held, (held) =>
      held.hold({
        kind: "asks-you",
        coordinator: kestrel,
        title: `Ship change ${n}?`,
        summary: "The change is ready.",
        choices: [
          { id: "ship", label: `Ship it ${n}` },
          { id: "wait", label: `Wait ${n}` },
        ],
        recommendation: "ship",
        about: { session: session.id, work: work.id },
        urgent: true,
      }),
    ),
  );

  const sent = await waitFor(
    "the question to reach the Inbox",
    async () => (await getHeld(app, item.id)).sent,
  );

  return { session, item, sent };
};

const answeredBy = (app: App, held: HeldId, within: number) =>
  waitFor(
    "the item to be answered",
    async () => {
      const item = await getHeld(app, held);

      return item.state === "answered" ? item : undefined;
    },
    within,
  );

const reaches = (app: App, expected: Expected) =>
  waitFor("the answer to reach the session", () =>
    delivered(app, expected) > 0 ? true : undefined,
  );

const inboxReply = async (app: App): Promise<Reply> => {
  const n = ++app.turn;
  const { session, item, sent } = await asking(app, n);
  const label = `Ship it ${n}`;

  app.inbox.now = Date.now();
  app.inbox.person(
    sent.thread,
    label,
    { [`q-${sent.message}`]: label },
    {
      replyTo: sent.message,
    },
  );

  const expected = { machine: workerA, session: session.id, text: label };

  app.expected.push(expected);

  // The door's watcher looks every 30 seconds
  const answered = await answeredBy(app, item.id, 45_000);

  await reaches(app, expected);

  return {
    op: "inboxReply",
    owner: session.owner.coordinator,
    from: answered.answer?.from,
    choice: answered.answer?.choice,
    delivered: delivered(app, expected),
    question: questionState(app, sent.message),
  };
};

const dashboardAnswer = async (app: App): Promise<Reply> => {
  const n = ++app.turn;
  const { session, item, sent } = await asking(app, n);

  await on(
    app,
    Effect.flatMap(Held, (held) =>
      held.answer({ held: item.id, choice: "wait", from: "dashboard" }),
    ),
  );

  const expected = { machine: workerA, session: session.id, text: `Wait ${n}` };

  app.expected.push(expected);

  await reaches(app, expected);

  await waitFor("the Inbox question to be withdrawn", () =>
    questionState(app, sent.message) === "replaced" ? true : undefined,
  );

  const answered = await getHeld(app, item.id);

  return {
    op: "dashboardAnswer",
    from: answered.answer?.from,
    delivered: delivered(app, expected),
    question: questionState(app, sent.message),
    notes: withdrawalsOf(app, sent.message),
  };
};

const child = async (app: App): Promise<Reply> => {
  const n = ++app.turn;
  const work = await newWork(app, `Split change ${n}`);

  const parent = await start(app, {
    title: `Lead ${n}`,
    role: "builder",
    why: "Splits a change",
    prompt: "Split the change and hand part of it on.",
    work: work.id,
    machine: workerA,
  });

  const started = await start(app, {
    title: `Helper ${n}`,
    role: "quick",
    why: "Takes part of its parent's change",
    prompt: "Do your part.",
    parent: parent.id,
    machine: workerB,
  });

  const owner = await on(
    app,
    Effect.flatMap(Sessions, (sessions) =>
      sessions.ownerOf({ session: started.id }),
    ),
  );

  return {
    op: "child",
    parent: parent.owner,
    child: owner,
    work: work.id,
    parentId: parent.id,
    machine: started.machine,
    onItsWorker:
      app.opencode.get(workerB)?.fake.sessions.has(started.id) === true &&
      app.opencode.get(workerA)?.fake.sessions.has(started.id) === false,
  };
};

/** The brief as the plugin reads it after a compaction: `coordinators.brief` over HTTP with its own token. */
const briefAsPlugin = (app: App) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* RpcClient.make(ServerRpcs);

      return yield* client["coordinators.brief"]({ coordinator: kestrel });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        RpcClient.layerProtocolHttp({
          url: new URL(rpcPath, app.base).href,
          transformClient: (http) =>
            HttpClient.mapRequest(
              http,
              HttpClientRequest.bearerToken(Redacted.value(app.plugin)),
            ),
        }).pipe(
          Layer.provide(RpcSerialization.layerNdjson),
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
    ),
  );

const compact = async (app: App): Promise<Reply> => {
  const n = ++app.turn;
  const work: { readonly id: WorkId } = await newWork(app, `Open work ${n}`);
  const fake = app.opencode.get(workerA)?.fake;

  const session = await start(app, {
    title: "Coordinator: Kestrel",
    role: "coordinator",
    coordinator: kestrel,
    why: "Looks after Kestrel",
    prompt: "Look after Kestrel.",
    machine: workerA,
  });

  const before = fake?.count(compactCall) ?? 0;

  await on(
    app,
    Effect.flatMap(Sessions, (sessions) =>
      sessions.compact({ session: session.id }),
    ),
  );

  const after = await on(
    app,
    Effect.flatMap(Sessions, (sessions) =>
      sessions.get({ session: session.id }),
    ),
  );

  const brief = await briefAsPlugin(app);

  return {
    op: "compact",
    compacted: (fake?.count(compactCall) ?? 0) - before,
    state: after.state,
    coordinator: brief.coordinator.id,
    hasWork: brief.openWork.some((item) => item.id === work.id),
    wiki: brief.wiki.map(String).toSorted(),
  };
};

const agentStep = async (app: App): Promise<Reply> => {
  await on(
    app,
    Effect.flatMap(Runs, (runs) =>
      runs.queue({
        automation: AutomationId.make("failing"),
        fired: Fired.cases.ByHand.make({
          by: "cli",
          repo: RepoSlug.make("timmo001/kestrel"),
        }),
      }),
    ),
  );

  const started = await waitFor(
    "heal's investigator to start",
    async () =>
      (
        await on(
          app,
          Effect.flatMap(Sessions, (sessions) => sessions.list({})),
        )
      ).find((each) => each.role === "investigator"),
    45_000,
  );

  return {
    op: "agentStep",
    role: started.role,
    owner: started.owner.coordinator,
    run: started.owner.run,
  };
};

const scenario: Record<Scenario, (app: App) => Promise<Reply>> = {
  inboxReply,
  dashboardAnswer,
  child,
  compact,
  agentStep,
};

const close = async (app: App) => {
  await Effect.runPromise(Scope.close(app.processes, Exit.void));
  await app.server.dispose();
  await app.inboxServer.stop(true);

  for (const { server } of app.opencode.values()) await server.stop(true);

  await io(removeTrial(app.folder));
};

const observe = async (app: App): Promise<Snap> => {
  const flagged = await on(
    app,
    Effect.flatMap(Sessions, (sessions) => sessions.list({ flagged: true })),
  );

  const withdrawals: Record<string, number> = {};

  for (const list of app.inbox.threads.values())
    for (const message of list)
      if (message.author === "agent" && message.questions.length > 0)
        withdrawals[message.id] = withdrawalsOf(app, message.id).length;

  return {
    last: app.last,
    deliveries: app.expected.map((expected) => ({
      text: expected.text,
      times: delivered(app, expected),
    })),
    flagged: flagged.length,
    withdrawals,
  };
};

const system = host<App, Act, Reply, Snap>({
  open,
  act: async (app, a) => {
    app.last = await scenario[a.op](app);

    return app.last;
  },
  observe,
  close,
});

/** The latest scenario's reply, judged once, at the check after it. */
const judge = (reply: Reply) => {
  switch (reply.op) {
    case "inboxReply":
      expect(reply.owner, "inbox-asker-owned").toEqual(kestrel);
      expect(reply.from, "inbox-answer-from-inbox").toEqual("inbox");
      expect(reply.choice, "inbox-answer-choice").toEqual("ship");
      expect(reply.delivered, "inbox-answer-woke-once").toEqual(1);
      expect(reply.question, "inbox-question-stands").toEqual("closed");

      return;
    case "dashboardAnswer":
      expect(reply.from, "dashboard-answer-from-dashboard").toEqual(
        "dashboard",
      );
      expect(reply.delivered, "dashboard-answer-woke-once").toEqual(1);
      expect(reply.question, "dashboard-question-withdrawn").toEqual(
        "replaced",
      );
      expect(reply.notes, "dashboard-withdrawn-once").toEqual([
        "Answered in dashboard",
      ]);

      return;
    case "child":
      expect(reply.child.coordinator, "child-coordinator-inherited").toEqual(
        reply.parent.coordinator,
      );
      expect(reply.child.coordinator, "child-kestrel").toEqual(kestrel);
      expect(reply.child.work, "child-work-inherited").toEqual(reply.work);
      expect(reply.child.parent, "child-parent-linked").toEqual(reply.parentId);
      expect(reply.child.flagged, "child-not-flagged").toEqual(undefined);
      expect(reply.machine, "child-on-other-worker").toEqual(workerB);
      assert(
        reply.onItsWorker,
        "child-in-its-workers-opencode",
        "the child isn't in worker-b's OpenCode alone",
      );

      return;
    case "compact":
      expect(reply.compacted, "compact-reached-opencode").toEqual(1);
      expect(reply.state, "compact-compacting").toEqual("compacting");
      expect(reply.coordinator, "brief-coordinator").toEqual(kestrel);
      assert(reply.hasWork, "brief-open-work", "the new work isn't in it");
      expect(reply.wiki, "brief-wiki-remit").toEqual(kestrelPages);

      return;
    case "agentStep":
      expect(reply.role, "agent-step-session-started").toEqual("investigator");
      expect(reply.owner, "agent-step-failed-runs-coordinator").toEqual(
        kestrel,
      );
      assert(
        reply.run !== undefined,
        "agent-step-session-in-a-runs-name",
        "the session has no run",
      );
  }
};

export default test<Act, State, { system: typeof system }>({
  id: "agents",
  maxSteps: scenarios.length,
  hosts: { system },
  state: () => ({ done: [] }),
  choices(w) {
    return scenarios.flatMap((op) =>
      w.state.done.includes(op) ? [] : [choice<Act>({ op })],
    );
  },
  act(w, a) {
    w.state.done.push(a.op);
    w.hosts.system.send(a);
  },
  check(w) {
    const snap = w.snapshots.system;

    if (snap.last !== undefined) judge(snap.last);

    for (const each of snap.deliveries)
      assert(
        each.times === 1,
        "an-answer-reaches-its-session-once",
        `${each.text} reached it ${each.times} times`,
      );

    expect(snap.flagged, "no-session-unowned").toEqual(0);

    for (const [message, times] of Object.entries(snap.withdrawals))
      assert(
        times <= 1,
        "a-question-is-withdrawn-once",
        `${message} was withdrawn ${times} times`,
      );
  },
});
