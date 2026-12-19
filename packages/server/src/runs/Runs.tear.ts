/**
 * A Tear model of Runs over its real `layerSql` and tables in memory, with
 * the real Log, Work, Held, Coordinators, Infra and Automations (over a
 * temporary wiki folder), stand-ins for the Machines channel that record
 * what they're told, and a test clock set before any service builds.
 * Seeded, overlapping calls: `queue` from every
 * firing kind, `setEnabled`, `park` and `unpark`, `claim` from two machines,
 * `heartbeat`, `progress`, `finish` (sometimes twice with one key), `cancel`,
 * `emit`, pushes echoed back, clock advances and a simulated restart (Runs'
 * layer rebuilt over the same store). Each call runs under a `Random` seeded by
 * the trial and the call's turn, and Runs itself is built under one seeded by
 * the trial and its epoch, so a replay makes the same ids.
 *
 * It checks that an automation that stayed off for the whole of a call never
 * gets a run, on `queue` or `emit`; that a repository that stayed parked
 * isn't queued; that no scheduled firing is queued twice, restarts included;
 * that no run is leased to two machines, and a run placed on one never to
 * another; that a repeated `finish` key finishes a run once; that a lapsed
 * lease is requeued once and the run fails the second time; that an own push
 * never queues; that `emit` never queues an automation whose `Upkeep` trigger
 * names repositories without the event's; and that a `by-repo` run belongs
 * to the coordinator `route` gives for its repository, General with none.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction, anti-slop-effect/no-manual-tag-comparison -- the model spells firings and calls as plain data and reads replies by tag */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { AutomationId, MachineId, RepoSlug, RunId, Sha } from "@upkeep/api/ids";
import type { Finished } from "@upkeep/api/runs/Schema";
import { Service } from "@upkeep/api/runs/Service";
import * as Automations from "@upkeep/api/automations/Service";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import {
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Match,
  Random,
  Result,
  Schema,
  Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { definitionOf, firedOf, github, shaOf } from "./fixtures.ts";
import { baseLayer, Fixture } from "./testing.ts";
import { layerSql } from "./Sql.ts";

const cron = "*/10 * * * *";
const upkeep = "timmo001/upkeep";
const other = "timmo001/other";

const autos = [
  "plain",
  "placed",
  "ci",
  "byrepo",
  "watch-all",
  "watch-repo",
  "healer",
  "late",
] as const;

type Auto = (typeof autos)[number];

const kinds = [
  "push",
  "workflow",
  "release",
  "byhand",
  "tryit",
  "schedule",
  "upkeep",
] as const;

type Kind = (typeof kinds)[number];

type Repo = "up" | "other" | "none";

const machines = ["alpha", "beta"] as const;

type Machine = (typeof machines)[number];

type Outcome = Finished["result"];

type Act =
  | { op: "queue"; auto: Auto; kind: Kind; repo: Repo; digit: number }
  | { op: "echo"; n: number }
  | { op: "enable"; auto: Auto; enabled: boolean }
  | { op: "park"; repo: "up" | "other"; auto: "" | "plain" }
  | { op: "unpark"; repo: "up" | "other"; auto: "" | "plain" }
  | { op: "claim"; machine: Machine }
  | { op: "heartbeat"; n: number; machine: Machine }
  | { op: "progress"; n: number; machine: Machine }
  | {
      op: "finish";
      n: number;
      machine: Machine;
      result: Outcome;
      push: boolean;
      repeat: boolean;
      digit: number;
    }
  | { op: "cancel"; n: number }
  | { op: "advance"; minutes: number }
  | { op: "emit"; repo: Repo }
  | { op: "restart" };

const Reply = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("queue"),
    auto: Schema.String,
    decision: Schema.String,
    reason: Schema.String,
    stableOff: Schema.Boolean,
    stableParked: Schema.Boolean,
    created: Schema.Boolean,
    coordinator: Schema.String,
    expected: Schema.String,
  }),
  Schema.Struct({
    op: Schema.Literal("echo"),
    confirmed: Schema.Boolean,
    decision: Schema.String,
  }),
  Schema.Struct({
    op: Schema.Literal("emit"),
    repo: Schema.String,
    runs: Schema.Array(
      Schema.Struct({ auto: Schema.String, stableOff: Schema.Boolean }),
    ),
  }),
  Schema.Struct({
    op: Schema.Literal("claim"),
    machine: Schema.String,
    claimed: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        attempt: Schema.Number,
        placed: Schema.String,
        holder: Schema.String,
      }),
    ),
  }),
  Schema.Struct({
    op: Schema.Literal("finish"),
    first: Schema.String,
    second: Schema.String,
  }),
  Schema.Struct({
    op: Schema.Literal("call"),
    name: Schema.String,
    outcome: Schema.String,
  }),
]);

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);

