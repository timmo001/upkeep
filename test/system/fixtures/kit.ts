/**
 * What the X2 system suites share: one app of the real server and two real
 * workers, as a local-host suite (`../local.ts` says why), with the stand-ins
 * for everything outside Upkeep. The server keeps its store and a git wiki,
 * cloned from a bare remote, in a temporary folder, on a clock the suite can
 * move. Each worker is the binary's own runtime in a Bun process
 * (`../local-worker.ts`); `worker-a` has OpenCode and the Inbox door,
 * `worker-b` OpenCode only. Each worker's OpenCode is W2's in-memory
 * stand-in behind a real HTTP server, and the Inbox is W2's `FakeInbox`,
 * served over a real loopback socket that each worker's registry under its
 * own `HOME` names. Nothing reaches
 * this machine's own OpenCode, Inbox or GitHub.
 */
import {
  type HeldId,
  type CoordinatorId,
  MachineId,
  RepoSlug,
  type SessionId,
} from "@upkeep/api/ids";
import { Service as Automations } from "@upkeep/api/automations/Service";
import type { CiChecks } from "@upkeep/api/infra/Schema";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { rpcPath } from "@upkeep/api/protocol";
import type { RunChange } from "@upkeep/api/runs/Schema";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { ServerRpcs } from "@upkeep/api/server";
import type { StartSpec } from "@upkeep/api/sessions/Schema";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Service as Work } from "@upkeep/api/work/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { FakeOpenCode, register } from "@upkeep/opencode-client/testing";
import { seedToken } from "@upkeep/server/tokens/testing";
import { FakeInbox } from "@upkeep/worker/door/testing";
import {
  Clock,
  Effect,
  Exit,
  FileSystem,
  Layer,
  ManagedRuntime,
  Predicate,
  Random,
  Redacted,
  Schema,
  Scope,
  Stream,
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
  movableClock,
  type MovableClock,
  type ServedOpenCode,
  type ServerLayer,
  serveOpenCode,
  serverLayer,
  spawnBun,
  waitFor,
} from "../local.ts";

export const machineId = Schema.decodeSync(MachineId);

export const workerA = machineId("worker-a");
export const workerB = machineId("worker-b");
export const workers = [workerA, workerB] as const;

export const secretOf = (machine: MachineId) => `upk_${machine}-secret`;

export const minute = 60_000;
export const hour = 60 * minute;
export const day = 24 * hour;

/** The wiki's pages by path, as the bare remote's first commit has them. */
export type Pages = Readonly<Record<string, string>>;

const filled = (text: string) =>
  text
    .replaceAll("<machine>", workerB)
    .replaceAll("<packages-repo>", "acme/packages")
    .replaceAll("<publish-workflow>", "Publish packages");

const catalogue = await io(
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFileString(
      fileURLToPath(new URL("../../../spec/automations.md", import.meta.url)),
    ),
  ),
);

/** Every built-in definition in `spec/automations.md`, with its placeholders filled, by id. */
export const definitions: ReadonlyArray<{
  readonly id: string;
  readonly text: string;
}> = [...catalogue.matchAll(/```markdown\n([\s\S]*?)\n```/g)]
  .map((match) => `${filled(match[1] ?? "")}\n`)
  .map((text) => ({ id: /^id: (.+)$/m.exec(text)?.[1] ?? "", text }));

export interface Options {
  /** Files the wiki starts with. */
  readonly pages?: Pages;
  /** Built-in definitions to put in the wiki, by id, or every one; the server loads them. */
  readonly automations?: ReadonlyArray<string> | "all";
  /** The repositories Settings tracks. */
  readonly repos?: ReadonlyArray<string>;
  /** What a GitHub pass counts for, in Settings. */
  readonly ciChecks?: CiChecks;
  /**
   * A GitHub stand-in's origin: the workers' requests for GitHub's API go
   * there, with a token from a stand-in `gh`.
   */
  readonly github?: string;
  /** Whether to start the two workers; without them only the server runs. */
  readonly workers?: boolean;
  /** Where the server's clock starts, as milliseconds from real time. */
  readonly clockOffset?: number;
}

type BunServer = ReturnType<typeof Bun.serve>;

/** One worker's OpenCode: W2's stand-in, served over real HTTP. */
export type OpenCode = ServedOpenCode;

export interface App {
  readonly folder: string;
  readonly base: string;
  readonly seed: string;
  readonly clock: MovableClock;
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
  /** Every change to a run since the server opened, oldest first. */
  readonly changes: Array<RunChange>;
  calls: number;
  turn: number;
}

