/**
 * The worker's side of a handover's deadline, on the test clock: a server
 * that can be lost and found, an OpenCode with turns in it, and the real
 * guard over a file system held in memory.
 */
import { expect, test } from "bun:test";
import { MachineId } from "@upkeep/api/ids";
import type { Stopping } from "@upkeep/api/machines/Schema";
import { handOverAfter, stopCutOffAfter } from "@upkeep/api/moves/handover";
import { Session } from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import { OpenCode } from "@upkeep/opencode-client/Client";
import { OpenCodeUnavailable } from "@upkeep/opencode-client/Errors";
import * as Wire from "@upkeep/opencode-client/Schema";
import {
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Path,
  PlatformError,
  Schema,
  SubscriptionRef,
} from "effect";
import { TestClock } from "effect/testing";
import { Hello, Identity, State } from "../runtime/Hello.ts";
import * as Cutoff from "./Cutoff.ts";
import * as Guard from "./Guard.ts";

const start = Date.UTC(2026, 0, 1);
const alpha = MachineId.make("alpha");
const beta = MachineId.make("beta");

interface Given {
  role?: string;
  run?: string;
  copy?: number;
  machine?: string;
  state?: string;
  movingTo?: string;
  parent?: string;
  /** Mid-turn, as all are unless said otherwise. */
  busy?: boolean;
}

const sessionOf = (id: string, given: Given) =>
  Schema.decodeUnknownSync(Session)({
    id,
    title: id,
    role: given.role ?? "builder",
    owner: {
      coordinator: "general",
      ...(given.run !== undefined && { run: given.run }),
    },
    why: "a test",
    profile: "a/b",
    machine: given.machine ?? "alpha",
    runner: "headless",
    directory: "/work",
    state: given.state ?? "running",
    startedAt: "2026-01-01T00:00:00.000Z",
    ...((given.copy ?? 100) > 0 && {
      snapshot: { at: "2026-01-01T00:00:00.000Z", bytes: given.copy ?? 100 },
    }),
    ...(given.movingTo !== undefined && { movingTo: given.movingTo }),
  });

interface World {
  up: boolean;
  readonly server: Map<string, Given>;
  readonly active: Set<string>;
  readonly interrupted: Array<string>;
  readonly nudged: Array<string>;
  readonly archived: Array<string>;
  readonly files: Map<string, string>;
  /** Commands left running, each in a folder and mostly a session's. */
  readonly commands: Array<{
    readonly id: string;
    readonly directory: string;
    readonly session?: string;
  }>;
  /** Folders that can't be listed. */
  readonly unlisted: Set<string>;
  /** Whether the state folder can't be written. */
  full: boolean;
  /** Whether OpenCode's sessions can't be listed, as when it isn't running. */
  closed: boolean;
  /** Times OpenCode has been asked for its sessions. */
  asks: number;
  readonly logs: Array<string>;
}

const worldOf = (given: Record<string, Given>): World => {
  const server = new Map(Object.entries(given));

  const active = new Set(
    [...server].flatMap(([id, each]) => (each.busy === false ? [] : [id])),
  );

  return {
    up: true,
    server,
    active,
    interrupted: [],
    nudged: [],
    archived: [],
    files: new Map(),
    commands: [],
    unlisted: new Set(),
    full: false,
    closed: false,
    asks: 0,
    logs: [],
  };
};

const missing = (method: string) =>
  Effect.fail(PlatformError.badArgument({ module: "FileSystem", method }));

