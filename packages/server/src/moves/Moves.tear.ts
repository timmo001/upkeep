/**
 * A Tear model of Moves over its real `layerSql` and Sessions' real one,
 * tables in memory, with stand-in workers on two machines that record each
 * pack, unpack and stop in order, and a test clock. Seeded, overlapping
 * calls: sessions starting on either machine, moves between them, machines
 * dropping and coming back, a pack or a landing failing, cancels and clock
 * advances, and the new machine's link dropping right after it has landed (the
 * copy made, its answer lost), and the old machine refusing at its check. Each call runs under a `Random` seeded by the trial and the
 * call's turn, so a replay makes the same ids.
 *
 * It checks the state machine: a move that ended never changes again; an
 * original is never archived before its copy has landed; a failed
 * or cancelled move has neither landed nor archived anything; a waiting one
 * has archived nothing and made its copy once; a done move has
 * both and its session points at the new machine; any other move still has
 * its session on the old one until it lands; a start of a session that's
 * already moving is refused; and one the old machine refuses never starts.
 */
/* oxlint-disable anti-slop-effect/no-manual-tag-comparison -- the model reads replies by tag */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { MachineId, SessionId } from "@upkeep/api/ids";
import { handOverAfter } from "@upkeep/api/moves/handover";
import { MoveId, moveEnded, type MoveState } from "@upkeep/api/moves/Schema";
import { Service } from "@upkeep/api/moves/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
import {
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Random,
  Ref,
  Result,
  Schema,
  Scope,
  Clock,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { Snapshots } from "./Snapshots.ts";
import { Fixture, layer } from "./testing.ts";

const machines = ["alpha", "beta"] as const;

type Machine = (typeof machines)[number];

type Act =
  | { op: "session"; machine: Machine }
  | { op: "move"; n: number; to: Machine }
  | { op: "again"; n: number; to: Machine }
  | { op: "cancel"; k: number }
  | {
      op: "link";
      machine: Machine;
      up: boolean;
      reason?: "shutting-down" | "stopped";
    }
  | { op: "copy"; n: number }
  | { op: "fail"; step: "pack" | "unpack"; on: boolean }
  | { op: "drop"; times: number }
  | { op: "refuse"; on: boolean }
  | { op: "advance"; minutes: number };

const Reply = Schema.Struct({ op: Schema.String, outcome: Schema.String });

const decodeReply = Schema.decodeUnknownSync(Reply);

interface MoveView {
  readonly k: number;
  readonly session: number;
  readonly from: string;
  readonly to: string;
  readonly state: MoveState;
  readonly carriedOn: boolean;
}

interface Snap {
  readonly sessions: ReadonlyArray<{
    readonly n: number;
    readonly id: string;
    readonly machine: string;
  }>;
  readonly moves: ReadonlyArray<MoveView>;
  readonly events: ReadonlyArray<string>;
  readonly changedAfterEnd: ReadonlyArray<string>;
  /** Moves off a machine that may still have been working. */
  readonly early: ReadonlyArray<string>;
}

type Out = Layer.Success<typeof layer>;

interface App {
  readonly seed: string;
  readonly calls: { n: number };
  readonly scope: Scope.Closeable;
  readonly context: Context.Context<Out>;
  inflight: number;
  readonly ids: Array<string>;
  readonly moveIds: Array<string>;
  readonly ended: Map<string, MoveState>;
  readonly changed: Array<string>;
  /** The old machine is refusing every move at its check, so every start must be refused. */
  refusing: boolean;
  /** Since when each machine has been away, and why it said it was going. */
  readonly down: Map<string, { since: number; reason: string | undefined }>;
  /** How often each machine's link has gone. */
  readonly drops: Map<string, number>;
  /** Machines whose link is on its way back. */
  readonly joining: Set<string>;
  readonly early: Array<string>;
  /** Moves the model asked for while their old machine was there. */
  readonly asked: Set<string>;
}

const tick = (n: number) =>
  Effect.runPromise(
    Effect.forEach(Array.from({ length: n }), () => Effect.yieldNow),
  );

const on = async <A, E>(app: App, effect: Effect.Effect<A, E, Out>) =>
  Effect.runPromiseExit(
    effect.pipe(
      Random.withSeed(`${app.seed}:${app.calls.n++}`),
      Effect.provide(app.context),
    ),
  );

const number = (app: App, id: string) => {
  const known = app.ids.indexOf(id);

  if (known >= 0) return known;

  app.ids.push(id);

  return app.ids.length - 1;
};

const moveNumber = (app: App, id: string) => {
  const known = app.moveIds.indexOf(id);

  if (known >= 0) return known;

  app.moveIds.push(id);

  return app.moveIds.length - 1;
};

const opencode = { tools: ["opencode"], handover: true };

/** How long a machine must have been away before anything may carry its sessions on. */
const stoppedAfter = (reason: string | undefined) => {
  if (reason === "stopped") return Number.POSITIVE_INFINITY;

  return reason === "shutting-down" ? 0 : handOverAfter;
};

const movesHost = host<App, Act, typeof Reply.Type, Snap>({
  open: async (ctx) => {
    const seed = ctx.seed.toString();
    const scope = await Effect.runPromise(Scope.make());

    const context = await Effect.runPromise(
      Layer.buildWithScope(layer, scope).pipe(Random.withSeed(`${seed}:base`)),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const fixture = yield* Fixture;

        yield* Effect.forEach(machines, (machine) =>
          fixture.connect(machine, opencode),
        );
      }).pipe(Effect.provide(context)),
    );

    return {
      seed,
      calls: { n: 0 },
      scope,
      context,
      inflight: 0,
      ids: [],
      moveIds: [],
      ended: new Map(),
      changed: [],
      refusing: false,
      down: new Map(),
      drops: new Map(),
      joining: new Set(),
      early: [],
      asked: new Set(),
    };
  },
  act: async (app, a) => {
    app.inflight += 1;

    try {
      return await call(app, a);
    } finally {
      app.inflight -= 1;
    }
  },
  observe: async (app): Promise<Snap> => {
    while (app.inflight > 0) await tick(1);

    await tick(60);

    const exit = await on(
      app,
      Effect.gen(function* () {
        const sessions = yield* Sessions.Service;
        const moves = yield* Service;
        const fixture = yield* Fixture;

        return {
          sessions: yield* sessions.list({}),
          listed: yield* moves.list(),
          events: yield* fixture.events,
        };
      }),
    );

    if (!Exit.isSuccess(exit)) throw new Error("observe failed");

    const { sessions, listed, events } = exit.value;

    for (const move of listed.moves) {
      const away = app.down.get(move.from);

      // First seen off a machine that's been away since before it was made
      if (
        !app.moveIds.includes(move.id) &&
        away !== undefined &&
        away.since <= move.createdAt &&
        move.createdAt - away.since < stoppedAfter(away.reason)
      )
        app.early.push(
          `${move.id} left ${move.from} ${move.createdAt - away.since} ms after it went (${away.reason ?? "lost"})`,
        );

      const before = app.ended.get(move.id);

      if (before !== undefined && before !== move.state)
        app.changed.push(`${move.id} went from ${before} to ${move.state}`);

      if (moveEnded(move.state)) app.ended.set(move.id, move.state);
    }

    return {
      sessions: sessions
        .filter((session) => app.ids.includes(session.id))
        .map((session) => ({
          n: number(app, session.id),
          id: session.id,
          machine: session.machine,
        }))
        .toSorted((a, b) => a.n - b.n),
      moves: listed.moves
        .map((move) => ({
          k: moveNumber(app, move.id),
          session: number(app, move.session),
          from: move.from,
          to: move.to,
          state: move.state,
          // Upkeep's own, or asked for off a machine that was away
          carriedOn: !app.asked.has(move.id),
        }))
        .toSorted((a, b) => a.k - b.k),
      events,
      changedAfterEnd: [...app.changed],
      early: [...app.early],
    };
  },
  close: async (app) => {
    await Effect.runPromise(Scope.close(app.scope, Exit.void));
  },
});

