/**
 * Proof 12 of the trial, run volume, over the real server (`fixtures/kit.ts`
 * says how it runs) with every built-in definition in `spec/automations.md`
 * on and no worker, so the suite stands in for one: after each five minutes
 * it takes the queued runs and finishes them with nothing done (a deferred run
 * waits for its time), which is what keeps `coalesce: "repo"` from folding the
 * whole day into one run. A replayed day of GitHub events, in the shape of the
 * events Worker's slimmed output (`fixtures/day.jsonl`, a weekday of events
 * for repositories under `acme`, anonymised), and the schedules the day's
 * clock passes, make under 600 runs, counted as made and as drained. The
 * server's clock moves half an hour at a time, so each schedule's firing is
 * seen as it would be live, and the events go in through the real
 * `github.ingest` at the time they happened.
 *
 * Each trial runs every scenario once, in an order the seed picks, each on
 * a server of its own:
 *
 * - `workday`: a Monday, its night, its work hours and its evening.
 * - `storm`: the same Monday with 16 releases of each of two repositories in
 *   an hour, each with the `release.found` the `releases` automation would
 *   emit, which bring one `bump` per repository, not per release.
 * - `weekend`: a Saturday, a sixth of a weekday's events and every schedule,
 *   where nothing waits for work time on the day but is deferred to it.
 *
 * Across the trial: a day makes under 600 runs and the count per
 * automation is printed so a regression names its cause; Upkeep's own pushes
 * queue nothing; `ci` queues only for a red workflow, or a green one after
 * a red on the same repository; no run is queued for a schedule `releases`
 * doesn't have.
 */
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { Service as GitHub } from "@upkeep/api/github/Service";
import { Event } from "@upkeep/api/github/Schema";
import { AutomationId, DeliveryId, RepoSlug } from "@upkeep/api/ids";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { protocol } from "@upkeep/api/protocol";
import { Fired, type Run, UpkeepEvent } from "@upkeep/api/runs/Schema";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { DateTime, Effect, Predicate, Schema } from "effect";
import {
  type App,
  closeApp,
  day as oneDay,
  machineId,
  minute,
  on,
  openApp,
} from "./fixtures/kit.ts";
import { Connections, type WorkerClient } from "./harness.ts";

const scenarios = ["workday", "storm", "weekend"] as const;

type Scenario = (typeof scenarios)[number];

type Act = { readonly op: Scenario };

interface State {
  readonly done: Array<Scenario>;
}

/** Under this many a day is cheap enough: the trial's target. */
const limit = 600;

const tracked = [
  "acme/app",
  "acme/lib",
  "acme/docs",
  "acme/tools",
  "acme/workflows",
  "acme/packages",
  "acme/dotfiles",
  "acme/skills",
];

const decodeEvent = Schema.decodeUnknownSync(Schema.fromJsonString(Event));
const decodeDelivery = Schema.decodeSync(DeliveryId);
const decodeRepo = Schema.decodeSync(RepoSlug);
const deps = Schema.decodeSync(AutomationId)("deps");

/** The day the fixture was made on, its Monday. */
const fixtureDay = Date.UTC(2026, 11, 14);

/* oxlint-disable timmo-effect/prefer-platform-services -- the fixture is read once at load, before any layer exists */
const fixture = (
  await Bun.file(new URL("./fixtures/day.jsonl", import.meta.url)).text()
)
  .split("\n")
  .filter((line) => line !== "")
  .map((line) => decodeEvent(line));

/** A Monday and a Saturday after the fixture's, which the server's clock is moved to. */
const monday = Date.UTC(2026, 11, 21);
const saturday = Date.UTC(2026, 11, 26);

interface Timed {
  /** Milliseconds from the day's start. */
  readonly at: number;
  readonly event: Event;
  /** The Upkeep event the `releases` automation would emit once it found this release. */
  readonly found?: UpkeepEvent;
}

/** The fixture's events on `dayStart`'s day, every `thin`th of them. */
const timed = (
  prefix: string,
  dayStart: number,
  thin: number,
): ReadonlyArray<Timed> =>
  fixture
    .filter((_, index) => index % thin === 0)
    .map((event) => {
      const at = DateTime.toEpochMillis(event.receivedAt) - fixtureDay;

      return {
        at,
        event: {
          ...event,
          delivery: decodeDelivery(`${prefix}-${event.delivery}`),
          receivedAt: DateTime.makeUnsafe(dayStart + at),
        },
      };
    });

