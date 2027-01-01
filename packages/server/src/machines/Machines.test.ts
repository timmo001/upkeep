/**
 * Machines' operations on the real `layerSql` over an in-memory store, the
 * real Log and in-memory sockets: a first hello adds the machine with the
 * default placement and a notable row, the same version again a quiet one;
 * `list` and `get` report who's connected; setting `herdrHome` clears it on
 * the others; `place` picks by what the request needs; `forget` closes the
 * connection and deletes the row; and unknown machines are `MachineNotFound`.
 */
import { expect, test } from "bun:test";
import { CurrentCaller } from "@upkeep/api/auth";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { protocol } from "@upkeep/api/protocol";
import {
  DateTime,
  Effect,
  type Layer,
  Option,
  type Scope,
  Stream,
  Struct,
} from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { Channel } from "./Channel.ts";
import { hello as helloHandler } from "./Handlers.ts";
import {
  attach,
  capabilities,
  layer,
  machineId,
  sayHello,
  serverHooks,
  until,
} from "./testing.ts";

const run = <A, E>(
  body: Effect.Effect<
    A,
    E,
    Layer.Success<ReturnType<typeof layer>> | Scope.Scope
  >,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const hooks = yield* serverHooks;

        return yield* body.pipe(Effect.provide(layer(hooks)));
      }),
    ),
  );

const placement = {
  lanes: 2,
  takesRuns: true,
  takesSessions: true,
  herdrHome: false,
};

test("a hello with the same instance keeps when the process started, and a new instance moves it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const first = yield* attach(machineId("box"));

      yield* sayHello(first, { instance: "one" });

      const started = (yield* machines.get({ machine: machineId("box") }))
        .startedAt;

      yield* first.drop;
      yield* until(machines.list(), (all) => all.every((m) => !m.connected));
      yield* Effect.sleep("20 millis");

      // The same process, its link back
      const again = yield* attach(machineId("box"));

      yield* sayHello(again, { instance: "one" });

      const reconnected = yield* machines.get({ machine: machineId("box") });

      yield* again.drop;
      yield* until(machines.list(), (all) => all.every((m) => !m.connected));
      yield* Effect.sleep("20 millis");

      // A restarted worker
      const restarted = yield* attach(machineId("box"));

      yield* sayHello(restarted, { instance: "two" });

      const after = yield* machines.get({ machine: machineId("box") });

      return {
        started: started.epochMilliseconds,
        reconnectedStart: reconnected.startedAt.epochMilliseconds,
        reconnectedSeen: reconnected.lastSeen.epochMilliseconds,
        afterStart: after.startedAt.epochMilliseconds,
      };
    }),
  );

  expect(result.reconnectedStart).toBe(result.started);
  expect(result.reconnectedSeen).toBeGreaterThan(result.started);
  expect(result.afterStart).toBeGreaterThan(result.started);
});

test("a hello that says a restart is pending shows the installed version against the running one, keeps its start across links, and a new process clears it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const first = yield* attach(machineId("box"));

      yield* sayHello(first, { instance: "one" });

      const quiet = yield* machines.get({ machine: machineId("box") });

      yield* sayHello(first, {
        instance: "one",
        restart: { installed: "1.1.0" },
      });

      const pending = yield* machines.get({ machine: machineId("box") });
      const listed = yield* machines.list();

      yield* first.drop;
      yield* until(machines.list(), (all) => all.every((m) => !m.connected));
      yield* Effect.sleep("20 millis");

      const again = yield* attach(machineId("box"));

      yield* sayHello(again, {
        instance: "one",
        restart: { installed: "1.1.0" },
      });

      const kept = yield* machines.get({ machine: machineId("box") });

      yield* again.drop;
      yield* until(machines.list(), (all) => all.every((m) => !m.connected));
      yield* Effect.sleep("20 millis");

      const restarted = yield* attach(machineId("box"));

      yield* sayHello(restarted, { instance: "two", version: "1.1.0" });

      const after = yield* machines.get({ machine: machineId("box") });

      return { quiet, pending, listed, kept, after };
    }),
  );

  expect(result.quiet.restart).toBeUndefined();
  expect(result.pending.version).toBe("1.0.0");
  expect(result.pending.restart?.installed).toBe("1.1.0");
  expect(result.listed[0]?.restart?.installed).toBe("1.1.0");

  expect(result.kept.restart?.since.epochMilliseconds).toBe(
    result.pending.restart?.since.epochMilliseconds,
  );

  expect(result.after.version).toBe("1.1.0");
  expect(result.after.restart).toBeUndefined();
});

