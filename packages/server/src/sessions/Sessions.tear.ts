/**
 * A Tear model of Sessions over its real `layerSql` and tables in memory, with
 * the real Log, Work, Held, Coordinators, Infra, Runs and Checks, one
 * stand-in worker (in-process `WorkerRpcs` clients on two machines that
 * record what they're told) and a test clock set before any service builds.
 * Seeded, overlapping calls: starts (bare, under work, under a parent) on
 * either machine, wakes, compactions, fresh sessions for workers and for
 * coordinators, ends, observed states, machines dropping and coming back,
 * answers of his that wake a session, and clock advances. Each call runs
 * under a `Random` seeded by the trial and the call's turn, and the layer is
 * built under one seeded by the trial, so a replay makes the same ids.
 *
 * It checks that a reply of his (an answered question about a session) is
 * delivered at most once, only to a session of the coordinator that owns the
 * session it was about, and is never dropped: it has either been delivered or
 * is still stored for a machine that's away; that nothing unowned goes
 * anywhere but General, flagged, and nothing owned is flagged; and that a
 * fresh session keeps its predecessor's title and owner; and that a session
 * stalled for 31 minutes (running with no activity, or waiting on a
 * permission) has its coordinator woken at most once, and exactly once for a
 * permission wait.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction, anti-slop-effect/no-manual-tag-comparison -- the model spells calls as plain data and reads replies by tag */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as Held from "@upkeep/api/held/Service";
import { CoordinatorId, MachineId, SessionId } from "@upkeep/api/ids";
import { Service } from "@upkeep/api/sessions/Service";
import type { Session } from "@upkeep/api/sessions/Schema";
import * as Work from "@upkeep/api/work/Service";
import {
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Layer,
  Match,
  Random,
  Ref,
  Result,
  Schema,
  Scope,
} from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { Fixture, layer } from "./testing.ts";

const coordinatorIds = ["upkeep", "kestrel"] as const;

type Owner = (typeof coordinatorIds)[number];

const machines = ["alpha", "beta"] as const;

type Machine = (typeof machines)[number];

type Observed = "running" | "idle" | "waiting" | "ended";

type Act =
  | {
      op: "start";
      kind: "bare" | "work" | "child";
      coordinator: Owner;
      parent: number;
      machine: Machine;
    }
  | { op: "wake"; n: number; reason: "ask" | "handover" }
  | { op: "compact"; n: number }
  | { op: "fresh"; n: number }
  | { op: "freshCoordinator"; coordinator: Owner }
  | { op: "finish"; coordinator: Owner }
  | { op: "end"; n: number }
  | { op: "observe"; n: number; state: Observed }
  | { op: "link"; machine: Machine; up: boolean }
  | { op: "reply"; n: number }
  | {
      op: "stall";
      kind: "running" | "starting" | "waiting";
      coordinator: Owner;
    }
  | { op: "advance"; minutes: number }
  // A message its machine never answers, while others go on
  | { op: "hang"; n: number; late: boolean; send: "reply" | "wake" };

const Reply = Schema.Struct({
  op: Schema.String,
  outcome: Schema.String,
  marker: Schema.String,
  coordinator: Schema.String,
  titleBefore: Schema.String,
  titleAfter: Schema.String,
  ownerBefore: Schema.String,
  ownerAfter: Schema.String,
});

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);

/** The time of the last thing a stalled session did: long before the model's clock starts, and the same for every stall, so one stall is one key. */
const quiet = DateTime.makeUnsafe("2020-01-01T00:00:00Z");

const blank: Reply = {
  op: "",
  outcome: "ok",
  marker: "",
  coordinator: "",
  titleBefore: "",
  titleAfter: "",
  ownerBefore: "",
  ownerAfter: "",
};

interface ItemView {
  readonly n: number;
  readonly role: string;
  readonly state: string;
  readonly coordinator: string;
  readonly flagged: boolean;
  readonly bare: boolean;
}

interface DeliveryView {
  readonly session: number;
  readonly sessionCoordinator: string;
  readonly message: string;
  /** Unanswered by a session since ended, so sent again to the one after it. */
  readonly superseded: boolean;
}

