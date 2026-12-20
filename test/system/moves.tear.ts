/**
 * Release 17's Moves, a session moving between machines, over the real server
 * and three real workers talking over real WebSockets, as a local-host suite
 * (`local.ts` says why). Each worker is the binary's own runtime in a Bun
 * process (`local-worker.ts`) with W2's in-memory OpenCode behind a real HTTP
 * server here, its own mirrors and worktrees, and a bare `acme/site` origin on
 * `file://` shared by all three, as its checkouts' remote. `worker-a` holds the
 * sessions' checkouts, each with an unpushed commit, a changed file and an
 * untracked one, whose `origin` says GitHub as a real checkout's does.
 *
 * Each trial runs every scenario once, in an order the seed picks:
 *
 * - `lands`: a session in its checkout, mid-turn, moves to `worker-b`: the
 *   turn is stopped on `worker-a`, `worker-b` lands it in a fresh worktree at
 *   the same commit with the commit, the change and the new file, imported
 *   with a handoff that resumes it, and only then is the original archived
 *   and Upkeep's row moved.
 * - `offline`: `worker-c` is stopped. A move to it waits, leaving the
 *   original alone, and is cancelled, which drops it. A second waits too and
 *   lands by itself when `worker-c` is started again; once landed it can't be
 *   cancelled.
 * - `refused`: a move to the machine the session is on is refused with the
 *   reason, as is one to a machine that takes no sessions.
 *
 * Across the trial: a session is alive on one machine, never on two.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real files and git, outside the code under test */
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { CoordinatorId, MachineId, type SessionId } from "@upkeep/api/ids";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { type Move, MoveId } from "@upkeep/api/moves/Schema";
import { Service as Moves } from "@upkeep/api/moves/Service";
import type { StartSpec } from "@upkeep/api/sessions/Schema";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Service as Work } from "@upkeep/api/work/Service";
import { FakeOpenCode, register } from "@upkeep/opencode-client/testing";
import { seedToken } from "@upkeep/server/tokens/testing";
import { originOf, seedOrigin, sh } from "@upkeep/worker/checkouts/testing";
import {
  Effect,
  Exit,
  FileSystem,
  Layer,
  ManagedRuntime,
  Random,
  Schema,
  Scope,
} from "effect";
import { HttpServer } from "effect/http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  io,
  type ServedOpenCode,
  type ServerLayer,
  serveOpenCode,
  serverLayer,
  spawnBun,
  waitFor,
} from "./local.ts";

const scenarios = ["lands", "offline", "refused"] as const;

type Scenario = (typeof scenarios)[number];

type Act = { readonly op: Scenario };

interface State {
  readonly done: Array<Scenario>;
}

const machineId = Schema.decodeSync(MachineId);

const workerA = machineId("worker-a");
const workerB = machineId("worker-b");
const workerC = machineId("worker-c");
const workers = [workerA, workerB, workerC] as const;

const kestrel = Schema.decodeSync(CoordinatorId)("kestrel");

const secretOf = (machine: MachineId) => `upk_${machine}-secret`;

type OpenCode = ServedOpenCode;

interface Landed {
  readonly state: Move["state"];
  readonly onTarget: {
    readonly archived: boolean;
    readonly directory: string;
  } | null;
  readonly worktreeHead: string;
  readonly sourceHead: string;
  readonly readme: string;
  readonly untracked: string;
  readonly ahead: string;
  readonly handoffResumes: ReadonlyArray<boolean>;
  readonly sourceArchived: boolean;
  readonly interrupted: boolean;
  readonly machine: string;
  readonly sessions: ReadonlyArray<string>;
}