/** Runs `effect` against the server, on its clock, with ids from a `Random` seeded by the trial and the call's turn. */
export const on = <A, E>(
  app: App,
  effect: Effect.Effect<A, E, Layer.Success<ServerLayer>>,
) =>
  app.server.runPromise(
    effect.pipe(
      Random.withSeed(`${app.seed}:${app.calls++}`),
      Effect.provideService(Clock.Clock, app.clock.clock),
    ),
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

/** The messages Upkeep sent to the Inbox, oldest first. */
export const sentToInbox = (app: App) =>
  [...app.inbox.threads.values()]
    .flat()
    .filter((message) => message.author === "agent");

export const messageOf = (app: App, message: string) =>
  [...app.inbox.threads.values()].flat().find((each) => each.id === message);

export const questionState = (app: App, message: string) =>
  messageOf(app, message)?.questions.find(
    (question) => question.key === `q-${message}`,
  )?.state;

/** What Upkeep posted under `message`: in these suites, only withdrawals of its question. */
export const withdrawalsOf = (app: App, message: string) =>
  [...app.inbox.threads.values()]
    .flat()
    .filter(
      (each) =>
        each.author === "agent" &&
        each.replyTo === message &&
        each.questions.length === 0,
    )
    .map((each) => each.body);

const startWorker = async (
  app: Omit<App, "opencode">,
  machine: MachineId,
  tools: ReadonlyArray<string>,
  github = "",
): Promise<OpenCode> => {
  const dir = `${app.folder}/${machine}`;
  const config = `${dir}/worker.json`;
  const script = fileURLToPath(new URL("../local-worker.ts", import.meta.url));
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
            // Never github.com, which is where a checkout clones from by default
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
    [app.base, machine, secretOf(machine), config, String(process.pid), github],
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

/** The server over a store and a git wiki, and, unless left out, both workers connected and the Inbox door up. */
export const openApp = async (
  ctx: { readonly seed: bigint },
  options: Options = {},
): Promise<App> => {
  const inbox = new FakeInbox();
  const inboxServer = serveInbox(inbox);

  const folder = await io(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const made = yield* fs.makeTempDirectory({ prefix: "upkeep-x2-" });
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

      if (options.github !== undefined)
        yield* fs.writeFileString(
          `${made}/bin/gh`,
          "#!/bin/sh\necho gh-stand-in-token\n",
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

      // The server's own git calls sign nothing and name an author here
      yield* git(wiki, ["config", "user.name", "Upkeep"]);
      yield* git(wiki, ["config", "user.email", "upkeep@example.com"]);
      yield* git(wiki, ["config", "commit.gpgsign", "false"]);

      const files = [
        ...Object.entries(options.pages ?? {}),
        ...definitions.flatMap(({ id, text }) =>
          options.automations === "all" ||
          options.automations?.includes(id) === true
            ? [[`automations/${id}.md`, text] as const]
            : [],
        ),
      ];

      for (const [file, text] of files) {
        yield* fs.makeDirectory(
          `${wiki}/${file.split("/").slice(0, -1).join("/")}`,
          { recursive: true },
        );
        yield* fs.writeFileString(`${wiki}/${file}`, text);
      }

      yield* fs.writeFileString(
        `${wiki}/README.md`,
        "# Wiki\n\nThe suite's.\n",
      );
      yield* git(wiki, ["add", "-A"]);
      yield* git(wiki, ["commit", "--quiet", "-m", "Start"]);
      yield* git(wiki, ["push", "--quiet", "-u", "origin", "HEAD:main"]);

      return made;
    }),
  );

  const clock = movableClock(options.clockOffset ?? 0);
  const server = ManagedRuntime.make(serverLayer(folder, clock.clock));

  const base = await server.runPromise(
    HttpServer.addressFormattedWith(Effect.succeed),
  );

  const changes: Array<RunChange> = [];

  const partial = {
    folder,
    base,
    seed: String(ctx.seed),
    clock,
    server,
    processes: Effect.runSync(Scope.make()),
    inbox,
    inboxServer,
    plugin: Redacted.make(""),
    changes,
    calls: 0,
    turn: 0,
  };

  server.runFork(
    Effect.flatMap(Runs, (runs) =>
      Stream.runForEach(runs.changes(), (change) =>
        Effect.sync(() => changes.push(change)),
      ),
    ).pipe(Effect.provideService(Clock.Clock, clock.clock)),
  );

  const issued = await server.runPromise(
    Effect.gen(function* () {
      for (const machine of workers)
        yield* seedToken({
          scope: "worker",
          machine,
          secret: secretOf(machine),
        });

      const infra = yield* Infra;

      if (options.repos !== undefined || options.ciChecks !== undefined) {
        const settings = yield* infra.settings();

        yield* infra.setSettings(
          Object.assign(
            {},
            settings,
            options.repos && {
              repos: options.repos.map((repo) =>
                Schema.decodeSync(RepoSlug)(repo),
              ),
            },
            options.ciChecks && { ciChecks: options.ciChecks },
          ),
        );
      }

      if (options.automations !== undefined)
        yield* (yield* Automations).reload();

      return yield* infra.issueToken({ name: "x2-plugin", scope: "plugin" });
    }).pipe(Effect.provideService(Clock.Clock, clock.clock)),
  );

  const withWorkers = options.workers !== false;

  const opencode = new Map<MachineId, OpenCode>(
    withWorkers
      ? [
          [
            workerA,
            await startWorker(
              partial,
              workerA,
              ["opencode", "plannotator"],
              options.github,
            ),
          ],
          [
            workerB,
            await startWorker(partial, workerB, ["opencode"], options.github),
          ],
        ]
      : [],
  );

  const app: App = { ...partial, plugin: issued.secret, opencode };

  if (withWorkers) {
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
  }

  return app;
};

export const closeApp = async (app: App) => {
  await Effect.runPromise(Scope.close(app.processes, Exit.void));
  await app.server.dispose();
  await app.inboxServer.stop(true);

  for (const { server } of app.opencode.values()) await server.stop(true);

  await io(removeTrial(app.folder));
};

/** New work under `coordinator`, with only a build stage. */
export const newWork = (app: App, title: string, coordinator: CoordinatorId) =>
  on(
    app,
    Effect.flatMap(Work, (work) =>
      work.create({
        kind: "task",
        title,
        stages: ["build"],
        coordinator,
      }),
    ),
  );

export const startSession = (app: App, spec: StartSpec) =>
  on(
    app,
    Effect.flatMap(Sessions, (sessions) => sessions.start(spec)),
  );

export const getHeld = (app: App, held: HeldId) =>
  on(
    app,
    Effect.flatMap(Held, (each) => each.get({ held })),
  );

/** How many prompts a session's OpenCode has been given, which a wake adds one to. */
export const promptsTo = (app: App, machine: MachineId, session: SessionId) =>
  app.opencode
    .get(machine)
    ?.fake.prompts.filter((prompt) => prompt.session === session) ?? [];

const makeClient = RpcClient.make(ServerRpcs);

/** The typed client for every server operation. */
export type Client = Effect.Success<typeof makeClient>;

/** An RPC call to the server over HTTP with `secret`'s token, as the plugin, CLI or dashboard makes one. */
export const callAs = <A, E>(
  app: App,
  secret: string,
  use: (client: Client) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    Effect.flatMap(makeClient, use).pipe(
      Effect.scoped,
      Effect.provide(
        RpcClient.layerProtocolHttp({
          url: new URL(rpcPath, app.base).href,
          transformClient: (http) =>
            HttpClient.mapRequest(http, HttpClientRequest.bearerToken(secret)),
        }).pipe(
          Layer.provide(RpcSerialization.layerNdjson),
          Layer.provide(FetchHttpClient.layer),
        ),
      ),
    ),
  );

/** An RPC call as the plugin: with the token `pair` gave it, over HTTP. */
export const asPlugin = <A, E>(
  app: App,
  use: (client: Client) => Effect.Effect<A, E>,
) => callAs(app, Redacted.value(app.plugin), use);

/** What `git` prints in `cwd`, for reading the wiki's remote. */
export const gitOut = async (cwd: string, args: ReadonlyArray<string>) => {
  // A test reading a bare remote's log, outside the server's layers
  // oxlint-disable-next-line timmo-effect/prefer-platform-services
  const run = Bun.spawn(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "ignore",
  });

  return (await new Response(run.stdout).text()).trim();
};

/** The wiki's bare remote, where landed changes go. */
export const remoteOf = (app: App) => `${app.folder}/wiki.git`;

/** The run's end, once the server has told of it. */
export const endOf = (app: App, run: string) =>
  app.changes.find(
    (each) => Predicate.isTagged(each, "Ended") && each.run === run,
  );