interface Snap {
  readonly items: ReadonlyArray<ItemView>;
  readonly deliveries: ReadonlyArray<DeliveryView>;
  readonly pending: ReadonlyArray<string>;
  readonly stranded: ReadonlyArray<string>;
  readonly replies: ReadonlyArray<{
    readonly marker: string;
    readonly coordinator: string;
  }>;
}

type Out = Layer.Success<ReturnType<typeof layer>>;

interface App {
  readonly seed: string;
  readonly calls: { n: number; replies: number };
  readonly scope: Scope.Closeable;
  readonly context: Context.Context<Out>;
  inflight: number;
  readonly ids: Array<string>;
  readonly numbers: Map<string, number>;
  readonly bare: Set<string>;
  readonly roles: Map<string, string>;
  readonly replies: Array<{ marker: string; coordinator: string }>;
}

const tick = (n: number) =>
  Effect.runPromise(
    Effect.forEach(Array.from({ length: n }), () => Effect.yieldNow),
  );

const number = (app: App, id: string) => {
  const known = app.numbers.get(id);

  if (known !== undefined) return known;

  app.numbers.set(id, app.ids.length);
  app.ids.push(id);

  return app.ids.length - 1;
};

const on = async <A, E>(app: App, effect: Effect.Effect<A, E, Out>) =>
  Effect.runPromiseExit(
    effect.pipe(
      Random.withSeed(`${app.seed}:${app.calls.n++}`),
      Effect.provide(app.context),
    ),
  );

const outcome = <E extends { readonly _tag: string }>(
  result: Result.Result<unknown, E>,
) => (Result.isSuccess(result) ? "ok" : result.failure._tag);

const wakeRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<{
    readonly session: string;
    readonly message: string;
    readonly reason: string;
    readonly role: string;
    readonly state: string;
    readonly opencode: string | null;
  }>`SELECT w.session AS session, w.message AS message, w.reason AS reason, s.role AS role, s.state AS state, w.opencode AS opencode
    FROM session_wakes w JOIN sessions s ON s.id = w.session ORDER BY w.rowid`;
});

/** Each message a worker has or the server keeps: one that arrived unanswered is both. */
const sentOrKept = Effect.gen(function* () {
  const delivered = yield* (yield* Fixture).delivered;
  const keys = new Set(delivered.map((delivery) => delivery.key));
  const kept = (yield* wakeRows).filter((row) => !keys.has(row.opencode ?? ""));

  return [...delivered, ...kept];
});

const liveSuccessor = (
  all: ReadonlyArray<{
    readonly id: string;
    readonly state: string;
    readonly replaces?: string | undefined;
  }>,
  id: string,
): boolean => {
  const next = all.find((session) => session.replaces === id);

  if (next === undefined) return false;

  return next.state !== "ended" || liveSuccessor(all, next.id);
};