test("a hello adds the machine with the default placement, and only a new machine or version is notable", async () => {
  const result = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const log = yield* Log;
      const worker = yield* attach(machineId("box"));

      const welcome = yield* sayHello(worker);
      const listed = yield* machines.list();

      yield* worker.drop;
      yield* until(machines.list(), (all) => all.every((m) => !m.connected));

      const again = yield* attach(machineId("box"));

      yield* sayHello(again);

      const upgraded = yield* attach(machineId("box"));

      yield* sayHello(upgraded, { version: "2.0.0" });

      const rows = yield* log.read({ limit: 10, kinds: ["system"] });
      const got = yield* machines.get({ machine: machineId("box") });

      return {
        welcome,
        listed: listed.map((m) => ({
          id: String(m.id),
          connected: m.connected,
          version: m.version,
          placement: m.placement,
        })),
        got: { version: got.version, connected: got.connected },
        // Rows written in one millisecond have no stable order
        rows: rows.entries
          .map(({ text, notable }) => ({ text, notable }))
          .toSorted(
            (a, b) =>
              a.text.localeCompare(b.text) ||
              Number(a.notable) - Number(b.notable),
          ),
      };
    }),
  );

  expect(result.welcome).toMatchObject({ machine: "box", placement });
  expect(result.listed).toEqual([
    { id: "box", connected: true, version: "1.0.0", placement },
  ]);
  expect(result.got).toEqual({ version: "2.0.0", connected: true });
  expect(result.rows).toEqual([
    { text: "box connected (version 1.0.0)", notable: false },
    { text: "box connected (version 1.0.0)", notable: true },
    { text: "box connected (version 2.0.0)", notable: true },
    {
      text: "box went away: the link was lost, with no reason given",
      notable: true,
    },
  ]);
});

test("a worker that announced a restart is away for that restart, one that didn't is lost, and the next hello clears it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const log = yield* Log;
      const id = machineId("box");
      const get = () => machines.get({ machine: id });

      const draining = yield* attach(id);

      yield* sayHello(draining);

      const before = yield* get();

      yield* sayHello(draining, { restart: { installed: "2.0.0" } });
      yield* draining.drop;
      yield* until(machines.list(), (all) => all.every((m) => !m.connected));

      const restarting = yield* get();

      const back = yield* attach(id);

      yield* sayHello(back, { version: "2.0.0", instance: "two" });

      const cleared = yield* get();

      // A worker that says nothing before its link drops, as an older one doesn't
      yield* back.drop;
      yield* until(machines.list(), (all) => all.every((m) => !m.connected));

      const lost = yield* get();
      const rows = yield* log.read({ limit: 20, kinds: ["system"] });

      return {
        before: before.awaySince,
        restarting: {
          since: restarting.awaySince !== undefined,
          installed: restarting.restart?.installed,
        },
        cleared: cleared.awaySince,
        lost: {
          since: lost.awaySince !== undefined,
          restart: lost.restart,
        },
        lines: rows.entries
          .filter(({ text }) => text.includes("went away"))
          .map(({ text, notable }) => ({ text, notable }))
          .toSorted((a, b) => a.text.localeCompare(b.text)),
      };
    }),
  );

  expect(result.before).toBeUndefined();
  expect(result.restarting).toEqual({ since: true, installed: "2.0.0" });
  expect(result.cleared).toBeUndefined();
  expect(result.lost).toEqual({ since: true, restart: undefined });
  expect(result.lines).toEqual([
    { text: "box went away: restarting onto 2.0.0", notable: true },
    {
      text: "box went away: the link was lost, with no reason given",
      notable: true,
    },
  ]);
});