/** Sixteen releases of two repositories in an hour, from 10:00. */
const stormEvents = (prefix: string, dayStart: number): ReadonlyArray<Timed> =>
  ["acme/lib", "acme/workflows"].flatMap((repo, repoIndex) =>
    Array.from({ length: 16 }, (_, index): Timed => {
      const at = 10 * 60 * minute + (index * 3 + repoIndex) * minute;
      const version = `3.0.${index}`;

      return {
        at,
        found: UpkeepEvent.make({
          event: "release.found",
          repo: decodeRepo(repo),
          package: repo,
          version,
        }),
        event: Event.make({
          delivery: decodeDelivery(`${prefix}-storm-${repoIndex}-${index}`),
          event: "release",
          action: "released",
          repo: decodeRepo(repo),
          url: `https://github.com/${repo}/releases/tag/v${version}`,
          package: repo,
          version,
          actor: "dev-one",
          bot: false,
          receivedAt: DateTime.makeUnsafe(dayStart + at),
        }),
      };
    }),
  );

const half = 30 * minute;

/**
 * The events, through `github.ingest`. A push that was Upkeep's own names the
 * run that made it, which the gate only knows as a run it has, so each such
 * push gets a real run, queued by hand, to have been made by.
 */
const ingest = (app: App, events: ReadonlyArray<Event>) =>
  on(
    app,
    Effect.gen(function* () {
      const runs = yield* Runs;
      const github = yield* GitHub;

      const own = yield* Effect.forEach(events, (event) =>
        event.madeBy === undefined
          ? Effect.succeed(event)
          : runs
              .queue({
                automation: deps,
                fired: Fired.cases.ByHand.make({ by: "cli", repo: event.repo }),
              })
              .pipe(
                Effect.map((queued) =>
                  queued.run === undefined
                    ? event
                    : Object.assign({}, event, { madeBy: queued.run.id }),
                ),
              ),
      );

      return yield* github.ingest({ events: own });
    }),
  );

/**
 * The machine that takes every queued run and finishes it with nothing done, as
 * a worker would. It's connected on a channel that only answers a nudge, since
 * waiting scheduled runs only leave the queue on a machine that is.
 */
const drainer = machineId("drainer");

/**
 * A worker's channel that answers a nudge and dies on any other call, by name.
 * The names are kept too, as a caller may ignore the failure.
 */
const silent = (asked: Array<string>): WorkerClient =>
  new Proxy(Object.create(null), {
    get: (_, call) => () => {
      if (call === "worker.nudge") return Effect.void;

      asked.push(String(call));

      return Effect.die(
        new Error(`The drainer only answers worker.nudge, not ${String(call)}`),
      );
    },
  });

const register = (app: App, asked: Array<string>) =>
  on(
    app,
    Effect.gen(function* () {
      const connections = yield* Connections;
      const machines = yield* Machines;

      yield* connections.ready(
        {
          number: yield* connections.next,
          machine: drainer,
          client: silent(asked),
          close: Effect.void,
          isOpen: () => true,
        },
        Effect.void,
      );

      return yield* machines.hello({
        machine: drainer,
        protocol,
        version: "x2-volume",
        instance: "drainer-process",
        capabilities: {
          os: "linux",
          arch: "x64",
          runners: ["headless"],
          tools: [],
          steps: [],
        },
      });
    }),
  );

/**
 * Takes every queued run and finishes it with nothing done, so the queue holds
 * what a live one would: runs a worker hasn't reached yet, not every run of
 * the day, which `coalesce: "repo"` would have folded together. A deferred run
 * stays where it is until its time. Returns how many it took.
 */
const drain = (app: App) =>
  on(
    app,
    Effect.gen(function* () {
      const runs = yield* Runs;
      let taken = 0;

      for (;;) {
        const claimed = yield* runs.claim({ machine: drainer, lanes: 100 });

        if (claimed.length === 0) return taken;

        for (const run of claimed)
          yield* runs.finish({
            key: `drain-${run.id}`,
            run: run.id,
            machine: drainer,
            result: "nothing",
            summary: "Drained by the volume trial",
            steps: [],
            outputs: [],
            agent: false,
          });

        taken += claimed.length;
      }
    }),
  );

/** The Upkeep events the `releases` automation would have emitted, which `bump` and `drift` are triggered by. */
const emitFound = (app: App, found: ReadonlyArray<UpkeepEvent>) =>
  on(
    app,
    Effect.flatMap(Runs, (runs) =>
      Effect.forEach(found, (event) => runs.emit(event)),
    ),
  );

/**
 * Moves the clock through the day half an hour at a time, letting the
 * scheduler look at each, and ingests the events as their time comes. After
 * each look and each five minutes of events the queued runs are drained;
 * returns how many that was.
 */