const sessionsHost = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const seed = ctx.seed.toString();
    const scope = await Effect.runPromise(Scope.make());

    const context = await Effect.runPromise(
      Layer.buildWithScope(layer(), scope).pipe(
        Random.withSeed(`${seed}:base`),
      ),
    );

    const app: App = {
      seed,
      calls: { n: 0, replies: 0 },
      scope,
      context,
      inflight: 0,
      ids: [],
      numbers: new Map(),
      bare: new Set(),
      roles: new Map(),
      replies: [],
    };

    const started = await Effect.runPromise(
      Effect.gen(function* () {
        const fixture = yield* Fixture;
        const sessions = yield* Service;
        const coordinators = yield* Coordinators.Service;

        yield* Effect.forEach(machines, (machine) => fixture.connect(machine));

        return yield* Effect.forEach(
          [...coordinatorIds, "general"] as const,
          (coordinator) =>
            Effect.gen(function* () {
              const { name } = yield* coordinators.get({
                coordinator: CoordinatorId.make(coordinator),
              });

              const session = yield* sessions.start({
                title: `Coordinator: ${name}`,
                role: "coordinator",
                why: "Its own session",
                prompt: "",
                coordinator: CoordinatorId.make(coordinator),
                machine: MachineId.make("alpha"),
              });

              yield* coordinators.attachSession({
                coordinator: CoordinatorId.make(coordinator),
                session: session.id,
              });

              return session.id;
            }),
        );
      }).pipe(Random.withSeed(`${seed}:setup`), Effect.provide(context)),
    );

    for (const id of started) {
      number(app, id);
      app.roles.set(id, "coordinator");
    }

    return app;
  },
  act: async (app, a): Promise<Reply> => {
    app.inflight += 1;

    try {
      return await call(app, a);
    } finally {
      app.inflight -= 1;
    }
  },
  observe: async (app): Promise<Snap> => {
    while (app.inflight > 0) await tick(1);

    await tick(40);

    const exit = await on(
      app,
      Effect.gen(function* () {
        const sessions = yield* Service;
        const fixture = yield* Fixture;

        const all = yield* sessions.list({});

        return {
          all,
          delivered: yield* fixture.delivered,
          unanswered: yield* fixture.unanswered,
          pending: yield* wakeRows,
        };
      }),
    );

    if (!Exit.isSuccess(exit)) throw new Error("list failed");

    const { all, delivered, unanswered, pending } = exit.value;

    const coordinatorOf = new Map<string, string>(
      all.map((session) => [session.id, session.owner.coordinator]),
    );

    return {
      items: all
        .map((session) => ({
          n: number(app, session.id),
          role: session.role,
          state: session.state,
          coordinator: session.owner.coordinator,
          flagged: session.owner.flagged !== undefined,
          bare: app.bare.has(session.id),
        }))
        .toSorted((a, b) => a.n - b.n),
      deliveries: delivered.map((delivery) => ({
        session: number(app, delivery.session),
        sessionCoordinator: coordinatorOf.get(delivery.session) ?? "",
        message: delivery.message,
        superseded:
          unanswered.includes(delivery.key) &&
          all.some(
            (session) =>
              session.id === delivery.session && session.state === "ended",
          ),
      })),
      pending: pending.map((row) => row.message),
      stranded: pending
        .filter(
          (row) =>
            row.reason === "reply" &&
            row.state === "ended" &&
            (row.role !== "coordinator" || liveSuccessor(all, row.session)),
        )
        .map((row) => `${row.reason} on ${number(app, row.session)}`),
      replies: app.replies.map((reply) => ({ ...reply })),
    };
  },
  close: async (app) => {
    await Effect.runPromise(Scope.close(app.scope, Exit.void));
  },
});

