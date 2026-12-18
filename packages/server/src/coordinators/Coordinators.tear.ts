/**
 * Coordinators as a Tear model: the real `layerSql` over S1's `:memory:`
 * store, the real Log and Work, a stand-in for Held and recording hooks,
 * driven by seeded, overlapping sends, accepts, declines, replies and
 * routes. The invariants
 * hold at every quiet point: a chain is declined at most once before General,
 * General's decline holds exactly one decision, an FYI never wakes anyone, no
 * message is in two states, and routing a subject twice gives one answer.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { Service } from "@upkeep/api/coordinators/Service";
import { CoordinatorId, MessageId, RepoSlug } from "@upkeep/api/ids";
import * as Work from "@upkeep/api/work/Service";
import { Effect, Layer, ManagedRuntime, Random, Ref, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { type Wake } from "./Hooks.ts";
import { Recorder, recordSessions, testLayer } from "./stand-ins.ts";

type Kind = "handover" | "ask" | "fyi";

type Act =
  | {
      readonly op: "send";
      readonly kind: Kind;
      readonly from: string;
      readonly to: string;
      readonly work: boolean;
    }
  | { readonly op: "accept"; readonly n: number }
  | { readonly op: "decline"; readonly n: number }
  | { readonly op: "reply"; readonly n: number }
  | { readonly op: "route"; readonly subject: number };

const Reply = Schema.Struct({
  outcome: Schema.String,
  first: Schema.String,
  second: Schema.String,
});

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);

interface Snap {
  readonly openHandovers: number;
  readonly openAsks: number;
  readonly messages: ReadonlyArray<string>;
  readonly fyiWakes: number;
  readonly held: number;
  readonly declinedByGeneral: number;
  readonly mostDeclinedInAChain: number;
  readonly disagreements: number;
  readonly badStates: ReadonlyArray<string>;
}

interface Row {
  readonly id: string;
  readonly chain: string;
  readonly kind: string;
  readonly from_id: string;
  readonly to_id: string;
  readonly work: string | null;
  readonly state: string;
}

interface ApiMessage {
  readonly id: string;
  readonly state: string;
}

/**
 * A test clock that never moves, so ids and times come only from the
 * trial's seed. It's set before the services build: Work forks an hourly
 * claim sweep, and jumping the clock past it later would wake it once for
 * every hour since 1970.
 */
const start = Date.parse("2026-03-10T12:00:00Z");

const makeRuntime = () =>
  ManagedRuntime.make(
    testLayer.pipe(
      Layer.provideMerge(Layer.effectDiscard(TestClock.setTime(start))),
      Layer.provideMerge(TestClock.layer()),
    ),
  );

interface App {
  readonly runtime: ReturnType<typeof makeRuntime>;
  readonly wakes: Ref.Ref<ReadonlyArray<Wake>>;
  readonly seed: string;
  readonly calls: { n: number };
}

/** Runs one call with a `Random` seeded by the trial and the call's turn, so a replay makes the same ids. */
const on = <A>(
  app: App,
  effect: Effect.Effect<
    A,
    never,
    ManagedRuntime.ManagedRuntime.Services<App["runtime"]>
  >,
) =>
  app.runtime.runPromise(
    effect.pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
  );

const participants = ["upkeep", "kestrel", "groundwork", "general"] as const;
const kinds: ReadonlyArray<Kind> = ["handover", "ask", "fyi"];

const subjects = [
  { repo: RepoSlug.make("timmo001/kestrel") },
  {
    repo: RepoSlug.make("home-assistant/core"),
    path: "homeassistant/components/system_bridge/sensor.py",
  },
  { repo: RepoSlug.make("nobody/nothing") },
  {},
] as const;

const allowedOutcomes = new Set([
  "ok",
  "none",
  "MessageClosed",
  "AlreadyDeclined",
]);

const sendChoices = participants.flatMap((from) =>
  participants
    .filter((to) => to !== from)
    .flatMap((to) =>
      kinds.flatMap((kind) =>
        kind === "handover"
          ? [
              choice<Act>({ op: "send", kind, from, to, work: true }, 2),
              choice<Act>({ op: "send", kind, from, to, work: false }),
            ]
          : [choice<Act>({ op: "send", kind, from, to, work: false })],
      ),
    ),
);