type Reply =
  | { readonly op: "lands"; readonly landed: Landed }
  | {
      readonly op: "offline";
      readonly waiting: Move["state"];
      readonly waitingMessage: string | null;
      readonly cancelled: Move["state"];
      readonly keptOnSource: boolean;
      readonly keptMachine: string;
      readonly nothingOnTarget: boolean;
      readonly second: Move["state"];
      readonly secondWaiting: Move["state"];
      readonly landedOnTarget: boolean;
      readonly originalArchived: boolean;
      readonly cancelLanded: string;
    }
  | {
      readonly op: "refused";
      readonly same: string;
      readonly unknown: string;
    };

interface App {
  readonly folder: string;
  readonly base: string;
  readonly seed: string;
  readonly server: ManagedRuntime.ManagedRuntime<
    Layer.Success<ServerLayer>,
    Layer.Error<ServerLayer>
  >;
  /** Where each worker's process lives; closing one stops that worker. */
  readonly processes: Map<MachineId, Scope.Closeable>;
  readonly opencode: ReadonlyMap<MachineId, OpenCode>;
  /** Every session a scenario made, so the trial can say where each is alive. */
  readonly made: Array<SessionId>;
  calls: number;
  turn: number;
  last: Reply | undefined;
}

interface Snap {
  readonly last: Reply | undefined;
  /** For every session id on any machine's OpenCode, the machines it's alive on. */
  readonly alive: ReadonlyArray<{
    readonly session: string;
    readonly machines: ReadonlyArray<string>;
  }>;
}

const on = <A, E>(
  app: App,
  effect: Effect.Effect<A, E, Layer.Success<ServerLayer>>,
) =>
  app.server.runPromise(
    effect.pipe(Random.withSeed(`${app.seed}:${app.calls++}`)),
  );

const fakeOf = (app: App, machine: MachineId) => {
  const found = app.opencode.get(machine);

  if (found === undefined) throw new Error(`No OpenCode on ${machine}`);

  return found.fake;
};

const startWorker = async (
  app: Pick<App, "folder" | "base" | "processes">,
  machine: MachineId,
  opencode: OpenCode,
) => {
  const dir = `${app.folder}/${machine}`;
  const config = `${dir}/worker.json`;
  const script = fileURLToPath(new URL("./local-worker.ts", import.meta.url));
  const scope = Effect.runSync(Scope.make());

  register(dir, opencode.server.url.origin);

  await io(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;

      yield* fs.makeDirectory(dir, { recursive: true });

      yield* fs.writeFileString(
        config,
        JSON.stringify({
          tools: ["opencode"],
          checkouts: {
            mirrors: `${dir}/git`,
            worktrees: `${dir}/worktrees`,
            remote: `file://${app.folder}/origins/{repo}.git`,
            author: { name: "Upkeep", email: "upkeep@example.test" },
          },
        }),
      );
    }),
  );

  app.processes.set(machine, scope);

  await spawnBun(
    scope,
    script,
    [app.base, machine, secretOf(machine), config, String(process.pid)],
    {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      XDG_STATE_HOME: `${dir}/state`,
      XDG_CACHE_HOME: `${dir}/cache`,
      XDG_CONFIG_HOME: `${dir}/config`,
      XDG_DATA_HOME: `${dir}/data`,
      GIT_CONFIG_NOSYSTEM: "1",
    },
  );
};

const connectedMachines = (app: App) =>
  on(
    app,
    Effect.flatMap(Machines, (machines) => machines.list()).pipe(
      Effect.map((all) =>
        all.filter((each) => each.connected).map((each) => each.id),
      ),
    ),
  );

const waitConnected = (app: App, machine: MachineId, up: boolean) =>
  waitFor(`${machine} to be ${up ? "connected" : "gone"}`, async () =>
    (await connectedMachines(app)).includes(machine) === up ? true : undefined,
  );