interface ItemView {
  readonly n: number;
  readonly automation: string;
  readonly state: string;
  readonly attempt: number;
  readonly placed: string;
  readonly holder: string;
  readonly leaseUntil: number;
}

interface EventView {
  readonly id: string;
  readonly tag: "Changed" | "Ended";
  readonly state: string;
  readonly schedule: string;
}

interface Snap {
  readonly items: ReadonlyArray<ItemView>;
  readonly pushed: ReadonlyArray<number>;
  readonly events: ReadonlyArray<EventView>;
  readonly now: number;
}

interface State {
  leases: Record<string, string>;
}

/** Whether something was off or parked, kept by the host so a call can tell it stayed that way. */
interface Flag {
  value: boolean;
  version: number;
  pending: number;
}

type BaseOut = Layer.Success<ReturnType<typeof baseLayer>>;

const epochLayer = (base: Context.Context<BaseOut>) =>
  layerSql.pipe(Layer.provideMerge(Layer.succeedContext(base)));

type Out = Layer.Success<ReturnType<typeof epochLayer>>;

interface Epoch {
  readonly scope: Scope.Closeable;
  readonly context: Context.Context<Out>;
  readonly watcher: Fiber.Fiber<void>;
}

interface App {
  readonly seed: string;
  readonly calls: { n: number; epochs: number };
  readonly baseScope: Scope.Closeable;
  readonly base: Context.Context<BaseOut>;
  epoch: Epoch;
  paused: Promise<void> | undefined;
  inflight: number;
  readonly ids: Array<string>;
  readonly numbers: Map<string, number>;
  readonly pushed: Set<string>;
  readonly flags: Map<string, Flag>;
  readonly events: Array<EventView>;
}

const definitions = [
  definitionOf({
    id: "plain",
    triggers: [{ _tag: "Schedule", cron }],
  }),
  definitionOf({ id: "placed", machine: "beta" }),
  definitionOf({
    id: "ci",
    coalesce: "head-sha",
    steps: [{ _tag: "ci" }],
    triggers: [{ _tag: "GitHub", event: "workflow_run" }],
  }),
  definitionOf({ id: "byrepo", coordinator: "by-repo" }),
  definitionOf({
    id: "watch-all",
    triggers: [{ _tag: "Upkeep", event: "release.found" }],
  }),
  definitionOf({
    id: "watch-repo",
    triggers: [{ _tag: "Upkeep", event: "release.found", repos: [upkeep] }],
  }),
  definitionOf({
    id: "healer",
    triggers: [{ _tag: "Upkeep", event: "automation.failed" }],
  }),
  definitionOf({ id: "late", when: "overnight" }),
];

const repoOf = (repo: Repo) =>
  Match.value(repo).pipe(
    Match.when("up", () => upkeep),
    Match.when("other", () => other),
    Match.orElse(() => undefined),
  );

const tick = (n: number) =>
  Effect.runPromise(
    Effect.forEach(Array.from({ length: n }), () => Effect.yieldNow),
  );

const flag = (app: App, key: string, initial: boolean) => {
  const known = app.flags.get(key);

  if (known !== undefined) return known;

  const made: Flag = { value: initial, version: 0, pending: 0 };

  app.flags.set(key, made);

  return made;
};

const begin = (one: Flag) => {
  one.pending += 1;
  one.version += 1;
};

const end = (one: Flag, value: boolean) => {
  one.value = value;
  one.pending -= 1;
  one.version += 1;
};

/** The version to compare afterwards when the flag holds `want` now and nothing is changing it. */
const steady = (one: Flag, want: boolean) =>
  one.pending === 0 && one.value === want ? one.version : undefined;

const number = (app: App, id: string) => {
  const known = app.numbers.get(id);

  if (known !== undefined) return known;

  app.numbers.set(id, app.ids.length);
  app.ids.push(id);

  return app.ids.length - 1;
};

const enter = async (app: App) => {
  while (app.paused !== undefined) await app.paused;

  app.inflight += 1;
};