test("a same-version reconnect after being away is notable and says how long, and a restart onto the version it runs doesn't say 'to' it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const log = yield* Log;
      const id = machineId("box");

      const first = yield* attach(id);

      yield* sayHello(first, { restart: { installed: "1.0.0" } });
      yield* first.drop;
      yield* until(machines.list(), (all) => all.every((m) => !m.connected));
      yield* Effect.sleep("1100 millis");

      const again = yield* attach(id);

      yield* sayHello(again);

      const rows = yield* log.read({ limit: 10, kinds: ["system"] });

      return rows.entries
        .filter(({ text }) => text.includes("restart") || text.includes("away"))
        .map(({ text, notable }) => ({ text, notable }));
    }),
  );

  expect(result).toHaveLength(3);
  expect(result).toContainEqual({
    text: "box will restart from 1.0.0",
    notable: true,
  });
  expect(result).toContainEqual({
    text: "box went away: restarting",
    notable: true,
  });

  expect(
    result.find(({ text }) => text.startsWith("box connected")),
  ).toMatchObject({
    text: expect.stringMatching(
      /^box connected \(version 1\.0\.0\), away \d+s$/,
    ),
    notable: true,
  });
});

test("a worker that says why it's stopping has that in its state and the Log", async () => {
  const reasons = [
    "stopped",
    "shutting-down",
    "rebooting",
    "restarting",
  ] as const;

  const result = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const log = yield* Log;

      const states = yield* Effect.forEach(reasons, (reason) =>
        Effect.gen(function* () {
          const id = machineId(reason);
          const worker = yield* attach(id);

          yield* sayHello(worker, { restart: { reason } });
          yield* worker.drop;

          yield* until(machines.list(), (all) =>
            all.every((each) => each.id !== id || !each.connected),
          );

          return (yield* machines.get({ machine: id })).restart?.reason;
        }),
      );

      const rows = yield* log.read({ limit: 40, kinds: ["system"] });

      return {
        states,
        lines: rows.entries
          .map(({ text }) => text)
          .filter((text) => !text.includes("connected"))
          .toSorted((a, b) => a.localeCompare(b)),
      };
    }),
  );

  expect(result.states).toEqual([...reasons]);

  expect(result.lines).toEqual([
    "rebooting is rebooting",
    "rebooting went away: rebooting",
    "restarting went away: restarting",
    "restarting will restart from 1.0.0",
    "shutting-down is shutting down",
    "shutting-down went away: shutting down",
    "stopped is being stopped",
    "stopped went away: stopped",
  ]);
});

test("a planned stop's reason is in the machine's state and the Log until its next process says hello", async () => {
  const result = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const log = yield* Log;
      const id = machineId("box");
      const worker = yield* attach(id);

      const restart = {
        reason: "stopped",
        pausedFor: "an OpenCode restart",
      } as const;

      yield* sayHello(worker, { restart });
      yield* worker.drop;

      yield* until(machines.list(), (all) =>
        all.every((each) => !each.connected),
      );

      const away = (yield* machines.get({ machine: id })).restart;

      yield* sayHello(yield* attach(id), { instance: "next" });

      const back = (yield* machines.get({ machine: id })).restart;
      const rows = yield* log.read({ limit: 20, kinds: ["system"] });

      return { away, back, lines: rows.entries.map(({ text }) => text) };
    }),
  );

  expect(result.away?.pausedFor).toBe("an OpenCode restart");
  expect(result.back).toBeUndefined();
  expect(result.lines).toContain(
    "box went away: paused for an OpenCode restart",
  );
});