const open = async (ctx: { readonly seed: bigint }) => {
  const folder = await io(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const made = yield* fs.makeTempDirectory({ prefix: "upkeep-moves-" });

      yield* fs.makeDirectory(`${made}/state`, { recursive: true });
      yield* fs.makeDirectory(`${made}/wiki`, { recursive: true });

      return made;
    }),
  );

  seedOrigin(folder, "acme/site");

  const server = ManagedRuntime.make(serverLayer(folder));

  const base = await server.runPromise(
    HttpServer.addressFormattedWith(Effect.succeed),
  );

  const partial = {
    folder,
    base,
    seed: String(ctx.seed),
    server,
    processes: new Map<MachineId, Scope.Closeable>(),
    made: [],
    calls: 0,
    turn: 0,
    last: undefined,
  };

  await server.runPromise(
    Effect.forEach(workers, (machine) =>
      seedToken({ scope: "worker", machine, secret: secretOf(machine) }),
    ),
  );

  const opencode = new Map<MachineId, OpenCode>(
    workers.map((machine) => [
      machine,
      serveOpenCode(new FakeOpenCode(machine)),
    ]),
  );

  for (const [machine, served] of opencode)
    await startWorker(partial, machine, served);

  const app: App = { ...partial, opencode };

  for (const machine of workers) await waitConnected(app, machine, true);

  return app;
};