/** Runs one call against the current Runs under a `Random` seeded by the trial and the call's turn. */
const on = async <A, E>(app: App, effect: Effect.Effect<A, E, Out>) => {
  const epoch = app.epoch;

  return Effect.runPromiseExit(
    effect.pipe(
      Random.withSeed(`${app.seed}:${app.calls.n++}`),
      Effect.provide(epoch.context),
    ),
  );
};

const open = async (app: Omit<App, "epoch">) => {
  const scope = await Effect.runPromise(Scope.make());

  const context = await Effect.runPromise(
    Layer.buildWithScope(epochLayer(app.base), scope).pipe(
      Random.withSeed(`${app.seed}:epoch:${app.calls.epochs++}`),
    ),
  );

  const watcher = Effect.runFork(
    Effect.flatMap(Service, (runs) =>
      runs.changes().pipe(
        Stream.runForEach((change) =>
          Effect.sync(() => {
            if (change._tag === "Ended") {
              app.events.push({
                id: change.run,
                tag: "Ended",
                state: change.result,
                schedule: "",
              });

              return;
            }

            const fired = change.run.fired;

            app.events.push({
              id: change.run.id,
              tag: "Changed",
              state: change.run.state,
              schedule:
                fired._tag === "Schedule" && fired.cron === cron
                  ? `${change.run.automation}|${DateTime.formatIso(fired.due)}`
                  : "",
            });
          }),
        ),
      ),
    ).pipe(Effect.provide(context)),
  );

  await tick(10);

  return { scope, context, watcher } satisfies Epoch;
};

const close = async (epoch: Epoch) => {
  await Effect.runPromise(Fiber.interrupt(epoch.watcher));
  await Effect.runPromise(Scope.close(epoch.scope, Exit.void));
};

const outcome = <E extends { readonly _tag: string }>(
  result: Result.Result<unknown, E>,
) => (Result.isSuccess(result) ? "ok" : result.failure._tag);

const firing = (kind: Kind, repo: Repo, n: number, digit: number) => {
  const slug = repoOf(repo);
  const named = slug === undefined ? {} : { repo: slug };

  switch (kind) {
    case "push":
      return github({
        delivery: `d${n}`,
        event: "push",
        repo: slug ?? upkeep,
        sha: shaOf(digit),
      });

    case "workflow":
      return github({
        delivery: `d${n}`,
        event: "workflow_run",
        repo: slug ?? upkeep,
        sha: shaOf(digit),
        workflow: "ci",
      });

    case "release":
      return github({
        delivery: `d${n}`,
        event: "release",
        repo: slug ?? upkeep,
      });

    case "byhand":
      return firedOf({ _tag: "ByHand", by: "cli", ...named });

    case "tryit":
      return firedOf({ _tag: "TryIt", ...named });

    case "schedule":
      return firedOf({
        _tag: "Schedule",
        cron: "manual",
        due: "2026-12-14T12:00:00.000Z",
      });

    case "upkeep":
      return firedOf({ _tag: "Upkeep", event: "release.found", ...named });
  }
};

const settle = (app: App) => tick(10).then(() => app.events.length);