const call = async (app: App, a: Act): Promise<Reply> => {
  const id = (n: number) => SessionId.make(app.ids[n] ?? "ses_unknown");

  switch (a.op) {
    case "start": {
      const exit = await on(
        app,
        Effect.gen(function* () {
          const sessions = yield* Service;
          const work = yield* Work.Service;

          const given = yield* Match.value(a.kind).pipe(
            Match.when("work", () =>
              work
                .create({
                  kind: "task",
                  title: "A task",
                  stages: ["build"],
                  coordinator: CoordinatorId.make(a.coordinator),
                })
                .pipe(Effect.map((created) => ({ work: created.id }))),
            ),
            Match.when("child", () => Effect.succeed({ parent: id(a.parent) })),
            Match.when("bare", () => Effect.succeed({})),
            Match.exhaustive,
          );

          return yield* Effect.result(
            sessions.start({
              title: `Worker ${app.calls.n}`,
              role: "builder",
              why: "A model session",
              prompt: "go",
              machine: MachineId.make(a.machine),
              ...given,
            }),
          );
        }),
      );

      if (!Exit.isSuccess(exit)) throw new Error("start failed");

      if (Result.isSuccess(exit.value)) {
        const started = exit.value.success;

        number(app, started.id);
        app.roles.set(started.id, "builder");

        if (a.kind === "bare") app.bare.add(started.id);
      }

      return { ...blank, op: "start", outcome: outcome(exit.value) };
    }

    case "wake":
    case "compact":
    case "end":
    case "observe": {
      const session = id(a.n);

      const exit = await on(
        app,
        Effect.flatMap(Service, (sessions) =>
          Effect.result(
            Match.value(a).pipe(
              Match.when({ op: "wake" }, (given) =>
                sessions.wake({
                  session,
                  reason: given.reason,
                  message: `wake ${app.calls.n}`,
                }),
              ),
              Match.when({ op: "compact" }, () =>
                sessions.compact({ session }),
              ),
              Match.when({ op: "end" }, () => sessions.end({ session })),
              Match.when({ op: "observe" }, (given) =>
                sessions.observe({ session, state: given.state }),
              ),
              Match.exhaustive,
            ),
          ),
        ),
      );

      if (!Exit.isSuccess(exit)) throw new Error(`${a.op} failed`);

      return { ...blank, op: a.op, outcome: outcome(exit.value) };
    }

    case "fresh":
    case "freshCoordinator": {
      const exit = await on(
        app,
        Effect.gen(function* () {
          const sessions = yield* Service;
          const coordinators = yield* Coordinators.Service;

          const oldId =
            a.op === "fresh"
              ? id(a.n)
              : (yield* coordinators.get({
                  coordinator: CoordinatorId.make(a.coordinator),
                })).session;

          if (oldId === undefined) return { fresh: undefined, old: undefined };

          const old = yield* sessions.get({ session: oldId });

          // A fresh start asked for twice at once must start one session
          const twice = (coordinator: CoordinatorId) =>
            Effect.all(
              ["Carry on", undefined].map((handover) =>
                coordinators.freshSession({
                  coordinator,
                  ...(handover !== undefined && { handover }),
                  reason: "by-hand",
                }),
              ),
              { concurrency: 2 },
            ).pipe(
              Effect.flatMap(([one, two]) =>
                one !== undefined && one.id === two?.id
                  ? Effect.succeed(one)
                  : Effect.die("Two fresh starts at once started two sessions"),
              ),
            );

          const asked: Effect.Effect<Session, { readonly _tag: string }> =
            a.op === "fresh"
              ? sessions.fresh({ session: oldId, handover: "Carry on" })
              : twice(CoordinatorId.make(a.coordinator));

          const fresh = yield* Effect.result(asked);

          return { fresh, old };
        }),
      );

      if (!Exit.isSuccess(exit)) throw new Error("fresh failed");

      const { fresh, old } = exit.value;

      if (fresh === undefined || old === undefined)
        return { ...blank, op: "fresh", outcome: "none" };

      if (Result.isFailure(fresh))
        return { ...blank, op: "fresh", outcome: fresh.failure._tag };

      number(app, fresh.success.id);
      app.roles.set(fresh.success.id, old.role);

      if (app.bare.has(old.id)) app.bare.add(fresh.success.id);

      return {
        ...blank,
        op: "fresh",
        titleBefore: old.title,
        titleAfter: fresh.success.title,
        ownerBefore: JSON.stringify(old.owner),
        ownerAfter: JSON.stringify(fresh.success.owner),
      };
    }

    case "finish": {
      // Each coordinator has its own request, so another's isn't counted
      const request = `wiki.saveState (coordinator "${a.coordinator}")`;

      // Two pieces of work finished back to back under an idle coordinator: the gate asks for at most one checkpoint
      const exit = await on(
        app,
        Effect.gen(function* () {
          const sessions = yield* Service;
          const coordinators = yield* Coordinators.Service;
          const work = yield* Work.Service;
          const coordinator = CoordinatorId.make(a.coordinator);

          const closures = Effect.gen(function* () {
            return (yield* sentOrKept).filter((each) =>
              each.message.includes(request),
            ).length;
          });

          const known = (yield* coordinators.get({ coordinator })).session;

          const session =
            known ??
            (yield* coordinators.freshSession({
              coordinator,
              reason: "by-hand",
            })).id;

          const before = yield* closures;

          for (let each = 0; each < 2; each++) {
            const item = yield* work.create({
              kind: "task",
              title: "A task",
              stages: ["build"],
              coordinator,
            });

            yield* work.update({ work: item.id, patch: { state: "done" } });
            yield* sessions.observe({ session, state: "running" });
            yield* sessions.observe({ session, state: "idle" });
          }

          return before;
        }),
      );

      if (!Exit.isSuccess(exit))
        return { ...blank, op: "finish", outcome: "defect" };

      await tick(40);

      const after = await on(
        app,
        Effect.gen(function* () {
          return (yield* sentOrKept).filter((each) =>
            each.message.includes(request),
          ).length;
        }),
      );

      if (!Exit.isSuccess(after))
        return { ...blank, op: "finish", outcome: "defect" };

      return {
        ...blank,
        op: "finish",
        marker: String(after.value - exit.value),
      };
    }

    case "link": {
      const exit = await on(
        app,
        Effect.flatMap(Fixture, (fixture) =>
          // Long away, so a start is refused at once: the model's clock only
          // moves between steps
          a.up
            ? fixture.connect(a.machine)
            : fixture.disconnect(a.machine, Duration.minutes(5)),
        ),
      );

      if (!Exit.isSuccess(exit)) throw new Error("link failed");

      await tick(20);

      return { ...blank, op: "link" };
    }

    case "reply": {
      const marker = `[R${app.calls.replies++}]`;
      const session = id(a.n);

      const exit = await on(
        app,
        Effect.gen(function* () {
          const sessions = yield* Service;
          const held = yield* Held.Service;

          const found = yield* sessions.get({ session });

          const item = yield* held.hold({
            kind: "decision",
            coordinator: found.owner.coordinator,
            title: `Ask ${marker}`,
            summary: "",
            recommendation: "yes",
            choices: [{ id: "yes", label: "Yes" }],
            about: { session },
          });

          yield* held.answer({
            held: item.id,
            choice: "yes",
            from: "dashboard",
          });

          return found.owner.coordinator;
        }),
      );

      if (!Exit.isSuccess(exit)) throw new Error("reply failed");

      app.replies.push({ marker, coordinator: exit.value });

      await tick(40);

      return { ...blank, op: "reply", marker, coordinator: exit.value };
    }

    case "stall": {
      // A session of its own, so nothing else in the round touches it: it
      // stalls for 31 minutes, one stall, and its coordinator is told at most once
      const started = await on(
        app,
        Effect.gen(function* () {
          const sessions = yield* Service;
          const work = yield* Work.Service;
          const fixture = yield* Fixture;

          const created = yield* work.create({
            kind: "task",
            title: "A task",
            stages: ["build"],
            coordinator: CoordinatorId.make(a.coordinator),
          });

          const session = yield* Effect.result(
            sessions.start({
              title: `Staller ${app.calls.n}`,
              role: "builder",
              why: "A stalled model session",
              prompt: "go",
              machine: MachineId.make("alpha"),
              work: created.id,
            }),
          );

          if (Result.isFailure(session)) return session.failure._tag;

          number(app, session.success.id);
          app.roles.set(session.success.id, "builder");

          if (a.kind === "waiting")
            yield* sessions.observe({
              session: session.success.id,
              state: "waiting",
              until: "permission: run ls",
            });
          else if (a.kind === "starting")
            yield* sessions.observe({
              session: session.success.id,
              state: "starting",
            });
          else
            yield* Ref.set(fixture.transcript, [
              {
                id: "m0",
                role: "assistant",
                text: "",
                parts: [
                  {
                    type: "tool",
                    name: "shell",
                    state: { status: "running" },
                    time: { created: DateTime.toEpochMillis(quiet) },
                  },
                ],
                at: quiet,
              },
            ]);

          return session.success.id;
        }),
      );

      if (!Exit.isSuccess(started))
        return { ...blank, op: "stall", outcome: "defect" };

      if (started.value === "NoRunner" || started.value === "LinkFailed")
        return { ...blank, op: "stall", outcome: started.value };

      for (let minute = 0; minute < 31; minute++) {
        await on(app, TestClock.adjust(Duration.minutes(1)));
        await tick(40);
      }

      const counted = await on(
        app,
        Effect.gen(function* () {
          return (yield* sentOrKept).filter(
            (each) =>
              each.message.includes(`(${started.value})`) &&
              /looks stuck|waiting \d+ minutes|starting for \d+ minutes/.test(
                each.message,
              ),
          ).length;
        }),
      );

      if (!Exit.isSuccess(counted))
        return { ...blank, op: "stall", outcome: "defect" };

      return {
        ...blank,
        op: "stall",
        marker: `${a.kind}:${counted.value}`,
      };
    }

    case "advance": {
      const exit = await on(app, TestClock.adjust(Duration.minutes(a.minutes)));

      if (!Exit.isSuccess(exit)) throw new Error("advance failed");

      await tick(10);

      return { ...blank, op: "advance" };
    }

    case "hang": {
      const set = (how: "lost" | "late" | undefined) =>
        on(
          app,
          Effect.gen(function* () {
            yield* Ref.set((yield* Fixture).hang, how);
          }),
        );

      await set(a.late ? "late" : "lost");

      const sending = call(
        app,
        a.send === "reply"
          ? { op: "reply", n: a.n }
          : { op: "wake", n: a.n, reason: "ask" },
      );

      await tick(40);
      // Taken or not, nothing sent after this hangs
      await set(undefined);
      await tick(40);
      await on(app, TestClock.adjust(Duration.minutes(2)));

      return { ...(await sending), op: "hang" };
    }
  }
};