const replay = async (
  app: App,
  dayStart: number,
  events: ReadonlyArray<Timed>,
  asked: Array<string>,
) => {
  let drained = 0;

  await register(app, asked);

  const moveTo = (time: number) => {
    const by = time - app.clock.now();

    if (by > 0) app.clock.advance(by);
  };

  // The scheduler's first look sees each schedule's start, not a firing
  moveTo(dayStart);
  await Bun.sleep(300);

  const ordered = events.toSorted((a, b) => a.at - b.at);

  for (let slot = 0; slot < oneDay / half + 1; slot++) {
    moveTo(dayStart + slot * half);
    await Bun.sleep(120);
    drained += await drain(app);

    const inSlot = ordered.filter(
      (each) => each.at >= slot * half && each.at < (slot + 1) * half,
    );

    // Five minutes at a time, as the queue would bring them
    for (let bucket = 0; bucket < 6; bucket++) {
      const group = inSlot.filter(
        (each) =>
          each.at >= slot * half + bucket * 5 * minute &&
          each.at < slot * half + (bucket + 1) * 5 * minute,
      );

      if (group.length === 0) continue;

      moveTo(dayStart + slot * half + bucket * 5 * minute);
      await ingest(
        app,
        group.map((each) => each.event),
      );
      await emitFound(
        app,
        group.flatMap((each) => (each.found === undefined ? [] : [each.found])),
      );
      drained += await drain(app);
    }
  }

  return drained;
};

/** Every run that was made, by its id, as it last was. */
const made = (app: App) => {
  const runs = new Map<string, Run>();

  for (const change of app.changes)
    if (Predicate.isTagged(change, "Changed"))
      runs.set(change.run.id, change.run);

  return [...runs.values()];
};

/** Each run's first state, as it was made, before any drain or release. */
const firstStates = (app: App) => {
  const states = new Map<string, Run["state"]>();

  for (const change of app.changes)
    if (Predicate.isTagged(change, "Changed") && !states.has(change.run.id))
      states.set(change.run.id, change.run.state);

  return states;
};

const perAutomation = (runs: ReadonlyArray<Run>) => {
  const counts: Record<string, number> = {};

  for (const run of runs)
    counts[run.automation] = (counts[run.automation] ?? 0) + 1;

  return counts;
};

const table = (counts: Readonly<Record<string, number>>) =>
  Object.entries(counts)
    .toSorted(([, a], [, b]) => b - a)
    .map(([automation, count]) => `${automation} ${count}`)
    .join(", ");

interface Reply {
  readonly op: Scenario;
  readonly total: number;
  /** Runs a worker took and finished with nothing done, over the day. */
  readonly drained: number;
  /** Runs still waiting for their time when the day ended. */
  readonly deferredLeft: number;
  readonly counts: Readonly<Record<string, number>>;
  /** Runs fired by a push that was Upkeep's own. */
  readonly echoes: number;
  readonly ci: number;
  /** The most `ci` could queue: red runs, and greens after a red on their repository. */
  readonly ciAllowed: number;
  readonly releases: Readonly<Record<string, number>>;
  /** `bump` runs made, by the repository whose release they roll out. */
  readonly bumps: Readonly<Record<string, number>>;
  /** Scheduled runs of work-time automations that weren't deferred when made. */
  readonly undeferred: number;
  readonly scheduled: number;
  /** What the drainer was asked besides a nudge. */
  readonly asked: ReadonlyArray<string>;
}

const firedBy = (run: Run) => run.fired;

const ciAllowance = (events: ReadonlyArray<Event>) => {
  const open = new Set<string>();
  let allowed = 0;

  for (const event of events.toSorted(
    (a, b) =>
      DateTime.toEpochMillis(a.receivedAt) -
      DateTime.toEpochMillis(b.receivedAt),
  )) {
    if (event.event !== "workflow_run") continue;

    if (event.conclusion === "failure") {
      allowed += 1;
      open.add(event.repo);
    } else if (open.has(event.repo)) {
      allowed += 1;
      open.delete(event.repo);
    }
  }

  return allowed;
};