const runsHost = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const seed = ctx.seed.toString();
    const baseScope = await Effect.runPromise(Scope.make());

    const base = await Effect.runPromise(
      Layer.buildWithScope(baseLayer(), baseScope).pipe(
        Random.withSeed(`${seed}:base`),
      ),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const fixture = yield* Fixture;

        yield* Effect.forEach(definitions, (definition) =>
          fixture.put(definition),
        );
        yield* fixture.connect("alpha");
        yield* fixture.connect("beta");
      }).pipe(Effect.provide(base)),
    );

    const app: Omit<App, "epoch"> = {
      seed,
      calls: { n: 0, epochs: 0 },
      baseScope,
      base,
      paused: undefined,
      inflight: 0,
      ids: [],
      numbers: new Map(),
      pushed: new Set(),
      flags: new Map(),
      events: [],
    };

    return { ...app, epoch: await open(app) };
  },
  act: async (app, a): Promise<Reply> => {
    if (a.op === "restart") {
      while (app.paused !== undefined) await app.paused;

      let release = () => {};

      app.paused = new Promise<void>((resolve) => {
        release = resolve;
      });

      while (app.inflight > 0) await tick(1);

      await close(app.epoch);

      app.epoch = await open(app);
      app.paused = undefined;
      release();

      return { op: "call", name: "restart", outcome: "ok" };
    }

    await enter(app);

    try {
      return await call(app, a);
    } finally {
      app.inflight -= 1;
    }
  },
  observe: async (app): Promise<Snap> => {
    await settle(app);

    const exit = await on(
      app,
      Effect.gen(function* () {
        const runs = yield* Service;

        return {
          list: yield* runs.list({}),
          now: yield* Clock.currentTimeMillis,
        };
      }),
    );

    if (!Exit.isSuccess(exit)) throw new Error("list failed");

    return {
      items: exit.value.list
        .map((item) => ({
          n: number(app, item.id),
          automation: item.automation,
          state: item.state,
          attempt: item.lease?.attempt ?? 0,
          placed: item.definition.machine ?? "",
          holder: item.lease?.machine ?? "",
          leaseUntil:
            item.lease === undefined
              ? 0
              : DateTime.toEpochMillis(item.lease.until),
        }))
        .toSorted((a, b) => a.n - b.n),
      pushed: [...app.pushed].map((id) => number(app, id)),
      events: app.events.map((event) => ({ ...event })),
      now: exit.value.now,
    };
  },
  close: async (app) => {
    await close(app.epoch);
    await Effect.runPromise(Scope.close(app.baseScope, Exit.void));
  },
});