const allowed = new Map<string, ReadonlyArray<string>>([
  ["start", ["ok", "NoRunner", "LinkFailed"]],
  ["wake", ["ok", "SessionEnded", "NoRunner", "SessionNotFound"]],
  ["compact", ["ok", "SessionEnded", "NoRunner", "SessionNotFound"]],
  ["end", ["ok", "SessionNotFound"]],
  ["observe", ["ok", "SessionNotFound"]],
  ["fresh", ["ok", "none", "NoRunner", "SessionNotFound", "LinkFailed"]],
  ["finish", ["ok", "defect"]],
  ["link", ["ok"]],
  ["reply", ["ok"]],
  ["stall", ["ok", "NoRunner", "LinkFailed"]],
  ["advance", ["ok"]],
  ["hang", ["ok", "SessionEnded", "NoRunner", "SessionNotFound"]],
]);

export default test<
  Act,
  Record<string, never>,
  { sessions: typeof sessionsHost }
>({
  id: "sessions",
  maxSteps: 28,
  concurrency: 3,
  hosts: { sessions: sessionsHost },
  state: () => ({}),
  choices(w): Array<Choice<Act>> {
    const items = (w.snapshots.sessions?.items ?? []).filter(
      (item) => item.role !== "coordinator",
    );

    const starts = coordinatorIds.flatMap((coordinator) =>
      machines.flatMap((machine) => [
        choice<Act>(
          { op: "start", kind: "work", coordinator, parent: 0, machine },
          2,
        ),
      ]),
    );

    const fixed: Array<Choice<Act>> = [
      ...machines.flatMap((machine) => [
        choice<Act>(
          {
            op: "start",
            kind: "bare",
            coordinator: "upkeep",
            parent: 0,
            machine,
          },
          2,
        ),
        choice<Act>({ op: "link", machine, up: false }, 2),
        choice<Act>({ op: "link", machine, up: true }, 3),
      ]),
      ...coordinatorIds.map((coordinator) =>
        choice<Act>({ op: "freshCoordinator", coordinator }),
      ),
      ...coordinatorIds.map((coordinator) =>
        choice<Act>({ op: "finish", coordinator }),
      ),
      choice<Act>({ op: "advance", minutes: 1 }),
      choice<Act>({ op: "advance", minutes: 11 }),
      ...coordinatorIds.flatMap((coordinator) =>
        (["running", "starting", "waiting"] as const).map((kind) =>
          choice<Act>({ op: "stall", kind, coordinator }),
        ),
      ),
    ];

    const targeted = items.slice(-6).flatMap((item): Array<Choice<Act>> => [
      choice<Act>({ op: "wake", n: item.n, reason: "ask" }),
      choice<Act>({ op: "wake", n: item.n, reason: "handover" }),
      choice<Act>({ op: "compact", n: item.n }),
      choice<Act>({ op: "fresh", n: item.n }),
      choice<Act>({ op: "end", n: item.n }),
      choice<Act>({ op: "reply", n: item.n }, 4),
      ...[false, true].flatMap((late) =>
        (["reply", "wake"] as const).map((send) =>
          choice<Act>({ op: "hang", n: item.n, late, send }),
        ),
      ),
      ...machines.map((machine) =>
        choice<Act>({
          op: "start",
          kind: "child",
          coordinator: "upkeep",
          parent: item.n,
          machine,
        }),
      ),
      ...(["running", "idle", "waiting", "ended"] as const).map((state) =>
        choice<Act>({ op: "observe", n: item.n, state }),
      ),
    ]);

    return [...starts, ...fixed, ...targeted];
  },
  act(w, a) {
    w.hosts.sessions.send(a);
  },
  reply(_w, sent, rawReply) {
    const raw = decodeReply(rawReply);
    const action = sent.action;

    assert(
      (allowed.get(raw.op) ?? []).includes(raw.outcome),
      "calls-fail-only-as-told",
      `${raw.op} answered ${raw.outcome}`,
    );

    if (action.op === "stall") {
      if (raw.outcome !== "ok") return;

      const [kind, count] = raw.marker.split(":");

      assert(
        Number(count) <= 1,
        "a-stall-wakes-its-coordinator-at-most-once",
        `${kind} stall woke ${count} times`,
      );

      // A permission wait needs no machine to be read, so it's never missed
      if (kind === "waiting" || kind === "starting")
        assert(
          Number(count) === 1,
          "a-session-waiting-on-a-permission-wakes-its-coordinator",
          `waiting stall woke ${count} times`,
        );

      return;
    }

    if (action.op === "finish") {
      if (raw.outcome !== "ok") return;

      assert(
        Number(raw.marker) <= 1,
        "finished-work-asks-for-one-checkpoint-at-a-time",
        `two finished pieces of work asked ${raw.marker} times`,
      );

      return;
    }

    if (action.op === "fresh" || action.op === "freshCoordinator") {
      if (raw.outcome !== "ok") return;

      expect(raw.titleAfter, "a-fresh-session-keeps-its-title").toEqual(
        raw.titleBefore,
      );
      expect(raw.ownerAfter, "a-fresh-session-keeps-its-owner").toEqual(
        raw.ownerBefore,
      );
    }
  },
  check(w) {
    const { items, deliveries, pending, stranded, replies } =
      w.snapshots.sessions;

    for (const row of stranded)
      assert(
        false,
        "no-reply-waits-on-an-ended-session-that-has-somewhere-to-go",
        `${row} is still pending on an ended session`,
      );

    for (const item of items) {
      assert(
        !item.flagged || item.coordinator === "general",
        "nothing-flagged-is-owned",
        `session ${item.n} is flagged unowned but owned by ${item.coordinator}`,
      );

      assert(
        !item.bare || (item.flagged && item.coordinator === "general"),
        "no-unowned-session-goes-anywhere-but-general-flagged",
        `session ${item.n} named no owner and is ${item.coordinator}, flagged ${item.flagged}`,
      );
    }

    for (const reply of replies) {
      const delivered = deliveries.filter((delivery) =>
        delivery.message.includes(reply.marker),
      );

      const stored = pending.filter((message) =>
        message.includes(reply.marker),
      );

      // OpenCode takes one id once, but can't tell a second session it has it
      const current = delivered.filter((delivery) => !delivery.superseded);

      assert(
        current.length <= 1,
        "a-reply-is-delivered-at-most-once",
        `${reply.marker} was delivered ${current.length} times`,
      );

      assert(
        delivered.length + stored.length >= 1,
        "a-reply-of-his-is-never-dropped",
        `${reply.marker} for ${reply.coordinator} was neither delivered nor stored`,
      );

      for (const delivery of delivered)
        assert(
          delivery.sessionCoordinator === reply.coordinator,
          "a-reply-goes-to-a-session-of-the-same-coordinator",
          `${reply.marker} for ${reply.coordinator} went to a session of ${delivery.sessionCoordinator}`,
        );
    }
  },
});