const scenarioOf = async (
  ctx: { readonly seed: bigint },
  op: Scenario,
): Promise<Reply> => {
  const dayStart = op === "weekend" ? saturday : monday;

  const app = await openApp(ctx, {
    workers: false,
    automations: "all",
    repos: tracked,
    clockOffset: dayStart - Date.now(),
  });

  try {
    const events = [
      ...timed(op, dayStart, op === "weekend" ? 6 : 1),
      ...(op === "storm" ? stormEvents(op, dayStart) : []),
    ];

    const asked: Array<string> = [];
    const drained = await replay(app, dayStart, events, asked);

    // The last scheduler look and the deferrals' release
    await Bun.sleep(300);

    const lastDrain = await drain(app);

    const runs = made(app);
    const counts = perAutomation(runs);
    const first = firstStates(app);

    const left = await on(
      app,
      Effect.flatMap(Runs, (each) => each.list({})),
    );

    const scheduled = runs.filter(
      (run) =>
        Predicate.isTagged(firedBy(run), "Schedule") &&
        run.definition.when === "work-time",
    );

    const releases: Record<string, number> = {};

    for (const run of runs)
      if (run.automation === "releases")
        releases[run.bindings.repo ?? "?"] =
          (releases[run.bindings.repo ?? "?"] ?? 0) + 1;

    const bumps: Record<string, number> = {};

    for (const run of runs)
      if (run.automation === "bump")
        bumps[run.bindings.repo ?? "?"] =
          (bumps[run.bindings.repo ?? "?"] ?? 0) + 1;

    const reply: Reply = {
      op,
      total: runs.length,
      drained: drained + lastDrain,
      deferredLeft: left.filter((run) => run.state === "deferred").length,
      counts,
      echoes: runs.filter(
        (run) =>
          Predicate.isTagged(run.fired, "GitHub") &&
          run.fired.madeBy !== undefined,
      ).length,
      ci: counts["ci"] ?? 0,
      ciAllowed: ciAllowance(events.map((each) => each.event)),
      releases,
      bumps,
      undeferred: scheduled.filter((run) => first.get(run.id) === "queued")
        .length,
      scheduled: scheduled.length,
      asked,
    };

    process.stderr.write(
      `volume ${op}: ${reply.total} runs made, ${reply.drained} drained, ${reply.deferredLeft} still deferred. ${table(counts)}\n`,
    );

    return reply;
  } finally {
    await closeApp(app);
  }
};

interface Volume {
  readonly seed: bigint;
  last: Reply | undefined;
}

const system = host<Volume, Act, Reply, { readonly last: Reply | undefined }>({
  open: async (ctx) => ({ seed: ctx.seed, last: undefined }),
  act: async (app, a) => {
    app.last = await scenarioOf({ seed: app.seed }, a.op);

    return app.last;
  },
  observe: async (app) => ({ last: app.last }),
  close: async () => undefined,
});

const judge = (reply: Reply) => {
  assert(
    reply.total < limit && reply.drained < limit,
    `${reply.op}-queues-under-${limit}-runs`,
    `${reply.total} runs made, ${reply.drained} drained: ${table(reply.counts)}`,
  );
  expect(reply.asked, `${reply.op}-the-drainer-is-only-nudged`).toEqual([]);
  expect(reply.echoes, `${reply.op}-own-pushes-queue-nothing`).toEqual(0);
  assert(
    reply.ci <= reply.ciAllowed,
    `${reply.op}-ci-only-on-red-or-after-red`,
    `${reply.ci} ci runs, at most ${reply.ciAllowed} allowed`,
  );

  switch (reply.op) {
    case "workday":
      assert(
        (reply.counts["wiki-filing"] ?? 0) >= 20,
        "the-schedules-fire-across-the-day",
        `wiki-filing ran ${reply.counts["wiki-filing"] ?? 0} times; ${table(reply.counts)}`,
      );
      assert(
        (reply.counts["daily-summary"] ?? 0) >= 1,
        "the-daily-summary-is-scheduled",
        table(reply.counts),
      );

      return;
    case "storm":
      for (const repo of ["acme/lib", "acme/workflows"]) {
        assert(
          (reply.releases[repo] ?? 0) <= 12,
          "a-release-storm-stays-under-the-hourly-cap-of-releases-runs",
          `${repo} got ${reply.releases[repo] ?? 0} releases runs`,
        );
        assert(
          (reply.bumps[repo] ?? 0) === 1,
          "a-release-storm-is-one-bump-run-per-repository",
          `${repo} got ${reply.bumps[repo] ?? 0} bump runs: ${table(reply.counts)}`,
        );
      }

      return;
    case "weekend":
      expect(reply.undeferred, "weekend-work-time-runs-are-deferred").toEqual(
        0,
      );
      assert(
        reply.scheduled > 0,
        "the-weekend-has-schedules-to-defer",
        table(reply.counts),
      );
  }
};

export default test<Act, State, { system: typeof system }>({
  id: "volume",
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
  },
});