test("a second hello on the same connection leaves it connected, announcing nothing new", async () => {
  const result = await run(
    Effect.gen(function* () {
      const channel = yield* Channel;
      const worker = yield* attach(machineId("box"));
      const seen: Array<string> = [];

      yield* channel.changes.pipe(
        Stream.runForEach((change) =>
          Effect.sync(() => {
            seen.push(`${change.machine}:${change.connected ? "up" : "down"}`);
          }),
        ),
        Effect.forkScoped,
      );
      yield* Effect.sleep("20 millis");

      yield* sayHello(worker);
      yield* sayHello(worker);
      yield* Effect.sleep("50 millis");

      return {
        seen,
        open: worker.link.isOpen(),
        connected: (yield* channel.connected).map(String),
      };
    }),
  );

  expect(result).toEqual({ seen: ["box:up"], open: true, connected: ["box"] });
});

test("an unknown machine is MachineNotFound for get, setPlacement, setName and forget", async () => {
  const result = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const missing = machineId("nobody");

      return [
        yield* Effect.flip(machines.get({ machine: missing })),
        yield* Effect.flip(
          machines.setPlacement({ machine: missing, placement }),
        ),
        yield* Effect.flip(machines.setName({ machine: missing, name: "X" })),
        yield* Effect.flip(machines.forget({ machine: missing })),
      ].map((error) => error._tag);
    }),
  );

  expect(result).toEqual([
    "MachineNotFound",
    "MachineNotFound",
    "MachineNotFound",
    "MachineNotFound",
  ]);
});

test("a machine's name is trimmed, kept over a later hello, cleared by a blank one, and each change is a notable row", async () => {
  const result = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const log = yield* Log;
      const worker = yield* attach(machineId("box"));
      const id = machineId("box");

      yield* sayHello(worker);

      const unnamed = yield* machines.get({ machine: id });

      const named = yield* machines.setName({
        machine: id,
        name: "  Desktop ",
      });

      yield* sayHello(worker);

      const afterHello = yield* machines.get({ machine: id });

      const cleared = yield* machines.setName({ machine: id, name: "   " });

      const rows = yield* log.read({
        limit: 10,
        kinds: ["system"],
        notableOnly: true,
      });

      return {
        unnamed: unnamed.name,
        named: named.name,
        afterHello: afterHello.name,
        cleared: "name" in cleared,
        // Rows written in one millisecond have no stable order
        rows: rows.entries.map((entry) => entry.text).toSorted(),
      };
    }),
  );

  expect(result).toEqual({
    unnamed: undefined,
    named: "Desktop",
    afterHello: "Desktop",
    cleared: false,
    rows: [
      "box connected (version 1.0.0)",
      "box is now called Desktop",
      "box is shown by its id again",
    ],
  });
});

test("a placement saved without a limit on agents keeps it, and null clears it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const id = machineId("alpha");

      yield* sayHello(yield* attach(id));

      const saved = (agents?: number | null) =>
        machines
          .setPlacement({
            machine: id,
            placement: {
              ...placement,
              ...(agents !== undefined && { agents }),
            },
          })
          .pipe(Effect.map((machine) => machine.placement.agents));

      return [yield* saved(10), yield* saved(), yield* saved(null)];
    }),
  );

  expect(result).toEqual([10, 10, undefined]);
});

test("setting herdrHome clears it on the other machines, and writes a notable row", async () => {
  const result = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const log = yield* Log;
      const a = yield* attach(machineId("alpha"));
      const b = yield* attach(machineId("beta"));

      yield* sayHello(a);
      yield* sayHello(b);

      yield* machines.setPlacement({
        machine: machineId("alpha"),
        placement: { ...placement, herdrHome: true },
      });
      yield* machines.setPlacement({
        machine: machineId("beta"),
        placement: { ...placement, lanes: 4, herdrHome: true },
      });

      const listed = yield* machines.list();

      const rows = yield* log.read({
        limit: 10,
        kinds: ["system"],
        notableOnly: true,
      });

      return {
        listed: listed.map((m) => ({
          id: String(m.id),
          lanes: m.placement.lanes,
          home: m.placement.herdrHome,
        })),
        placementRows: rows.entries.filter((e) =>
          e.text.startsWith("Placement"),
        ).length,
      };
    }),
  );

  expect(result.listed).toEqual([
    { id: "alpha", lanes: 2, home: false },
    { id: "beta", lanes: 4, home: true },
  ]);
  expect(result.placementRows).toBe(2);
});