const call = async (app: App, a: Act) => {
  switch (a.op) {
    case "session": {
      // A start pinned to a machine that's away waits for it, so it isn't
      // waited for: it's numbered whenever it lands
      const started = on(
        app,
        Effect.flatMap(Sessions.Service, (sessions) =>
          Effect.result(
            sessions.start({
              title: `Session ${app.calls.n}`,
              role: "builder",
              why: "A model session",
              prompt: "go",
              machine: MachineId.make(a.machine),
            }),
          ),
        ),
      ).then((exit) => {
        if (Exit.isSuccess(exit) && Result.isSuccess(exit.value))
          number(app, exit.value.success.id);

        return exit;
      });

      const exit = await Promise.race([
        started,
        tick(500).then(() => undefined),
      ]);

      if (exit === undefined) return { op: a.op, outcome: "waiting" };

      if (!Exit.isSuccess(exit)) throw new Error("start failed");

      return {
        op: a.op,
        outcome: Result.isSuccess(exit.value) ? "ok" : exit.value.failure._tag,
      };
    }

    case "move":
    case "again": {
      const session = SessionId.make(app.ids[a.n] ?? "ses_unknown");
      const away = new Set([...app.down.keys(), ...app.joining]);
      const drops = new Map(app.drops);

      const exit = await on(
        app,
        Effect.flatMap(Service, (moves) =>
          Effect.result(moves.start({ session, to: MachineId.make(a.to) })),
        ),
      );

      if (!Exit.isSuccess(exit)) throw new Error("move failed");

      if (Result.isSuccess(exit.value)) {
        const { id, from } = exit.value.success;

        // One that was away at any point of the call may not have been asked
        const there =
          !away.has(from) && app.drops.get(from) === drops.get(from);

        moveNumber(app, id);

        if (there) app.asked.add(id);

        // A machine that refuses at its check never lets a move start
        if (app.refusing && there)
          return { op: a.op, outcome: "started-while-refused" };
      }

      return {
        op: a.op,
        outcome: Result.isSuccess(exit.value) ? "ok" : exit.value.failure._tag,
      };
    }

    case "cancel": {
      const move = MoveId.make(app.moveIds[a.k] ?? "mv_unknown");

      const exit = await on(
        app,
        Effect.flatMap(Service, (moves) =>
          Effect.result(moves.cancel({ move })),
        ),
      );

      if (!Exit.isSuccess(exit)) throw new Error("cancel failed");

      return {
        op: a.op,
        outcome: Result.isSuccess(exit.value) ? "ok" : exit.value.failure._tag,
      };
    }

    case "copy": {
      const session = SessionId.make(app.ids[a.n] ?? "ses_unknown");

      await on(
        app,
        Effect.gen(function* () {
          const sessions = yield* Sessions.Service;
          const found = yield* sessions.get({ session });

          if (app.down.has(found.machine)) return;

          yield* (yield* Snapshots).keep({
            session,
            machine: found.machine,
            pack: Stream.succeed(
              new TextEncoder().encode(
                JSON.stringify({ sessions: [{ id: session }], folders: [] }),
              ),
            ),
            left: [],
            still: Effect.succeed(true),
          });
        }),
      );

      return { op: a.op, outcome: "ok" };
    }

    case "link": {
      const exit = await on(
        app,
        Effect.gen(function* () {
          const fixture = yield* Fixture;

          if (a.up) {
            app.down.delete(a.machine);
            app.joining.add(a.machine);
            yield* fixture.connect(a.machine, opencode);
            app.joining.delete(a.machine);

            return;
          }

          // A worker with no link can't say why it's going
          if (app.down.has(a.machine)) return;

          app.down.set(a.machine, {
            since: yield* Clock.currentTimeMillis,
            reason: a.reason,
          });
          app.drops.set(a.machine, (app.drops.get(a.machine) ?? 0) + 1);

          yield* fixture.disconnect(a.machine, undefined, a.reason);
        }),
      );

      if (!Exit.isSuccess(exit)) throw new Error("link failed");

      await tick(40);

      return { op: a.op, outcome: "ok" };
    }

    case "fail": {
      await on(
        app,
        Effect.flatMap(Fixture, (fixture) =>
          Ref.set(
            a.step === "pack" ? fixture.packFails : fixture.unpackFails,
            a.on ? `${a.step} fails` : undefined,
          ),
        ),
      );

      return { op: a.op, outcome: "ok" };
    }

    case "drop": {
      await on(
        app,
        Effect.flatMap(Fixture, (fixture) =>
          Ref.set(fixture.unpackDrops, a.times),
        ),
      );

      return { op: a.op, outcome: "ok" };
    }

    case "refuse": {
      await on(
        app,
        Effect.flatMap(Fixture, (fixture) =>
          Ref.set(
            fixture.checkRefuses,
            a.on ? "It has more changes than a move takes" : undefined,
          ),
        ),
      );

      app.refusing = a.on;

      return { op: a.op, outcome: "ok" };
    }

    case "advance": {
      await on(app, TestClock.adjust(Duration.minutes(a.minutes)));
      await tick(10);

      return { op: a.op, outcome: "ok" };
    }
  }
};