const call = async (
  app: App,
  a: Exclude<Act, { op: "restart" }>,
): Promise<Reply> => {
  const id = (n: number) => RunId.make(app.ids[n] ?? "run_unknown");

  switch (a.op) {
    case "queue": {
      const off = flag(app, `enabled:${a.auto}`, true);
      const slug = a.kind === "schedule" ? undefined : repoOf(a.repo);

      const parked =
        slug === undefined ? undefined : flag(app, `parked:${slug}`, false);

      const offAt = steady(off, false);
      const parkedAt = parked === undefined ? undefined : steady(parked, true);

      const fired = firing(a.kind, a.repo, app.calls.n, a.digit);

      const exit = await on(
        app,
        Effect.gen(function* () {
          const runs = yield* Service;
          const coordinators = yield* Coordinators.Service;

          const queued = yield* runs.queue({
            automation: AutomationId.make(a.auto),
            fired,
          });

          const created =
            queued.run !== undefined &&
            (queued.decision._tag === "Queued" ||
              queued.decision._tag === "Deferred");

          const expected =
            a.auto === "byrepo" && created
              ? slug === undefined || a.kind === "schedule"
                ? "general"
                : (yield* coordinators.route({ repo: RepoSlug.make(slug) }))
                    .coordinator
              : "";

          return { queued, expected, created };
        }),
      );

      if (!Exit.isSuccess(exit)) throw new Error("queue failed");

      const { queued, expected, created } = exit.value;

      return {
        op: "queue",
        auto: a.auto,
        decision: queued.decision._tag,
        reason:
          queued.decision._tag === "Refused" ? queued.decision.reason : "",
        stableOff: offAt !== undefined && off.version === offAt,
        stableParked:
          parked !== undefined &&
          parkedAt !== undefined &&
          parked.version === parkedAt,
        created,
        coordinator: queued.run?.coordinator ?? "",
        expected,
      };
    }

    case "echo": {
      const run = id(a.n);
      const confirmed = app.pushed.has(run);

      const exit = await on(
        app,
        Effect.flatMap(Service, (runs) =>
          runs.queue({
            automation: AutomationId.make("plain"),
            fired: github({
              delivery: `d${app.calls.n}`,
              event: "push",
              sha: shaOf(a.n),
              madeBy: run,
            }),
          }),
        ),
      );

      if (!Exit.isSuccess(exit)) throw new Error("echo failed");

      return { op: "echo", confirmed, decision: exit.value.decision._tag };
    }

    case "enable": {
      const one = flag(app, `enabled:${a.auto}`, true);

      begin(one);

      const exit = await on(
        app,
        Effect.flatMap(Automations.Service, (automations) =>
          automations.setEnabled({
            automation: AutomationId.make(a.auto),
            enabled: a.enabled,
          }),
        ),
      );

      end(one, a.enabled);

      if (!Exit.isSuccess(exit)) throw new Error("enable failed");

      return { op: "call", name: "enable", outcome: "ok" };
    }

    case "park":
    case "unpark": {
      const whole = a.auto === "";
      const slug = repoOf(a.repo) ?? upkeep;
      const one = flag(app, `parked:${slug}`, false);

      if (whole) begin(one);

      const exit = await on(
        app,
        Effect.flatMap(Service, (runs) =>
          a.op === "park"
            ? runs.park({
                repo: RepoSlug.make(slug),
                reason: "model",
                ...(!whole && { automation: AutomationId.make(a.auto) }),
              })
            : runs.unpark({
                repo: RepoSlug.make(slug),
                ...(!whole && { automation: AutomationId.make(a.auto) }),
              }),
        ),
      );

      if (whole) end(one, a.op === "park");

      if (!Exit.isSuccess(exit)) throw new Error(`${a.op} failed`);

      return { op: "call", name: a.op, outcome: "ok" };
    }

    case "claim": {
      const exit = await on(
        app,
        Effect.flatMap(Service, (runs) =>
          runs.claim({ machine: MachineId.make(a.machine), lanes: 2 }),
        ),
      );

      if (!Exit.isSuccess(exit)) throw new Error("claim failed");

      return {
        op: "claim",
        machine: a.machine,
        claimed: exit.value.map((claimed) => ({
          id: claimed.id,
          attempt: claimed.lease?.attempt ?? 0,
          placed: claimed.definition.machine ?? "",
          holder: claimed.lease?.machine ?? "",
        })),
      };
    }

    case "heartbeat":
    case "progress": {
      const run = id(a.n);
      const machine = MachineId.make(a.machine);

      const exit = await on(
        app,
        Effect.flatMap(Service, (runs) =>
          Effect.result(
            a.op === "heartbeat"
              ? runs.heartbeat({ run, machine })
              : runs.progress({
                  key: `p${app.calls.n}`,
                  run,
                  machine,
                  step: 0,
                }),
          ),
        ),
      );

      if (!Exit.isSuccess(exit)) throw new Error(`${a.op} failed`);

      return { op: "call", name: a.op, outcome: outcome(exit.value) };
    }

    case "finish": {
      const run = id(a.n);
      const key = `f${app.calls.n}`;

      const outputs: Finished["outputs"] = a.push
        ? [
            {
              _tag: "Push",
              repo: RepoSlug.make(upkeep),
              branch: "main",
              sha: Sha.make(shaOf(a.digit)),
            },
          ]
        : [];

      const finish = () =>
        on(
          app,
          Effect.flatMap(Service, (runs) =>
            Effect.result(
              runs.finish({
                key,
                run,
                machine: MachineId.make(a.machine),
                result: a.result,
                summary: "",
                steps: [],
                outputs,
                agent: false,
              }),
            ),
          ),
        );

      const first = await finish();

      if (!Exit.isSuccess(first)) throw new Error("finish failed");

      if (Result.isSuccess(first.value) && a.push) app.pushed.add(run);

      if (!a.repeat)
        return {
          op: "finish",
          first: outcome(first.value),
          second: "",
        };

      const second = await finish();

      if (!Exit.isSuccess(second)) throw new Error("finish failed");

      return {
        op: "finish",
        first: outcome(first.value),
        second: outcome(second.value),
      };
    }

    case "cancel": {
      const run = id(a.n);

      const exit = await on(
        app,
        Effect.flatMap(Service, (runs) => Effect.result(runs.cancel({ run }))),
      );

      if (!Exit.isSuccess(exit)) throw new Error("cancel failed");

      return { op: "call", name: "cancel", outcome: outcome(exit.value) };
    }

    case "advance": {
      const exit = await on(app, TestClock.adjust(Duration.minutes(a.minutes)));

      if (!Exit.isSuccess(exit)) throw new Error("advance failed");

      await tick(5);

      return { op: "call", name: "advance", outcome: "ok" };
    }

    case "emit": {
      const slug = repoOf(a.repo);

      const before = autos.map((auto) => {
        const one = flag(app, `enabled:${auto}`, true);

        return { auto, one, at: steady(one, false) };
      });

      const exit = await on(
        app,
        Effect.flatMap(Service, (runs) =>
          runs.emit({
            event: "release.found",
            ...(slug !== undefined && { repo: RepoSlug.make(slug) }),
          }),
        ),
      );

      if (!Exit.isSuccess(exit)) throw new Error("emit failed");

      return {
        op: "emit",
        repo: a.repo,
        runs: exit.value.flatMap((queued) => {
          if (queued.run === undefined) return [];

          const own = before.find(
            (entry) => entry.auto === queued.run?.automation,
          );

          return [
            {
              auto: queued.run.automation,
              stableOff:
                own !== undefined &&
                own.at !== undefined &&
                own.one.version === own.at,
            },
          ];
        }),
      };
    }
  }
};