test("place picks a connected machine that can take the request, and NoMachine when none can", async () => {
  const result = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const idle = machineId("idle");
      const a = yield* attach(machineId("alpha"));
      const b = yield* attach(machineId("beta"));

      yield* sayHello(a, {
        capabilities: {
          ...capabilities,
          runners: ["headless", "herdr"],
          tools: ["gh", "hc"],
        },
      });
      yield* sayHello(b, { capabilities: { ...capabilities, tools: ["gh"] } });

      const ask = (request: Parameters<Machines["Service"]["place"]>[0]) =>
        machines.place(request).pipe(
          Effect.map(String),
          Effect.catchTag("NoMachine", (error) => Effect.succeed(error._tag)),
        );

      const first = yield* ask({ kind: "run" });
      const needsHc = yield* ask({ kind: "run", tools: ["hc"] });
      const herdr = yield* ask({ kind: "session", runner: "herdr" });
      const impossible = yield* ask({ kind: "run", tools: ["missing"] });
      const named = yield* ask({ kind: "run", machine: machineId("beta") });
      const unknown = yield* ask({ kind: "run", machine: idle });

      yield* machines.setPlacement({
        machine: machineId("beta"),
        placement: { ...placement, lanes: 5, takesRuns: false },
      });
      yield* machines.setPlacement({
        machine: machineId("alpha"),
        placement: { ...placement, lanes: 1, takesSessions: false },
      });

      return {
        first,
        needsHc,
        herdr,
        impossible,
        named,
        unknown,
        runAfter: yield* ask({ kind: "run" }),
        sessionAfter: yield* ask({ kind: "session" }),
      };
    }),
  );

  expect(result).toEqual({
    first: "alpha",
    needsHc: "alpha",
    herdr: "alpha",
    impossible: "NoMachine",
    named: "beta",
    unknown: "NoMachine",
    runAfter: "alpha",
    sessionAfter: "beta",
  });
});

test("forgetting a machine that isn't connected deletes its row and leaves nothing connected", async () => {
  const result = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const channel = yield* Channel;
      const worker = yield* attach(machineId("box"));

      yield* sayHello(worker);
      yield* worker.drop;
      yield* until(channel.connected, (connected) => connected.length === 0);

      const before = (yield* machines.list()).map((m) => String(m.id));

      yield* machines.forget({ machine: machineId("box") });

      return {
        before,
        listed: yield* machines.list(),
        connected: yield* channel.connected,
        again: (yield* Effect.flip(
          machines.forget({ machine: machineId("box") }),
        ))._tag,
      };
    }),
  );

  expect(result).toEqual({
    before: ["box"],
    listed: [],
    connected: [],
    again: "MachineNotFound",
  });
});

test("a hello over plain HTTP, with no channel connection, is Unauthorized and stores nothing", async () => {
  const result = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const hello = yield* helloHandler;

      const error = yield* hello({
        machine: machineId("box"),
        protocol,
        version: "1.0.0",
        instance: "box-process",
        capabilities,
      }).pipe(
        Effect.provideService(CurrentCaller, {
          token: "tok_box",
          scope: "worker",
          machine: machineId("box"),
        }),
        Effect.flip,
      );

      return { tag: error._tag, listed: yield* machines.list() };
    }),
  );

  expect(result).toEqual({ tag: "Unauthorized", listed: [] });
});

test("forget closes the connection, deletes the row and announces the drop", async () => {
  const result = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const channel = yield* Channel;
      const worker = yield* attach(machineId("box"));

      yield* sayHello(worker);

      yield* machines.forget({ machine: machineId("box") });

      const gone = yield* until(
        channel.worker(machineId("box")),
        Option.isNone,
      );

      return {
        usable: Option.isSome(gone),
        listed: yield* machines.list(),
        open: yield* until(
          Effect.sync(() => worker.link.isOpen()),
          (isOpen) => !isOpen,
        ),
        missing: (yield* Effect.flip(
          machines.get({ machine: machineId("box") }),
        ))._tag,
      };
    }),
  );

  expect(result).toEqual({
    usable: false,
    listed: [],
    open: false,
    missing: "MachineNotFound",
  });
});