const outcome = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>,
) =>
  effect.pipe(
    Effect.match({
      onFailure: (error) => error._tag,
      onSuccess: () => "ok",
    }),
  );

const nothing = (value: string): Reply => ({
  outcome: value,
  first: "",
  second: "",
});

const openOf = Effect.fnUntraced(function* (kind: Kind) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<Row>`SELECT id, chain, kind, from_id, to_id, work, state
    FROM coordinator_messages WHERE kind = ${kind} AND state = 'open'`.pipe(
    Effect.map((rows) =>
      [...rows].toSorted((left, right) =>
        `${left.from_id}>${left.to_id}|${left.work === null ? "-" : "w"}|${left.id}`.localeCompare(
          `${right.from_id}>${right.to_id}|${right.work === null ? "-" : "w"}|${right.id}`,
        ),
      ),
    ),
  );
});

/** The sender's first unfinished work, or a new task for them. */
const workOf = Effect.fnUntraced(function* (coordinator: CoordinatorId) {
  const works = yield* Work.Service;

  const owned = (yield* works.list({ coordinator })).find(
    (item) => item.state !== "done",
  );

  if (owned !== undefined) return owned.id;

  const created = yield* works.create({
    kind: "task",
    title: "A task",
    stages: ["build"],
    coordinator,
  });

  return created.id;
});

const act = Effect.fnUntraced(function* (action: Act) {
  const coordinators = yield* Service;

  if (action.op === "route") {
    const subject = subjects[action.subject % subjects.length] ?? {};
    const first = yield* coordinators.route(subject);
    const second = yield* coordinators.route(subject);

    return {
      outcome: "ok",
      first: `${first.coordinator} ${first.by}`,
      second: `${second.coordinator} ${second.by}`,
    };
  }

  if (action.op === "send") {
    const from = CoordinatorId.make(action.from);
    const to = CoordinatorId.make(action.to);
    const attached = action.work ? yield* workOf(from) : undefined;

    return nothing(
      yield* outcome(
        attached === undefined
          ? coordinators.send({
              kind: action.kind,
              from,
              to,
              body: action.kind,
            })
          : coordinators.send({
              kind: action.kind,
              from,
              to,
              work: attached,
              body: action.kind,
            }),
      ),
    );
  }

  const open = yield* openOf(action.op === "reply" ? "ask" : "handover");
  const target = open[action.n % Math.max(open.length, 1)];

  if (target === undefined) return nothing("none");

  const message = MessageId.make(target.id);

  if (action.op === "accept") {
    return nothing(yield* outcome(coordinators.accept({ message })));
  }

  if (action.op === "decline") {
    return nothing(
      yield* outcome(
        coordinators.decline({
          message,
          by: CoordinatorId.make(target.to_id),
          reason: "Not mine",
        }),
      ),
    );
  }

  return nothing(
    yield* outcome(
      coordinators.reply({
        message,
        from: CoordinatorId.make(target.to_id),
        body: "reply",
      }),
    ),
  );
});