/** A checkout of acme/site on `worker-a` with an unpushed commit, a changed file and an untracked one. */
const checkout = (app: App, name: string) => {
  const clone = `${app.folder}/${workerA}/${name}`;

  mkdirSync(`${app.folder}/${workerA}`, { recursive: true });
  sh(app.folder, [
    "clone",
    "--quiet",
    originOf(app.folder, "acme/site"),
    clone,
  ]);
  writeFileSync(`${clone}/ahead.txt`, "ahead\n");
  sh(clone, ["add", "-A"]);
  sh(clone, ["commit", "--quiet", "-m", "Ahead"]);
  writeFileSync(`${clone}/README.md`, "# changed\n");
  writeFileSync(`${clone}/new.txt`, "new\n");
  sh(clone, [
    "remote",
    "set-url",
    "origin",
    "https://github.com/acme/site.git",
  ]);

  return clone;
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

/** A builder on `worker-a`, in a checkout of its own, mid-turn. */
const running = async (app: App, name: string) => {
  const n = ++app.turn;
  const clone = checkout(app, `${name}-${n}`);
  const work = await newWork(app, `${name} ${n}`);

  const session = await start(app, {
    title: `${name} ${n}`,
    role: "builder",
    why: "Builds a change that moves machine",
    prompt: "Build the change.",
    work: work.id,
    machine: workerA,
    directory: clone,
  });

  app.made.push(session.id);

  const fake = fakeOf(app, workerA);

  await waitFor("the session in worker-a's OpenCode", () =>
    fake.sessions.get(session.id),
  );

  const top = fake.sessions.get(session.id);

  if (top !== undefined) top.busy = true;

  return { session, clone };
};

const moveOf = (app: App, move: MoveId) =>
  on(
    app,
    Effect.flatMap(Moves, (moves) => moves.list()).pipe(
      Effect.map((all) => all.moves.find((each) => each.id === move)),
    ),
  );

/** The move once it reaches one of `states`. */
const reaches = (
  app: App,
  move: MoveId,
  states: ReadonlyArray<Move["state"]>,
  within = 60_000,
) =>
  waitFor(
    `move ${move} to be ${states.join(" or ")}`,
    async () => {
      const found = await moveOf(app, move);

      return found !== undefined && states.includes(found.state)
        ? found
        : undefined;
    },
    within,
  );

const begin = (app: App, session: SessionId, to: MachineId) =>
  on(
    app,
    Effect.flatMap(Moves, (moves) => moves.start({ session, to })),
  );

/** The reason a call was refused, or "allowed" when it went ahead. */
const refusal = <A>(
  app: App,
  effect: Effect.Effect<
    A,
    { readonly message: string },
    Layer.Success<ServerLayer>
  >,
) =>
  on(
    app,
    Effect.match(effect, {
      onFailure: (failure) => failure.message,
      onSuccess: () => "allowed",
    }),
  );

const lands = async (app: App): Promise<Reply> => {
  const { session, clone } = await running(app, "Lands");
  const sourceHead = sh(clone, ["rev-parse", "HEAD"]);
  const move = await begin(app, session.id, workerB);
  const done = await reaches(app, move.id, ["done", "failed", "cancelled"]);

  const there = fakeOf(app, workerB).sessions.get(session.id);
  const from = fakeOf(app, workerA);
  const worktree = there?.directory ?? "";

  const read = (file: string) => {
    try {
      return readFileSync(`${worktree}/${file}`, "utf8");
    } catch {
      return "";
    }
  };

  const after = await on(
    app,
    Effect.flatMap(Sessions, (sessions) =>
      sessions.get({ session: session.id }),
    ),
  );

  return {
    op: "lands",
    landed: {
      state: done.state,
      onTarget:
        there === undefined
          ? null
          : { archived: there.archived, directory: there.directory },
      worktreeHead: worktree === "" ? "" : sh(worktree, ["rev-parse", "HEAD"]),
      sourceHead,
      readme: read("README.md"),
      untracked: read("new.txt"),
      ahead: read("ahead.txt"),
      handoffResumes: fakeOf(app, workerB)
        .handoffs.filter((each) => each.session === session.id)
        .map((each) => each.resume),
      sourceArchived: from.sessions.get(session.id)?.archived === true,
      interrupted: from.trail.includes(`interrupt ${session.id}`),
      machine: after.machine ?? "",
      sessions: done.sessions.map(String),
    },
  };
};

const offline = async (app: App): Promise<Reply> => {
  const scope = app.processes.get(workerC);

  if (scope !== undefined)
    await Effect.runPromise(Scope.close(scope, Exit.void));

  await waitConnected(app, workerC, false);

  const first = await running(app, "Waits");
  const held = await begin(app, first.session.id, workerC);
  const waiting = await reaches(app, held.id, ["waiting", "failed"]);

  const dropped = await on(
    app,
    Effect.flatMap(Moves, (moves) => moves.cancel({ move: held.id })),
  );

  const fakeA = fakeOf(app, workerA);
  const fakeC = fakeOf(app, workerC);

  const row = await on(
    app,
    Effect.flatMap(Sessions, (sessions) =>
      sessions.get({ session: first.session.id }),
    ),
  );

  const kept = fakeA.sessions.get(first.session.id);
  const nothing = !fakeC.sessions.has(first.session.id);

  const second = await running(app, "Lands later");
  const later = await begin(app, second.session.id, workerC);
  const secondWaiting = await reaches(app, later.id, ["waiting", "failed"]);

  const opencode = app.opencode.get(workerC);

  if (opencode === undefined) throw new Error("worker-c has no OpenCode");

  await startWorker(app, workerC, opencode);

  const finished = await reaches(app, later.id, [
    "done",
    "failed",
    "cancelled",
  ]);

  const copy = fakeC.sessions.get(second.session.id);

  const cancelLanded = await refusal(
    app,
    Effect.flatMap(Moves, (moves) => moves.cancel({ move: later.id })),
  );

  return {
    op: "offline",
    waiting: waiting.state,
    waitingMessage: waiting.message,
    cancelled: dropped.state,
    keptOnSource: kept !== undefined && !kept.archived,
    keptMachine: row.machine ?? "",
    nothingOnTarget: nothing,
    second: finished.state,
    secondWaiting: secondWaiting.state,
    landedOnTarget: copy !== undefined && !copy.archived,
    originalArchived: fakeA.sessions.get(second.session.id)?.archived === true,
    cancelLanded,
  };
};

const refused = async (app: App): Promise<Reply> => {
  const { session } = await running(app, "Stays");

  const run = (to: string) =>
    refusal(
      app,
      Effect.flatMap(Moves, (moves) =>
        moves.start({ session: session.id, to: machineId(to) }),
      ),
    );

  return {
    op: "refused",
    same: await run(workerA),
    unknown: await run("nowhere"),
  };
};

const scenario: Record<Scenario, (app: App) => Promise<Reply>> = {
  lands,
  offline,
  refused,
};

const observe = async (app: App): Promise<Snap> => {
  const seen = new Set<string>();

  for (const { fake } of app.opencode.values())
    for (const id of fake.sessions.keys()) seen.add(id);

  return {
    last: app.last,
    alive: [...seen].map((session) => ({
      session,
      machines: [...app.opencode].flatMap(([machine, served]) =>
        served.fake.sessions.get(session)?.archived === false ? [machine] : [],
      ),
    })),
  };
};

const close = async (app: App) => {
  for (const scope of app.processes.values())
    await Effect.runPromise(Scope.close(scope, Exit.void));

  await app.server.dispose();

  for (const { server } of app.opencode.values()) await server.stop(true);

  await io(
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      fs.remove(app.folder, { recursive: true }),
    ),
  );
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

const judge = (reply: Reply) => {
  switch (reply.op) {
    case "lands": {
      const it = reply.landed;

      expect(it.state, "move-done").toEqual("done");
      assert(it.interrupted, "running-turn-stopped", "the turn wasn't stopped");
      expect(it.onTarget?.archived, "copy-alive").toEqual(false);

      assert(
        it.onTarget?.directory.includes("/worker-b/worktrees/") === true,
        "copy-in-a-fresh-worktree",
        `it's in ${it.onTarget?.directory}`,
      );

      expect(it.worktreeHead, "worktree-at-same-commit").toEqual(it.sourceHead);
      expect(it.readme, "uncommitted-change-landed").toEqual("# changed\n");
      expect(it.untracked, "untracked-file-landed").toEqual("new\n");
      expect(it.ahead, "unpushed-commit-landed").toEqual("ahead\n");
      expect(it.handoffResumes, "handoff-resumes-the-copy").toEqual([true]);
      expect(it.sourceArchived, "original-archived").toEqual(true);
      expect(it.machine, "row-follows-the-session").toEqual(workerB);

      return;
    }

    case "offline":
      expect(reply.waiting, "offline-target-waits").toEqual("waiting");
      assert(
        reply.waitingMessage?.toLowerCase().includes("worker-c") === true ||
          reply.waitingMessage?.toLowerCase().includes("worker c") === true,
        "waiting-says-who-it-waits-for",
        `it says: ${reply.waitingMessage}`,
      );
      expect(reply.cancelled, "waiting-move-cancels").toEqual("cancelled");
      expect(reply.keptOnSource, "cancel-leaves-the-original").toEqual(true);
      expect(reply.keptMachine, "cancel-keeps-the-row").toEqual(workerA);
      expect(reply.nothingOnTarget, "nothing-lands-when-cancelled").toEqual(
        true,
      );
      expect(reply.secondWaiting, "second-waits-too").toEqual("waiting");
      expect(reply.second, "lands-when-the-machine-is-back").toEqual("done");
      expect(reply.landedOnTarget, "copy-on-the-returned-machine").toEqual(
        true,
      );
      expect(reply.originalArchived, "original-archived-after").toEqual(true);
      assert(
        reply.cancelLanded.includes("can't be cancelled") ||
          reply.cancelLanded.includes("already"),
        "landed-move-isnt-cancelled",
        `cancelling it said: ${reply.cancelLanded}`,
      );

      return;

    case "refused":
      expect(reply.same, "same-machine-refused").toEqual(
        "It's already on Worker-a",
      );
      assert(
        reply.unknown.includes("isn't a machine sessions move to"),
        "unknown-machine-refused",
        `it said: ${reply.unknown}`,
      );
  }
};

export default test<Act, State, { system: typeof system }>({
  id: "moves",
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

    for (const each of snap.alive)
      assert(
        each.machines.length <= 1,
        "a-session-is-alive-on-one-machine",
        `${each.session} is alive on ${each.machines.join(" and ")}`,
      );
  },
});