const reading = {
  at: DateTime.makeUnsafe(0),
  memory: { used: 8, total: 10 },
  swap: { used: 0, total: 0 },
  loadAverage: 1,
  threads: 8,
};

test("a load report is filed under the machine whose channel it came on, and no other", async () => {
  const listed = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const box = yield* attach(machineId("box"));
      const other = yield* attach(machineId("other"));

      yield* sayHello(box);
      yield* sayHello(other);
      yield* box.server["machines.reportLoad"](reading);

      return yield* machines.list();
    }),
  );

  expect(listed.map((each) => [each.id, each.load?.state])).toEqual([
    [machineId("box"), "full"],
    [machineId("other"), undefined],
  ]);
});

test("a machine that never reported, or not for 60 seconds, has no load", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const box = yield* attach(machineId("box"));

      yield* sayHello(box);

      const before = yield* machines.get({ machine: machineId("box") });

      yield* box.server["machines.reportLoad"](reading);

      const fresh = yield* machines.get({ machine: machineId("box") });

      yield* TestClock.adjust("61 seconds");

      const stale = yield* machines.get({ machine: machineId("box") });

      return [before, fresh, stale].map((each) => [
        each.connected,
        each.load !== undefined,
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  expect(seen).toEqual([
    [true, false],
    [true, true],
    [true, false],
  ]);
});

test("a machine that reports its load is held on a new connection until its first report, and one that never has isn't", async () => {
  const holds = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const box = yield* attach(machineId("box"));
      const old = yield* attach(machineId("old"));

      const hold = (id: string) =>
        machines
          .get({ machine: machineId(id) })
          .pipe(Effect.map((each) => each.hold));

      yield* sayHello(box);
      yield* sayHello(old);
      yield* box.server["machines.reportLoad"](reading);

      // A new link has no reading, as after a server restart
      const again = yield* attach(machineId("box"));

      yield* sayHello(again);

      const waiting = [yield* hold("box"), yield* hold("old")];

      yield* again.server["machines.reportLoad"](reading);

      const reported = yield* hold("box");
      const last = yield* attach(machineId("box"));

      yield* sayHello(last);
      yield* TestClock.adjust("36 seconds");

      // One that stops reporting, such as an older version, still gets work
      return { waiting, reported, never: yield* hold("box") };
    }).pipe(Effect.provide(TestClock.layer())),
  );

  expect(holds).toEqual({
    waiting: ["stale", undefined],
    reported: undefined,
    never: undefined,
  });
});

test("forgetting a machine takes it out of coordinators' lists and the settings", async () => {
  const left = await run(
    Effect.gen(function* () {
      const machines = yield* Machines;
      const infra = yield* Infra;
      const sql = yield* SqlClient.SqlClient;
      const box = yield* attach(machineId("box"));

      yield* sayHello(box);
      yield* infra.setSettings(
        Struct.assign(yield* infra.settings(), {
          coordinatorMachine: machineId("box"),
        }),
      );

      for (const [id, list] of [
        ["both", '["box","other"]'],
        ["only", '["box"]'],
      ])
        yield* sql`INSERT INTO coordinators (id, name, description, remit, state, position, worker_machines)
          VALUES (${id}, ${id}, '', '{}', 'active', 0, ${list})`;

      yield* machines.forget({ machine: machineId("box") });

      const lists = yield* sql<{
        readonly worker_machines: string | null;
      }>`SELECT worker_machines FROM coordinators ORDER BY id`;

      return { lists, settings: yield* infra.settings() };
    }),
  );

  expect(left.lists.map((each) => each.worker_machines)).toEqual([
    '["other"]',
    null,
  ]);
  expect(left.settings.coordinatorMachine).toBeUndefined();
});