const observe = (app: App) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const coordinators = yield* Service;
    const { held } = yield* Recorder;

    const rows =
      yield* sql<Row>`SELECT id, chain, kind, from_id, to_id, work, state
      FROM coordinator_messages`;

    const seen = new Map<string, ReadonlyArray<ApiMessage>>();

    for (const coordinator of participants) {
      seen.set(
        coordinator,
        yield* coordinators.messages({
          coordinator: CoordinatorId.make(coordinator),
        }),
      );
    }

    const apiState = (coordinator: string, id: string) =>
      seen.get(coordinator)?.find((message) => message.id === id)?.state;

    const validStates = new Map<string, ReadonlyArray<string>>([
      ["handover", ["open", "accepted", "declined", "bounced"]],
      ["ask", ["open", "answered"]],
      ["reply", ["answered"]],
      ["fyi", ["open"]],
    ]);

    const wakes = yield* Ref.get(app.wakes);
    const declinedPerChain = new Map<string, number>();

    for (const row of rows) {
      if (row.state === "declined" && row.to_id !== "general") {
        declinedPerChain.set(
          row.chain,
          (declinedPerChain.get(row.chain) ?? 0) + 1,
        );
      }
    }

    const decisions = yield* Ref.get(held);

    return {
      openHandovers: rows.filter(
        (row) => row.kind === "handover" && row.state === "open",
      ).length,
      openAsks: rows.filter((row) => row.kind === "ask" && row.state === "open")
        .length,
      messages: rows
        .map(
          (row) =>
            `${row.kind}|${row.from_id}>${row.to_id}|${row.state}|${row.work === null ? "-" : "w"}`,
        )
        .toSorted(),
      fyiWakes: wakes.filter((wake) => wake.message === "fyi").length,
      held: decisions.length,
      declinedByGeneral: rows.filter(
        (row) =>
          row.kind === "handover" &&
          row.state === "declined" &&
          row.to_id === "general",
      ).length,
      mostDeclinedInAChain: Math.max(0, ...declinedPerChain.values()),
      disagreements: rows.filter(
        (row) =>
          apiState(row.to_id, row.id) !== row.state ||
          apiState(row.from_id, row.id) !== row.state,
      ).length,
      badStates: rows
        .filter((row) => !(validStates.get(row.kind) ?? []).includes(row.state))
        .map((row) => `${row.kind}:${row.state}`),
    } satisfies Snap;
  }).pipe(Effect.orDie);

const coordinatorsHost = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const runtime = makeRuntime();

    const { wakes } = await runtime.runPromise(
      recordSessions.pipe(Random.withSeed(`${ctx.seed}:open`)),
    );

    return { runtime, wakes, seed: ctx.seed.toString(), calls: { n: 0 } };
  },
  act: (app, action) => on(app, act(action).pipe(Effect.orDie)),
  observe: (app) => on(app, observe(app)),
  close: (app) => app.runtime.dispose(),
});

export default test<Act, undefined, { coordinators: typeof coordinatorsHost }>({
  id: "coordinators",
  description:
    "Sends, accepts, declines, replies and routes over the real service, overlapping.",
  maxSteps: 30,
  concurrency: 2,
  hosts: { coordinators: coordinatorsHost },
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.coordinators;

    return [
      ...sendChoices,
      ...Array.from({ length: Math.min(snap.openHandovers, 2) }, (_, n) =>
        choice<Act>({ op: "accept", n }, 2),
      ),
      ...Array.from({ length: Math.min(snap.openHandovers, 2) }, (_, n) =>
        choice<Act>({ op: "decline", n }, 4),
      ),
      ...Array.from({ length: Math.min(snap.openAsks, 2) }, (_, n) =>
        choice<Act>({ op: "reply", n }),
      ),
      ...subjects.map((_, subject) => choice<Act>({ op: "route", subject })),
    ];
  },
  act(w, action) {
    w.hosts.coordinators.send(action);
  },
  reply(_w, sent, raw) {
    const reply = decodeReply(raw);

    assert(
      allowedOutcomes.has(reply.outcome),
      "no-unexpected-error",
      `${sent.action.op} failed with ${reply.outcome}`,
    );
    assert(
      reply.first === reply.second,
      "route-is-stable",
      `routing the same subject gave ${reply.first} then ${reply.second}`,
    );
  },
  check(w) {
    const snap = w.snapshots.coordinators;

    assert(
      snap.mostDeclinedInAChain <= 1,
      "chain-declined-once-before-general",
      `a chain was declined ${snap.mostDeclinedInAChain} times before General`,
    );
    assert(
      snap.held === snap.declinedByGeneral,
      "general-decline-holds-one-decision",
      `${snap.declinedByGeneral} declines by General held ${snap.held} decisions`,
    );
    assert(
      snap.fyiWakes === 0,
      "fyi-never-wakes",
      `${snap.fyiWakes} FYIs woke`,
    );
    assert(
      snap.disagreements === 0,
      "message-in-one-state",
      `${snap.disagreements} messages differ between reads`,
    );
    assert(
      snap.badStates.length === 0,
      "state-fits-kind",
      snap.badStates.join(", "),
    );
  },
});