const filesOf = (world: World) =>
  FileSystem.layerNoop({
    readFileString: (path) => {
      const found = world.files.get(path);

      return found === undefined
        ? missing("readFileString")
        : Effect.succeed(found);
    },
    writeFileString: (path, data) =>
      Effect.suspend(() => {
        if (world.full) return missing("writeFileString");

        world.files.set(path, data);

        return Effect.void;
      }),
    rename: (from, to) =>
      Effect.sync(() => {
        world.files.set(to, world.files.get(from) ?? "");
        world.files.delete(from);
      }),
    makeDirectory: () => Effect.void,
    readDirectory: (folder) =>
      Effect.sync(() =>
        [...world.files.keys()].flatMap((path) =>
          path.startsWith(`${folder}/`) ? [path.slice(folder.length + 1)] : [],
        ),
      ),
    remove: (path) =>
      Effect.sync(() => {
        world.files.delete(path);
      }),
  });

const infoOf = Schema.decodeUnknownSync(Wire.SessionInfo);

const listed = (world: World) =>
  [...world.server].flatMap(([id, each]) =>
    world.archived.includes(id)
      ? []
      : [
          infoOf({
            id,
            ...(each.parent !== undefined && { parentID: each.parent }),
            projectID: "p",
            cost: 0,
            tokens: {
              input: 0,
              output: 0,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
            time: { created: start, updated: start },
            title: id,
            location: { directory: "/work" },
          }),
        ],
  );

const servicesOf = (
  world: World,
  state: SubscriptionRef.SubscriptionRef<State>,
) =>
  Layer.mergeAll(
    Layer.mock(OpenCode, {
      active: () => Effect.sync(() => [...world.active]),
      list: () =>
        Effect.suspend(() => {
          world.asks += 1;

          return world.closed
            ? Effect.fail(new OpenCodeUnavailable({ message: "Not running" }))
            : Effect.succeed(listed(world));
        }),
      loaded: () =>
        Effect.sync(() => [
          ...new Set(world.commands.map((each) => each.directory)),
        ]),
      shells: (directory) =>
        Effect.suspend(() =>
          world.unlisted.has(directory)
            ? Effect.fail(
                new OpenCodeUnavailable({ message: "Can't list that folder" }),
              )
            : Effect.succeed(
                world.commands.flatMap((each) =>
                  each.directory === directory
                    ? [
                        {
                          id: each.id,
                          status: "running",
                          metadata: {
                            ...(each.session !== undefined && {
                              sessionID: each.session,
                            }),
                          },
                        },
                      ]
                    : [],
                ),
              ),
        ),
      removeShell: (directory, shell) =>
        Effect.sync(() => {
          const at = world.commands.findIndex(
            (each) => each.directory === directory && each.id === shell,
          );

          if (at !== -1) world.commands.splice(at, 1);
        }),
      interrupt: (id) =>
        Effect.sync(() => {
          if (world.active.delete(id)) world.interrupted.push(id);
        }),
      prompt: (id) =>
        Effect.sync(() => {
          world.nudged.push(id);
          world.active.add(id);
        }),
      update: (id, input) =>
        Effect.sync(() => {
          if (input.archived === true) world.archived.push(id);
        }),
    }),
    Layer.mock(Sessions.Service, {
      get: ({ session }) =>
        Effect.suspend(() => {
          if (!world.up) return Effect.die("unreachable");

          return Effect.succeed(
            sessionOf(session, world.server.get(session) ?? {}),
          );
        }),
      list: () =>
        Effect.suspend(() => {
          if (!world.up) return Effect.die("unreachable");

          return Effect.succeed(
            [...world.server].flatMap(([id, each]) =>
              (each.machine ?? "alpha") === "alpha" && each.state !== "ended"
                ? [sessionOf(id, each)]
                : [],
            ),
          );
        }),
    }),
    Layer.succeed(Identity, Identity.of({ machine: alpha, version: "0" })),
    Layer.mock(Hello, { state, steps: [] }),
  );

const connected = State.Connected({
  placement: {
    lanes: 1,
    takesRuns: true,
    takesSessions: true,
    herdrHome: false,
  },
});

/** Seconds pass, one at a time, so each look happens. */
const pass = (seconds: number) =>
  Effect.forEach(
    Array.from({ length: seconds }),
    () => TestClock.adjust("1 second"),
    { discard: true },
  );

const running = <A>(
  world: World,
  body: (worker: {
    readonly guard: Guard.Guard["Service"];
    readonly cutoff: Cutoff.Cutoff["Service"];
    readonly lose: Effect.Effect<void>;
    readonly find: Effect.Effect<void>;
  }) => Effect.Effect<A>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(start);

      const state = yield* SubscriptionRef.make<State>(connected);

      const services = Cutoff.layer.pipe(
        Layer.provideMerge(Guard.layer({ enabled: true })),
        Layer.provideMerge(servicesOf(world, state)),
        Layer.provideMerge(filesOf(world)),
        Layer.provideMerge(Path.layer),
        Layer.provideMerge(
          Logger.layer(
            [
              Logger.make<unknown, void>(({ logLevel, message }) => {
                world.logs.push(`${logLevel}: ${String(message)}`);
              }),
            ],
            { mergeWithExisting: true },
          ),
        ),
        Layer.provideMerge(
          ConfigProvider.layer(
            ConfigProvider.fromEnvRecord({ HOME: "/home/test" }),
          ),
        ),
      );

      return yield* Effect.gen(function* () {
        const guard = yield* Guard.Guard;
        const cutoff = yield* Cutoff.Cutoff;

        // As the hello does on a worker the plugin's guard is loaded for
        yield* guard.telling(true);
        yield* guard.told(true);
        yield* pass(15);

        return yield* body({
          guard,
          cutoff,
          lose: Effect.suspend(() => {
            world.up = false;

            return SubscriptionRef.set(state, State.Down());
          }).pipe(Effect.andThen(TestClock.adjust("1 milli"))),
          find: Effect.suspend(() => {
            world.up = true;

            return SubscriptionRef.set(state, connected);
          }),
        });
      }).pipe(Effect.provide(services));
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

const minutes = stopCutOffAfter / 60_000;

test("the worker stops before the server hands over", () => {
  expect(stopCutOffAfter).toBeLessThan(handOverAfter);
});

test("it stops at the deadline and not before", async () => {
  const world = worldOf({ ses_a: {} });

  await running(world, ({ lose }) =>
    Effect.gen(function* () {
      yield* lose;
      yield* pass(minutes * 60 - 15);
      expect(world.interrupted).toEqual([]);

      yield* pass(20);
      expect(world.interrupted).toEqual(["ses_a"]);
    }),
  );
});

test("it stops at once after a clock jump of an hour", async () => {
  const world = worldOf({ ses_a: {} });

  await running(world, ({ lose }) =>
    Effect.gen(function* () {
      yield* lose;
      yield* TestClock.setTime(start + 3_600_000);
      yield* pass(1);
      expect(world.interrupted).toEqual(["ses_a"]);
    }),
  );
});

test("a session that starts while cut off is stopped too", async () => {
  const world = worldOf({ ses_a: { busy: false } });

  await running(world, ({ lose }) =>
    Effect.gen(function* () {
      yield* lose;
      yield* pass(minutes * 60 + 5);
      world.active.add("ses_a");
      yield* pass(2);
      expect(world.interrupted).toEqual(["ses_a"]);
    }),
  );
});

test("what's never handed over goes on working; a subagent goes with its root", async () => {
  const world = worldOf({
    ses_coordinator: { role: "coordinator" },
    ses_run: { run: "run_1" },
    ses_uncopied: { copy: 0 },
    ses_root: {},
    ses_sub: { parent: "ses_root", copy: 0 },
  });

  await running(world, ({ lose }) =>
    Effect.gen(function* () {
      yield* lose;
      yield* pass(minutes * 60 + 5);
      expect(world.interrupted.toSorted()).toEqual(["ses_root", "ses_sub"]);
    }),
  );
});

test("away for six minutes it stops, then carries on once what's still its own", async () => {
  const world = worldOf({ ses_a: {}, ses_idle: { busy: false } });

  await running(world, ({ lose, find }) =>
    Effect.gen(function* () {
      yield* lose;
      yield* pass(360);
      expect(world.interrupted).toEqual(["ses_a"]);
      expect(world.nudged).toEqual([]);

      yield* find;
      yield* pass(30);
      expect(world.nudged).toEqual(["ses_a"]);
      expect(world.archived).toEqual([]);

      yield* lose;
      yield* pass(5);
      yield* find;
      yield* pass(30);
      expect(world.nudged).toEqual(["ses_a"]);
    }),
  );
});

test("one handed over is archived without a nudge, stopped or idle", async () => {
  const world = worldOf({ ses_a: {}, ses_idle: { busy: false } });

  await running(world, ({ lose, find }) =>
    Effect.gen(function* () {
      yield* lose;
      yield* pass(360);
      world.server.set("ses_a", { machine: beta });
      world.server.set("ses_idle", { machine: beta, busy: false });
      yield* find;
      yield* pass(30);
      expect(world.archived.toSorted()).toEqual(["ses_a", "ses_idle"]);
      expect(world.nudged).toEqual([]);
    }),
  );
});

test("nothing is settled or nudged until the server answers, and a leaving one stays stopped", async () => {
  const world = worldOf({ ses_a: {} });

  await running(world, ({ guard, lose, find }) =>
    Effect.gen(function* () {
      yield* lose;
      yield* pass(360);

      // Linked again, but no call is answered yet
      yield* find;
      world.up = false;
      yield* pass(30);
      expect(yield* guard.isSettled).toBe(false);
      expect(world.nudged).toEqual([]);

      world.up = true;
      world.server.set("ses_a", { movingTo: beta });
      yield* pass(30);
      expect(yield* guard.isSettled).toBe(true);
      expect(yield* guard.quiet("ses_a", undefined, false)).toBe(true);
      expect(world.nudged).toEqual([]);

      // The move was given up
      world.server.set("ses_a", {});
      yield* pass(15);
      expect(world.nudged).toEqual(["ses_a"]);
    }),
  );
});

test("while OpenCode isn't there it's asked every 10 seconds and warned of once", async () => {
  const world = worldOf({ ses_a: {} });

  await running(world, ({ lose, find }) =>
    Effect.gen(function* () {
      yield* lose;
      yield* pass(360);
      world.closed = true;
      world.asks = 0;
      world.logs.length = 0;
      yield* find;
      yield* pass(60);
      expect(world.asks).toBe(6);
      expect(world.logs).toEqual([
        "Warn: Couldn't check the sessions here with the server: Not running",
      ]);
      expect(world.nudged).toEqual([]);

      world.closed = false;
      yield* pass(10);
      expect(world.nudged).toEqual(["ses_a"]);
      expect(world.logs.slice(1)).toEqual([
        "Info: Checked the sessions here with the server again",
      ]);
    }),
  );
});

test("a shutdown stops them at once and holds the time back; a stop by hand doesn't", async () => {
  const down = worldOf({ ses_a: {} });

  const told = (guard: Guard.Guard["Service"]) => {
    const heard: Array<unknown> = [];

    return {
      heard,
      tell: (reason: Stopping | undefined) =>
        Effect.map(guard.read, (kept) => {
          // What the file says, not only what the worker remembers
          heard.push([
            reason,
            JSON.parse(
              [...down.files].find(([path]) =>
                path.endsWith("worker-cutoff.json"),
              )?.[1] ?? "{}",
            ).heard === kept.heard && kept.heard === 0,
          ]);

          return true;
        }),
    };
  };

  await running(down, ({ guard, cutoff }) =>
    Effect.gen(function* () {
      const server = told(guard);

      yield* cutoff.goingDown("shutting-down", server.tell);
      expect(down.interrupted).toEqual(["ses_a"]);
      expect(server.heard).toEqual([["shutting-down", true]]);
    }),
  );

  const unwritable = worldOf({ ses_a: {} });

  await running(unwritable, ({ cutoff }) =>
    Effect.gen(function* () {
      const reasons: Array<Stopping | undefined> = [];

      unwritable.full = true;
      yield* cutoff.goingDown("shutting-down", (reason) =>
        Effect.sync(() => {
          reasons.push(reason);

          return true;
        }),
      );
      // Not told it's shutting down, which would have it handed over in a minute
      expect(reasons).toEqual([undefined]);
      expect(unwritable.interrupted).toEqual(["ses_a"]);
    }),
  );

  const byHand = worldOf({ ses_a: {} });

  await running(byHand, ({ guard, cutoff, lose }) =>
    Effect.gen(function* () {
      yield* cutoff.goingDown("stopped", () => Effect.succeed(true));
      yield* lose;
      yield* pass(360);
      expect(byHand.interrupted).toEqual([]);
      expect((yield* guard.read).byHand).toBe(true);
    }),
  );
});

test("a stop by hand the server never took leaves the guards to stop them", async () => {
  const world = worldOf({ ses_a: {} });

  await running(world, ({ guard, cutoff, lose }) =>
    Effect.gen(function* () {
      yield* cutoff.goingDown("stopped", () => Effect.succeed(false));
      expect((yield* guard.read).byHand).toBe(false);

      yield* lose;
      yield* pass(minutes * 60 + 5);
      expect(world.interrupted).toEqual(["ses_a"]);
    }),
  );
});

test("a clock set back counts as cut off, until the next good beat", async () => {
  const world = worldOf({ ses_a: {} });

  await running(world, ({ guard, lose, find }) =>
    Effect.gen(function* () {
      yield* lose;
      // As a wall clock set back two minutes leaves it
      yield* guard.update((old) => ({ ...old, heard: old.heard + 120_000 }));
      yield* pass(2);
      expect(world.interrupted).toEqual(["ses_a"]);

      yield* find;
      yield* pass(15);
      expect(world.nudged).toEqual(["ses_a"]);
    }),
  );
});

test("only the covered sessions' commands are ended, idle ones' too", async () => {
  const world = worldOf({
    ses_busy: {},
    ses_sub: { parent: "ses_busy" },
    ses_idle: { busy: false },
    ses_coordinator: { role: "coordinator", busy: false },
  });

  world.commands.push(
    { id: "sh_busy", directory: "/work", session: "ses_busy" },
    { id: "sh_sub", directory: "/other", session: "ses_sub" },
    { id: "sh_idle", directory: "/other", session: "ses_idle" },
    { id: "sh_coordinator", directory: "/work", session: "ses_coordinator" },
    { id: "sh_stranger", directory: "/work", session: "ses_stranger" },
    { id: "sh_nobody", directory: "/work" },
  );

  await running(world, ({ lose, find }) =>
    Effect.gen(function* () {
      yield* lose;
      yield* pass(minutes * 60 + 1);
      expect(world.commands.map((each) => each.id)).toEqual([
        "sh_coordinator",
        "sh_stranger",
        "sh_nobody",
      ]);

      yield* find;
      yield* pass(15);
      expect(world.nudged.toSorted()).toEqual(["ses_busy", "ses_idle"]);
    }),
  );
});

test("a folder that can't be listed doesn't save the commands in the others", async () => {
  const world = worldOf({ ses_a: {}, ses_b: {} });

  world.commands.push(
    { id: "sh_a", directory: "/broken", session: "ses_a" },
    { id: "sh_b", directory: "/work", session: "ses_b" },
  );
  world.unlisted.add("/broken");

  await running(world, ({ lose }) =>
    Effect.gen(function* () {
      yield* lose;
      yield* pass(minutes * 60 + 1);
      expect(world.commands.map((each) => each.id)).toEqual(["sh_a"]);

      // And the next pass tries that folder again
      world.unlisted.clear();
      yield* pass(15);
      expect(world.commands).toEqual([]);
    }),
  );
});