const allowed = new Map<string, ReadonlyArray<string>>([
  ["session", ["ok", "NoRunner", "LinkFailed", "waiting"]],
  ["move", ["ok", "MoveRefused"]],
  ["again", ["MoveRefused", "ok"]],
  ["cancel", ["ok", "MoveRefused"]],
  ["link", ["ok"]],
  ["copy", ["ok"]],
  ["fail", ["ok"]],
  ["drop", ["ok"]],
  ["refuse", ["ok"]],
  ["advance", ["ok"]],
]);

/** The copies of a session standing on a new machine: those imported, less those a refusal took back. */
const live = (events: ReadonlyArray<string>, id: string) =>
  events.filter(
    (event) => event.endsWith(` ${id}`) && event.startsWith("import"),
  ).length -
  events.filter((event) => event.endsWith(` ${id}`) && event.startsWith("undo"))
    .length;

const seen = (events: ReadonlyArray<string>, kind: string, id: string) =>
  events.findIndex((event) => {
    const [what, , session] = event.split(" ");

    return what === kind && session === id;
  });

export default test<Act, Record<string, never>, { moves: typeof movesHost }>({
  id: "moves",
  maxSteps: 30,
  concurrency: 3,
  hosts: { moves: movesHost },
  state: () => ({}),
  choices(w): Array<Choice<Act>> {
    const sessions = w.snapshots.moves?.sessions ?? [];
    const moves = w.snapshots.moves?.moves ?? [];
    const moved = new Set(moves.map((move) => move.session));

    const fixed: Array<Choice<Act>> = [
      ...machines.flatMap((machine) => [
        choice<Act>({ op: "session", machine }, 3),
        choice<Act>({ op: "link", machine, up: false }, 2),
        choice<Act>({
          op: "link",
          machine,
          up: false,
          reason: "shutting-down",
        }),
        choice<Act>({ op: "link", machine, up: false, reason: "stopped" }),
        choice<Act>({ op: "link", machine, up: true }, 3),
      ]),
      choice<Act>({ op: "fail", step: "pack", on: true }),
      choice<Act>({ op: "fail", step: "pack", on: false }, 2),
      choice<Act>({ op: "fail", step: "unpack", on: true }),
      choice<Act>({ op: "fail", step: "unpack", on: false }, 2),
      choice<Act>({ op: "drop", times: 1 }),
      choice<Act>({ op: "drop", times: 4 }, 2),
      choice<Act>({ op: "drop", times: 0 }, 2),
      choice<Act>({ op: "refuse", on: true }),
      choice<Act>({ op: "refuse", on: false }, 3),
      choice<Act>({ op: "advance", minutes: 1 }),
      choice<Act>({ op: "advance", minutes: 6 }, 2),
      ...sessions.map((session) =>
        choice<Act>({ op: "copy", n: session.n }, 2),
      ),
    ];

    const starts = sessions
      .filter((session) => !moved.has(session.n))
      .map((session) =>
        choice<Act>(
          {
            op: "move",
            n: session.n,
            to: session.machine === "alpha" ? "beta" : "alpha",
          },
          4,
        ),
      );

    const clashes = moves
      .filter((move) => !moveEnded(move.state))
      .map((move) =>
        choice<Act>({
          op: "again",
          n: move.session,
          to: move.to === "alpha" ? "alpha" : "beta",
        }),
      );

    const cancels = moves.map((move) =>
      choice<Act>({ op: "cancel", k: move.k }, 2),
    );

    return [...fixed, ...starts, ...clashes, ...cancels];
  },
  act(w, a) {
    w.hosts.moves.send(a);
  },
  reply(_w, _sent, rawReply) {
    const reply = decodeReply(rawReply);

    assert(
      (allowed.get(reply.op) ?? []).includes(reply.outcome),
      "calls-fail-only-as-told",
      `${reply.op} answered ${reply.outcome}`,
    );
  },
  check(w) {
    const { sessions, moves, events, changedAfterEnd, early } =
      w.snapshots.moves;

    // Its worker stops by the deadline, so nothing may carry a session on sooner
    for (const move of early)
      assert(false, "a-session-never-works-on-two", move);

    for (const change of changedAfterEnd)
      assert(false, "an-ended-move-never-changes", change);

    for (const session of sessions) {
      const going = moves.filter(
        (move) => move.session === session.n && !moveEnded(move.state),
      );

      assert(
        going.length <= 1,
        "a-session-is-never-moving-twice",
        `session ${session.n} has ${going.length} moves going`,
      );
    }

    // The ledger is in the order the workers were asked
    for (const [index, event] of events.entries()) {
      const [kind, , id = ""] = event.split(" ");

      if (kind !== "stop") continue;

      const landed = seen(events, "unpack", id);

      assert(
        landed >= 0 && landed < index,
        "an-original-is-never-archived-before-its-copy-landed",
        `${id} was archived with no landing before it`,
      );
    }

    for (const move of moves) {
      const session = sessions.find((each) => each.n === move.session);
      const id = session?.id ?? "";
      const landed = seen(events, "unpack", id);
      const archived = seen(events, "stop", id);

      assert(
        session !== undefined,
        "every-move-has-its-session",
        `move ${move.k} has no session`,
      );

      // A session moved again after a cancel or a failure shares its ledger
      if (moves.filter((other) => other.session === move.session).length > 1)
        continue;

      if (move.state === "done" && move.carriedOn) {
        // Its old machine was away, so there was no original to archive
        assert(
          landed >= 0,
          "a-carried-on-move-landed",
          `move ${move.k} is done with landing at ${landed}`,
        );
      } else if (move.state === "done") {
        assert(
          landed >= 0 && archived > landed,
          "a-done-move-landed-and-archived-the-original",
          `move ${move.k} is done with landing at ${landed} and archive at ${archived}`,
        );
      } else if (move.state === "landed") {
        assert(
          landed >= 0,
          "a-landed-move-has-landed",
          `move ${move.k} is landed with no landing`,
        );
      } else if (move.state === "waiting") {
        // A link that dropped while landing leaves a copy and the move waiting:
        // the original is still there, and the copy is the one, made once
        assert(
          archived < 0,
          "a-waiting-move-archived-nothing",
          `move ${move.k} is waiting but archive was ${archived}`,
        );
      } else if (move.state !== "moving") {
        assert(
          live(events, id) === 0 && archived < 0,
          "a-failed-or-cancelled-move-leaves-no-copy-and-archives-nothing",
          `move ${move.k} is ${move.state} but ${live(events, id)} copies are on and archive was ${archived}`,
        );
      }

      assert(
        events.filter((event) => event === `import beta ${id}`).length +
          events.filter((event) => event === `import alpha ${id}`).length <=
          1,
        "a-session-is-imported-once-per-move",
        `${id} was imported more than once by one move`,
      );

      if (move.state === "done" || move.state === "landed")
        assert(
          session?.machine === move.to,
          "a-landed-session-is-pointed-at-its-new-machine",
          `move ${move.k} landed on ${move.to} but its session is on ${session?.machine}`,
        );
      else if (move.state !== "moving")
        assert(
          session?.machine === move.from,
          "a-session-stays-where-it-was-until-it-lands",
          `move ${move.k} is ${move.state} but its session is on ${session?.machine}`,
        );
    }
  },
});