export default test<Act, State, { runs: typeof runsHost }>({
  id: "runs-queue",
  maxSteps: 24,
  concurrency: 3,
  hosts: { runs: runsHost },
  state: () => ({ leases: {} }),
  choices(w): Array<Choice<Act>> {
    const items = w.snapshots.runs?.items ?? [];
    const pushed = w.snapshots.runs?.pushed ?? [];

    const queues = autos.flatMap((auto) =>
      kinds.flatMap((kind): Array<Choice<Act>> => {
        const digits = kind === "push" || kind === "workflow" ? [1, 2] : [1];

        return digits.map((digit) =>
          choice<Act>({ op: "queue", auto, kind, repo: "up", digit }),
        );
      }),
    );

    const fixed: Array<Choice<Act>> = [
      choice<Act>(
        {
          op: "queue",
          auto: "byrepo",
          kind: "byhand",
          repo: "other",
          digit: 1,
        },
        2,
      ),
      choice<Act>(
        { op: "queue", auto: "byrepo", kind: "byhand", repo: "none", digit: 1 },
        2,
      ),
      choice<Act>(
        {
          op: "queue",
          auto: "byrepo",
          kind: "release",
          repo: "other",
          digit: 1,
        },
        2,
      ),
      choice<Act>({
        op: "queue",
        auto: "plain",
        kind: "byhand",
        repo: "none",
        digit: 1,
      }),
      ...autos.flatMap((auto) => [
        choice<Act>({ op: "enable", auto, enabled: false }, 2),
        choice<Act>({ op: "enable", auto, enabled: true }, 2),
      ]),
      ...(["up", "other"] as const).flatMap((repo) => [
        choice<Act>({ op: "park", repo, auto: "" }),
        choice<Act>({ op: "unpark", repo, auto: "" }),
        choice<Act>({ op: "park", repo, auto: "plain" }),
        choice<Act>({ op: "unpark", repo, auto: "plain" }),
      ]),
      ...machines.map((machine) => choice<Act>({ op: "claim", machine }, 4)),
      choice<Act>({ op: "advance", minutes: 1 }, 2),
      choice<Act>({ op: "advance", minutes: 5 }, 2),
      choice<Act>({ op: "advance", minutes: 11 }, 3),
      choice<Act>({ op: "advance", minutes: 61 }),
      choice<Act>({ op: "advance", minutes: 600 }),
      choice<Act>({ op: "emit", repo: "up" }, 2),
      choice<Act>({ op: "emit", repo: "other" }, 2),
      choice<Act>({ op: "emit", repo: "none" }),
      choice<Act>({ op: "restart" }),
    ];

    const targeted = items.slice(-6).flatMap((item): Array<Choice<Act>> => [
      ...machines.flatMap((machine) => [
        choice<Act>({ op: "heartbeat", n: item.n, machine }),
        choice<Act>({ op: "progress", n: item.n, machine }),
        choice<Act>(
          {
            op: "finish",
            n: item.n,
            machine,
            result: "done",
            push: false,
            repeat: true,
            digit: 1,
          },
          2,
        ),
        choice<Act>({
          op: "finish",
          n: item.n,
          machine,
          result: "done",
          push: true,
          repeat: false,
          digit: item.n,
        }),
        choice<Act>({
          op: "finish",
          n: item.n,
          machine,
          result: "failed",
          push: false,
          repeat: false,
          digit: 1,
        }),
      ]),
      choice<Act>({ op: "cancel", n: item.n }),
    ]);

    const echoes = pushed
      .slice(-4)
      .map((n) => choice<Act>({ op: "echo", n }, 3));

    return [...queues, ...fixed, ...targeted, ...echoes];
  },
  act(w, a) {
    w.hosts.runs.send(a);
  },
  reply(w, sent, rawReply) {
    const raw = decodeReply(rawReply);

    switch (raw.op) {
      case "queue": {
        assert(
          !raw.stableOff || raw.decision === "Refused",
          "an-off-automation-never-gets-a-run",
          `${raw.auto} was off for the whole call and got ${raw.decision}`,
        );

        assert(
          !raw.stableParked || raw.decision === "Refused",
          "a-parked-repository-is-not-queued",
          `${raw.auto} on a parked repository got ${raw.decision}`,
        );

        if (raw.created && raw.auto === "byrepo")
          expect(raw.coordinator, "by-repo-runs-follow-route").toEqual(
            raw.expected,
          );

        return;
      }

      case "echo": {
        assert(
          !raw.confirmed || raw.decision === "Refused",
          "an-own-push-never-queues",
          `an echo of a push Upkeep made got ${raw.decision}`,
        );

        return;
      }

      case "emit": {
        for (const queued of raw.runs) {
          assert(
            !queued.stableOff,
            "an-off-automation-never-gets-a-run",
            `emit queued ${queued.auto}, which was off for the whole call`,
          );

          assert(
            queued.auto !== "watch-repo" || raw.repo === "up",
            "emit-respects-a-triggers-repos",
            `emit for ${raw.repo} queued watch-repo`,
          );
        }

        return;
      }

      case "claim": {
        for (const claimed of raw.claimed) {
          assert(
            claimed.holder === raw.machine,
            "a-claim-is-leased-to-the-claimer",
            `${claimed.id} is held by ${claimed.holder}, claimed by ${raw.machine}`,
          );

          assert(
            claimed.placed === "" || claimed.placed === raw.machine,
            "a-placed-run-stays-on-its-machine",
            `${claimed.id} is placed on ${claimed.placed}, leased to ${raw.machine}`,
          );

          assert(
            claimed.attempt <= 2,
            "a-lease-is-requeued-once",
            `${claimed.id} is on attempt ${claimed.attempt}`,
          );

          const key = `${claimed.id}:${claimed.attempt}`;
          const known = w.state.leases[key];

          assert(
            known === undefined || known === raw.machine,
            "no-run-is-leased-to-two-machines",
            `${key} went to ${known} and ${raw.machine}`,
          );

          w.state.leases[key] = raw.machine;
        }

        return;
      }

      case "finish": {
        const action = sent.action;

        assert(
          action.op !== "finish" ||
            !action.repeat ||
            raw.first !== "ok" ||
            raw.second === "ok",
          "a-repeated-finish-key-changes-nothing",
          `finish answered ${raw.first} then ${raw.second}`,
        );

        assert(
          raw.first === "ok" ||
            raw.first === "LeaseLost" ||
            raw.first === "RunNotFound",
          "finish-fails-only-as-told",
          raw.first,
        );

        return;
      }

      case "call": {
        const allowed =
          raw.name === "heartbeat" || raw.name === "progress"
            ? ["ok", "LeaseLost", "RunNotFound"]
            : raw.name === "cancel"
              ? ["ok", "RunNotFound"]
              : ["ok"];

        assert(
          allowed.includes(raw.outcome),
          "calls-fail-only-as-told",
          `${raw.name} answered ${raw.outcome}`,
        );
      }
    }
  },
  check(w) {
    const { items, events, now } = w.snapshots.runs;

    for (const item of items) {
      assert(
        item.attempt <= 2,
        "a-lease-is-requeued-once",
        `run ${item.n} is on attempt ${item.attempt}`,
      );

      if (item.state === "leased" || item.state === "running") {
        assert(
          item.placed === "" || item.holder === item.placed,
          "a-placed-run-stays-on-its-machine",
          `run ${item.n} is placed on ${item.placed}, held by ${item.holder}`,
        );

        assert(
          item.leaseUntil + 31_000 >= now,
          "a-lapsed-lease-is-swept",
          `run ${item.n} lapsed ${now - item.leaseUntil}ms ago on attempt ${item.attempt}`,
        );
      }
    }

    const ended = new Map<string, number>();
    const scheduled = new Map<string, Set<string>>();

    for (const event of events) {
      if (event.tag === "Ended")
        ended.set(event.id, (ended.get(event.id) ?? 0) + 1);

      if (event.schedule !== "") {
        const ids = scheduled.get(event.schedule) ?? new Set<string>();

        ids.add(event.id);
        scheduled.set(event.schedule, ids);
      }
    }

    for (const [id, times] of ended)
      assert(times === 1, "a-run-ends-once", `${id} ended ${times} times`);

    for (const [key, ids] of scheduled)
      assert(
        ids.size === 1,
        "no-scheduled-firing-is-queued-twice",
        `${key} made ${[...ids].join(", ")}`,
      );
  },
});
