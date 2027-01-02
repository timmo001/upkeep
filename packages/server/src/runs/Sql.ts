/**
 * The Runs service over the store: `layerSql`, the one implementation. It
 * owns the `runs` table (open runs only; a finished run becomes log rows and
 * a `run_recent` result) and the parks, schedule, pushes and keys beside it.
 * `queue` is the only way a run is made, through the one pure gate. Scoped
 * fibers run the lease sweep and the deferral release every 30 seconds and
 * the scheduler every 60. It registers `tryIt`, `times` and `reevaluate` with
 * `AutomationHooks`, which is how Automations reaches it. It also queues
 * `review-settle` when a review that carries a change is answered. A machine
 * that can't take work keeps its leases but claims nothing new, one in use
 * runs one at a time, and a machine is nudged once it clears.
 */
import type { Automation } from "@upkeep/api/automations/Schema";
import * as Automations from "@upkeep/api/automations/Service";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { CoordinatorRef } from "@upkeep/api/coordinators/Schema";
import * as Held from "@upkeep/api/held/Service";
import type { Held as HeldItem } from "@upkeep/api/held/Schema";
import { AutomationId, CoordinatorId, MachineId, RunId } from "@upkeep/api/ids";
import * as Log from "@upkeep/api/log/Service";
import * as Machines from "@upkeep/api/machines/Service";
import type { Machine } from "@upkeep/api/machines/Schema";
import { bind, bindingsOf, routeSubjectOf } from "@upkeep/api/runs/bind";
import {
  FailedRun,
  isHeal,
  parkedCause,
  parkSubjectCause,
  pushNowAutomation,
} from "@upkeep/api/runs/heal";
import {
  Fired,
  GateDecision,
  LeaseLost,
  Park,
  Run,
  RunChange,
  type Claim,
  type Finished,
  type LeaseRef,
  type NewPark,
  type Progress,
  type Release,
  type Queue,
  type Queued,
  type RunFilter,
  type RunRef,
  RunNotFound,
  type Unpark,
  type UpkeepEvent,
} from "@upkeep/api/runs/Schema";
import { Service } from "@upkeep/api/runs/Service";
import { agentSteps, Bindings, type Output, StepCall } from "@upkeep/api/steps";
import { Definition } from "@upkeep/api/automations/Schema";
import {
  Cause,
  Context,
  Cron,
  DateTime,
  Duration,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  Predicate,
  PubSub,
  Result,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { AutomationHooks } from "../automations/Hooks.ts";
import { Channel } from "../machines/Channel.ts";
import { canTakeWork, takesOwnRun } from "../machines/load.ts";
import { ServerConfig } from "../store/Config.ts";
import { newId } from "../store/ids.ts";
import {
  coalesceKey,
  gate,
  isFirstParty,
  isSerial,
  overlaps,
  readsEverything,
  takesTurns,
  waitsForQuiet,
  supersedes,
  wasWanted,
} from "./gate.ts";
import { due, type WorkTime } from "./schedule.ts";
import { cutByRestart } from "./restart.ts";
import { WorkTimeCalendar } from "./WorkTimeCalendar.ts";

interface Row {
  readonly id: string;
  readonly automation: string;
  readonly spec: string;
  readonly definition: string;
  readonly steps: string;
  readonly bindings: string;
  readonly coordinator: string;
  readonly fired: string;
  readonly fired_repo: string | null;
  readonly fired_sha: string | null;
  readonly coalesce_key: string | null;
  readonly merged: number;
  readonly state: string;
  readonly hold: number;
  readonly machine: string | null;
  readonly queued_at: string;
  readonly deferred_until: string | null;
  readonly lease_machine: string | null;
  readonly lease_until: string | null;
  readonly attempt: number;
  readonly lapses: number;
  readonly pinned_at: string | null;
  readonly started_at: string | null;
  readonly step: number | null;
  readonly started_by_hand: number;
}

interface ParkRow {
  readonly repo: string;
  readonly automation: string;
  readonly reason: string;
  readonly until: string | null;
  readonly at: string;
}

const decodeRun = Schema.decodeUnknownSync(Run);
const decodePark = Schema.decodeUnknownSync(Park);

const encodeDefinition = Schema.encodeSync(Schema.fromJsonString(Definition));

const encodeSteps = Schema.encodeSync(
  Schema.fromJsonString(Schema.NonEmptyArray(StepCall)),
);

const encodeBindings = Schema.encodeSync(Schema.fromJsonString(Bindings));
const encodeFired = Schema.encodeSync(Schema.fromJsonString(Fired));
const decodeFired = Schema.decodeUnknownSync(Schema.fromJsonString(Fired));
const encodeFailed = Schema.encodeSync(FailedRun);

/** How much of a failure's text `automation.failed` carries. */
const failureSummaryLimit = 500;

/** `started_by_hand`: Start now took it out of its wait, or it settles the user's answer to a review. */
const startedNow = 1;
const answered = 2;

const startedByHand = (row: Pick<Row, "started_by_hand" | "fired">) => {
  if (row.started_by_hand !== 0) return true;

  const fired = decodeFired(row.fired);

  return (
    Predicate.isTagged(fired, "TryIt") ||
    (Predicate.isTagged(fired, "ByHand") && fired.by !== "session")
  );
};

/** Whether a queued run for one machine may go to it, however loaded it is. */
const isOwnRun = (machine: Machine, row: Row) =>
  row.machine === machine.id && takesOwnRun(machine, startedByHand(row));

/** Whether it starts beside a run on a machine someone is at. An answer does only where battery or full screen would hold it. */
const jumpsQueue = (machine: Machine, row: Row) =>
  isOwnRun(machine, row) &&
  startedByHand(row) &&
  (row.started_by_hand !== answered || !takesOwnRun(machine, false));

/** How much a machine takes: none, what the user started for it, any run for it, or any run. */
const reach = (machine: Machine) => {
  if (!machine.connected) return 0;

  if (canTakeWork(machine)) return 3;

  return takesOwnRun(machine, false) ? 2 : 1;
};

const toRun = (row: Row): Run =>
  decodeRun({
    id: row.id,
    automation: row.automation,
    spec: row.spec,
    definition: JSON.parse(row.definition),
    steps: JSON.parse(row.steps),
    bindings: JSON.parse(row.bindings),
    coordinator: row.coordinator,
    fired: JSON.parse(row.fired),
    merged: row.merged,
    state: row.state,
    hold: row.hold === 1,
    ...(row.machine !== null && { machine: row.machine }),
    queuedAt: row.queued_at,
    ...(row.deferred_until !== null && { deferredUntil: row.deferred_until }),
    ...(row.lease_machine !== null &&
      row.lease_until !== null && {
        lease: {
          machine: row.lease_machine,
          until: row.lease_until,
          attempt: row.attempt,
        },
      }),
    ...(row.started_at !== null && { startedAt: row.started_at }),
    ...(row.step !== null && { step: row.step }),
  });

const toPark = (row: ParkRow): Park =>
  decodePark({
    repo: row.repo,
    ...(row.automation !== "" && { automation: row.automation }),
    reason: row.reason,
    ...(row.until !== null && { until: row.until }),
    at: row.at,
  });

/** Whether this machine could run every step of the run. */
const canRun = (
  run: Run,
  capabilities: {
    steps: ReadonlyArray<string>;
    runners: ReadonlyArray<string>;
  },
) => {
  const tags = run.steps.map((step) => step._tag);

  return (
    (capabilities.steps.length === 0 ||
      tags.every((tag) => capabilities.steps.includes(tag))) &&
    (capabilities.runners.length > 0 ||
      !tags.some((tag) => agentSteps.includes(tag)))
  );
};

/** The `dot up` stages that check or clean a machine rather than update it. */
const notUpdates: ReadonlyArray<string> = ["clean", "disk", "health"];

/** Any run, unless the machine is closed to runs: then only its own update, and never one with an agent step. */
const mayTake = (machine: Machine, row: Row) => {
  if (machine.placement.takesRuns) return true;

  if (row.machine !== machine.id) return false;

  const { steps } = toRun(row);

  return (
    steps.some((step) => Predicate.isTagged(step, "machine-stages")) &&
    !steps.some(
      (step) =>
        agentSteps.includes(step._tag) ||
        (Predicate.isTagged(step, "machine-stages") &&
          notUpdates.includes(step.stage)),
    )
  );
};

/** How many runs a machine works on at once: one while someone is using it. */
const atOnce = (machine: Machine) =>
  machine.load?.reading.inUse === true
    ? Math.min(1, machine.placement.lanes)
    : machine.placement.lanes;

/** Whether this machine would lease the run if it asked now, with `busy` runs of its own. */
const wouldTake = (machine: Machine, run: Run, busy: number) =>
  machine.placement.takesRuns &&
  canTakeWork(machine) &&
  canRun(run, machine.capabilities) &&
  busy < atOnce(machine);

/** How long a run is left for a preferred machine that would take it, before it goes to whoever asks. */
const preferredFor = Duration.minutes(2);

const leaseFor = Duration.minutes(10);
const keptFor = Duration.days(7);

/** How long the machine a hand-back pinned a run to may be away before the run is set free to start again anywhere. */
const pinGrace = Duration.minutes(10);

/** How long a deferred first-party update may wait before it's held as a failure. */
const fixWaitsTooLong = Duration.hours(2);
const sweepEvery = Duration.seconds(30);
const scheduleEvery = Duration.seconds(60);

/** Set while Runs asks Automations for a definition, so its `times` hook isn't asked again and again. */
const InTimes = Context.Reference<boolean>("@upkeep/server/runs/InTimes", {
  defaultValue: () => false,
});

const iso = DateTime.formatIso;

/** What a deferred first-party update's held failure is about, so it's withdrawn by its run and never by a step's own failure for it. */
export const deferredFixSubject = (run: string) => `deferred-fix:${run}`;

/** The repository a definition's GitHub triggers name, which a by-hand run of it stands in for. */
const triggerRepo = (definition: Definition) =>
  definition.triggers.flatMap((trigger) =>
    Predicate.isTagged(trigger, "GitHub") ? (trigger.repos ?? []) : [],
  )[0];

/** What the server's own services ask of Runs beyond the shared service. */
export class Started extends Context.Service<
  Started,
  {
    /** Whether the run counts as the user's start, so battery and full screen don't hold it. */
    readonly byHand: (run: RunId) => Effect.Effect<boolean>;
  }
>()("@upkeep/server/runs/Started") {}

const layerStarted = Layer.effect(
  Started,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return {
      byHand: Effect.fn("Runs.startedByHand")(function* (run: RunId) {
        const rows = yield* sql<
          Pick<Row, "started_by_hand" | "fired">
        >`SELECT started_by_hand, fired FROM runs WHERE id = ${run}`.pipe(
          Effect.orDie,
        );

        return rows.some(startedByHand);
      }),
    };
  }),
);

interface Closing {
  readonly result: Finished["result"];
  readonly summary: string;
  readonly steps: number;
  readonly outputs: ReadonlyArray<Output>;
  readonly agent: boolean;
  readonly log?: string;
  readonly key?: string;
  /** Only close the run when its lease still lapsed before this, so a late heartbeat keeps it. */
  readonly lapsedBefore?: string;
}

const verb = {
  nothing: "found nothing",
  done: "finished",
  held: "needs you",
  failed: "failed",
  cancelled: "was cancelled",
  interrupted: "was interrupted",
} as const satisfies Record<Finished["result"], string>;

const layerRuns = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const log = yield* Log.Service;
    const automations = yield* Automations.Service;
    const coordinators = yield* Coordinators.Service;
    const held = yield* Held.Service;
    const machines = yield* Machines.Service;
    const channel = yield* Channel;
    const calendar = yield* WorkTimeCalendar;
    const hooks = yield* AutomationHooks;
    const { zone, hold } = yield* ServerConfig;
    const scope = yield* Effect.scope;

    // When this server process started: a run last heard from before it was cut off by the restart
    const bootedAt = yield* DateTime.now;

    const changes = yield* Effect.acquireRelease(
      PubSub.unbounded<RunChange>(),
      PubSub.shutdown,
    );

    const byId = (id: string) =>
      sql<Row>`SELECT * FROM runs WHERE id = ${id}`.pipe(
        Effect.map((rows) => rows[0]),
      );

    const publishChanged = (id: string) =>
      byId(id).pipe(
        Effect.orDie,
        Effect.flatMap((row) =>
          row === undefined
            ? Effect.void
            : PubSub.publish(
                changes,
                RunChange.cases.Changed.make({ run: toRun(row) }),
              ),
        ),
      );

    const getAutomation = (automation: Queue["automation"]) =>
      automations
        .get({ automation })
        .pipe(Effect.provideService(InTimes, true));

    const nudge = (only?: MachineId) =>
      Effect.gen(function* () {
        const all = yield* machines.list();

        const pinned =
          yield* sql<Row>`SELECT * FROM runs WHERE state = 'queued' AND machine IS NOT NULL`;

        yield* Effect.forEach(
          all.filter(
            (machine) =>
              (canTakeWork(machine) ||
                pinned.some((row) => isOwnRun(machine, row))) &&
              (machine.placement.takesRuns ||
                pinned.some(
                  (row) => isOwnRun(machine, row) && mayTake(machine, row),
                )) &&
              (only === undefined || machine.id === only),
          ),
          (machine) =>
            channel.worker(machine.id).pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.void,
                  onSome: (client) =>
                    client["worker.nudge"]().pipe(Effect.ignoreCause),
                }),
              ),
            ),
          { concurrency: "unbounded", discard: true },
        );
      }).pipe(Effect.ignoreCause, Effect.forkIn(scope), Effect.asVoid);

    /** A deferred first-party update is a pushed fix that isn't live yet: one note on its coordinator, and a held failure when it waits more than two hours. */
    const noteDeferredFix = Effect.fnUntraced(function* (input: {
      readonly run: RunId;
      readonly automation: AutomationId;
      readonly title: string;
      readonly coordinator: CoordinatorId;
      readonly at: DateTime.Utc;
      readonly until: DateTime.Utc;
    }) {
      const when = iso(input.until);

      yield* log.append({
        kind: "run",
        text: `${input.title} is deferred until ${when}, so a pushed fix isn't live until then`,
        notable: true,
        level: "info",
        automation: input.automation,
        coordinator: input.coordinator,
      });

      const waits =
        DateTime.toEpochMillis(input.until) - DateTime.toEpochMillis(input.at);

      if (waits <= Duration.toMillis(fixWaitsTooLong)) return;

      // Keyed per wait: a run that misses the window it waited for asks again
      yield* held.hold({
        key: `${deferredFixSubject(input.run)}:${when}`,
        kind: "failure",
        coordinator: input.coordinator,
        title: `A pushed fix waits until ${when}`,
        summary: `${input.title} is deferred until ${when}, so what was pushed stays off this machine until then. Start it by hand to put it live sooner.`,
        choices: [
          { id: "start-now", label: "Start now" },
          { id: "leave", label: "Leave it" },
        ],
        recommendation: "start-now",
        about: { run: input.run, subject: deferredFixSubject(input.run) },
      });
    });

    /** A by-repo run with no repository goes to the coordinator its event's payload names, such as a failed run's, else General. */
    const named = (bindings: Bindings) =>
      Option.match(
        Schema.decodeUnknownOption(CoordinatorRef)(bindings.payload),
        {
          onNone: () => Effect.succeed(CoordinatorId.make("general")),
          onSome: (ref) =>
            coordinators.get(ref).pipe(
              Effect.map((found) => found.id),
              Effect.catchTag("CoordinatorNotFound", () =>
                Effect.succeed(CoordinatorId.make("general")),
              ),
            ),
        },
      );

    /** What the gate's backoff reads: an automation's consecutive latest failures, newest first, and when its runs were queued in the last hour, apart from `except`. */
    const history = Effect.fnUntraced(function* (
      automation: AutomationId,
      now: DateTime.Utc,
      except?: RunId,
    ) {
      const hourAgo = iso(DateTime.subtractDuration(now, Duration.hours(1)));

      const recent = yield* sql<{
        readonly result: string;
        readonly at: string;
      }>`SELECT result, at FROM run_recent
        WHERE automation = ${automation}
        ORDER BY at DESC, run DESC LIMIT 20`;

      const queuedLastHour = yield* sql<{
        readonly queued_at: string;
      }>`SELECT queued_at FROM run_recent
          WHERE automation = ${automation} AND queued_at > ${hourAgo}
        UNION ALL SELECT queued_at FROM runs
          WHERE automation = ${automation} AND queued_at > ${hourAgo}
            AND id != ${except ?? ""}`;

      const failures: Array<DateTime.Utc> = [];

      for (const row of recent) {
        // An interrupted run says nothing about the automation: it neither
        // adds to a failure streak nor ends one
        if (row.result === "interrupted") continue;

        if (row.result !== "failed") break;

        failures.push(DateTime.makeUnsafe(row.at));
      }

      return {
        failures,
        queuedLastHour: queuedLastHour.map((row) =>
          DateTime.makeUnsafe(row.queued_at),
        ),
      };
    });

    /** A deferred fix that has started to wait, or been cancelled, no longer needs saying. */
    const withdrawDeferredFix = Effect.fnUntraced(function* (
      runs: ReadonlyArray<string>,
    ) {
      const waiting = yield* held.list({
        kinds: ["failure"],
        states: ["open"],
      });

      for (const item of waiting)
        if (
          item.about.subject !== undefined &&
          runs.some((run) => item.about.subject === deferredFixSubject(run))
        )
          yield* held.withdraw({ held: item.id }).pipe(Effect.ignore);
    });

    /** After deferred runs have been queued: say so, drop their held fix notes, and have the workers look. */
    const released = Effect.fnUntraced(function* (ids: ReadonlyArray<string>) {
      for (const id of ids) yield* publishChanged(id);

      if (ids.length === 0) return;

      yield* withdrawDeferredFix(ids);
      yield* nudge();
    });

    const queue = Effect.fn("Runs.queue")(function* (
      input: Queue,
      byHand: number = 0,
    ) {
      const automation = yield* getAutomation(input.automation);
      const { definition } = automation;
      const wanted = wasWanted(input.fired);
      const asked = bindingsOf(input.fired);

      // A by-hand first-party update stands in for the publish it follows, so
      // the publish's own firing, arriving while it waits, merges into it
      const standsFor =
        Predicate.isTagged(input.fired, "ByHand") &&
        asked.repo === undefined &&
        isFirstParty(definition)
          ? triggerRepo(definition)
          : undefined;

      const bindings: Bindings =
        standsFor === undefined
          ? asked
          : Object.assign({}, asked, { repo: standsFor });

      const bound = bind(definition.steps, bindings);

      const subject = routeSubjectOf(bindings);

      const coordinator: CoordinatorId =
        definition.coordinator !== "by-repo"
          ? definition.coordinator
          : subject === undefined
            ? yield* named(bindings)
            : (yield* coordinators.route(subject)).coordinator;

      if (Result.isFailure(bound)) {
        const { step, field } = bound.failure;

        yield* log.append({
          kind: "run",
          text: `Refused ${definition.title}: unbound (step ${step + 1} has no ${field})`,
          notable: wanted,
          level: "info",
          automation: definition.id,
          coordinator,
        });

        return {
          decision: GateDecision.cases.Refused.make({ reason: "unbound" }),
        } satisfies Queued;
      }

      const now = yield* DateTime.now;
      const workTime = yield* calendar.current;
      const id = RunId.make(yield* newId("run"));
      let covered: ReadonlyArray<Run> = [];

      const coveredBy: Closing = {
        result: "cancelled",
        summary: "The sweep of every repository covers it",
        steps: 0,
        outputs: [],
        agent: false,
      };

      const outcome = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const nowIso = iso(now);

            const weekAgo = iso(DateTime.subtractDuration(now, keptFor));

            const parks = (yield* sql<ParkRow>`SELECT * FROM run_parks
              WHERE until IS NULL OR until > ${nowIso}`).map(toPark);

            const found = yield* sql<Row>`SELECT * FROM runs
              WHERE automation = ${definition.id}`;

            const open = found.map(toRun);

            const tried = new Set(
              found
                .filter((row) => row.attempt > 0 || row.lapses > 0)
                .map((row) => RunId.make(row.id)),
            );

            const pushers = yield* sql<{
              readonly run: string;
            }>`SELECT id AS run FROM runs
              UNION SELECT run FROM run_pushes WHERE at > ${weekAgo}`;

            const { failures, queuedLastHour } = yield* history(
              definition.id,
              now,
            );

            const decision = gate({
              automation,
              fired: input.fired,
              parks,
              open,
              tried,
              pushedBy: new Set(pushers.map((row) => RunId.make(row.run))),
              failures,
              queuedLastHour,
              now,
              workTime,
            });

            // A sweep of every repository does what a push's waiting run would
            covered =
              Predicate.isTagged(input.fired, "Schedule") &&
              (Predicate.isTagged(decision, "Queued") ||
                Predicate.isTagged(decision, "Deferred")) &&
              coalesceKey(definition, bindings) === undefined
                ? open.filter(
                    (run) =>
                      !run.hold &&
                      !tried.has(run.id) &&
                      (run.state === "queued" || run.state === "deferred") &&
                      waitsForQuiet(definition, run.fired),
                  )
                : [];

            const insert = (
              state: "queued" | "deferred",
              until: string | null,
            ) =>
              sql`INSERT INTO runs (id, automation, spec, definition, steps, bindings, coordinator, fired, fired_repo, fired_sha, coalesce_key, merged, state, hold, machine, queued_at, deferred_until, attempt, started_by_hand)
                  VALUES (${id}, ${definition.id}, ${automation.spec}, ${encodeDefinition(definition)}, ${encodeSteps(bound.success)}, ${encodeBindings(bindings)}, ${coordinator}, ${encodeFired(input.fired)}, ${bindings.repo ?? null}, ${bindings.sha ?? null}, ${coalesceKey(definition, bindings) ?? null}, 0, ${state}, ${Predicate.isTagged(input.fired, "TryIt") || hold ? 1 : 0}, ${input.machine ?? definition.machine ?? null}, ${nowIso}, ${until}, 0, ${byHand})`;

            return yield* Match.value(decision).pipe(
              Match.tagsExhaustive({
                Refused: (refusal) =>
                  Effect.succeed({ decision: refusal, id: undefined }),
                Merged: (merged) => {
                  const into = open.find((each) => each.id === merged.into);

                  // A burst's newer release replaces the one its run carries
                  const replaced =
                    into !== undefined &&
                    definition.coalesce === "release-burst" &&
                    supersedes(into.bindings, bindings)
                      ? bind(into.definition.steps, bindings)
                      : undefined;

                  return (
                    replaced !== undefined && Result.isSuccess(replaced)
                      ? sql`UPDATE runs SET merged = merged + 1, fired = ${encodeFired(input.fired)}, bindings = ${encodeBindings(bindings)}, steps = ${encodeSteps(replaced.success)}, fired_sha = ${bindings.sha ?? null} WHERE id = ${merged.into}`
                      : sql`UPDATE runs SET merged = merged + 1 WHERE id = ${merged.into}`
                  ).pipe(
                    Effect.andThen(
                      merged.until === undefined
                        ? Effect.void
                        : sql`UPDATE runs SET deferred_until = ${iso(merged.until)}
                            WHERE id = ${merged.into} AND state = 'deferred' AND deferred_until < ${iso(merged.until)}`,
                    ),
                    Effect.as({ decision: merged, id: merged.into }),
                  );
                },
                Queued: (now) =>
                  insert("queued", null).pipe(Effect.as({ decision: now, id })),
                Deferred: (later) =>
                  insert("deferred", iso(later.until)).pipe(
                    Effect.as({ decision: later, id }),
                  ),
              }),
              Effect.tap(() =>
                Effect.forEach(covered, (run) => leave(run, coveredBy, now)),
              ),
            );
          }),
        )
        .pipe(Effect.orDie);

      const { decision } = outcome;

      for (const run of covered) {
        yield* log.append({
          kind: "run",
          text: `${run.definition.title} cancelled: the sweep of every repository covers ${run.bindings.repo ?? "it"}`,
          notable: false,
          level: "info",
          run: run.id,
          automation: run.automation,
          coordinator: run.coordinator,
          key: `run-end:${run.id}`,
        });
        yield* PubSub.publish(
          changes,
          RunChange.cases.Ended.make({
            run: run.id,
            automation: run.automation,
            result: "cancelled",
          }),
        );
      }

      if (outcome.id === undefined) {
        yield* log.append({
          kind: "run",
          text: `Refused ${definition.title}: ${Predicate.isTagged(decision, "Refused") ? decision.reason : ""}`,
          notable: wanted,
          level: "info",
          automation: definition.id,
          coordinator,
        });

        return { decision } satisfies Queued;
      }

      yield* publishChanged(outcome.id);

      if (
        Predicate.isTagged(decision, "Deferred") &&
        isFirstParty(definition)
      ) {
        yield* noteDeferredFix({
          run: outcome.id,
          title: definition.title,
          automation: definition.id,
          coordinator,
          at: now,
          until: decision.until,
        });
      }

      if (Predicate.isTagged(decision, "Queued")) {
        yield* nudge(input.machine ?? definition.machine);
      }

      const row = yield* byId(outcome.id).pipe(Effect.orDie);

      return row === undefined
        ? ({ decision } satisfies Queued)
        : ({ decision, run: toRun(row) } satisfies Queued);
    });

    const get = Effect.fn("Runs.get")(function* (input: RunRef) {
      const row = yield* byId(input.run).pipe(Effect.orDie);

      if (row === undefined) return yield* new RunNotFound({ run: input.run });

      return toRun(row);
    });

    const list = Effect.fn("Runs.list")(function* (filter: RunFilter) {
      if (filter.states?.length === 0) return [];

      const conditions = [
        ...(filter.automation === undefined
          ? []
          : [sql`automation = ${filter.automation}`]),
        ...(filter.machine === undefined
          ? []
          : [
              sql`(machine = ${filter.machine} OR lease_machine = ${filter.machine})`,
            ]),
        ...(filter.states === undefined
          ? []
          : [sql.in("state", filter.states)]),
      ];

      const rows =
        yield* sql<Row>`SELECT * FROM runs WHERE ${sql.and(conditions)}
        ORDER BY queued_at, id`.pipe(Effect.orDie);

      return rows.map(toRun);
    });

    /** In a transaction: the run leaves the table and its result, pushes and key are written. False when it was already gone. */
    const leave = Effect.fnUntraced(function* (
      run: Run,
      closing: Closing,
      now: DateTime.Utc,
    ) {
      const gone =
        closing.lapsedBefore === undefined
          ? yield* sql<{
              readonly id: string;
            }>`DELETE FROM runs WHERE id = ${run.id} RETURNING id`
          : yield* sql<{
              readonly id: string;
            }>`DELETE FROM runs WHERE id = ${run.id}
              AND state IN ('leased', 'running') AND lease_until < ${closing.lapsedBefore}
              RETURNING id`;

      if (gone.length === 0) return false;

      const at = iso(now);

      yield* sql`INSERT OR REPLACE INTO run_recent (run, automation, result, queued_at, at)
        VALUES (${run.id}, ${run.automation}, ${closing.result}, ${iso(run.queuedAt)}, ${at})`;

      for (const output of closing.outputs) {
        if (Predicate.isTagged(output, "Push"))
          yield* sql`INSERT INTO run_pushes (run, repo, sha, at)
            VALUES (${run.id}, ${output.repo}, ${output.sha}, ${at})`;
      }

      if (closing.key !== undefined)
        yield* sql`INSERT OR IGNORE INTO run_keys (key, run, at)
          VALUES (${closing.key}, ${run.id}, ${at})`;

      return true;
    });

    const emit = Effect.fn("Runs.emit")(function* (event: UpkeepEvent) {
      const all = yield* automations
        .list({})
        .pipe(Effect.provideService(InTimes, true));

      const results: Array<Queued> = [];

      for (const automation of all) {
        const triggered = automation.definition.triggers.some(
          (trigger) =>
            Predicate.isTagged(trigger, "Upkeep") &&
            trigger.event === event.event &&
            (trigger.repos === undefined ||
              (event.repo !== undefined && trigger.repos.includes(event.repo))),
        );

        if (!triggered) continue;

        const queued = yield* queue({
          automation: automation.definition.id,
          fired: Fired.cases.Upkeep.make({
            event: event.event,
            ...(event.repo !== undefined && { repo: event.repo }),
            ...(event.package !== undefined && { package: event.package }),
            ...(event.version !== undefined && { version: event.version }),
            ...(event.payload !== undefined && { payload: event.payload }),
          }),
        }).pipe(Effect.option);

        if (Option.isSome(queued)) results.push(queued.value);
      }

      return results;
    });

    /** After a run has left the table: its log row, its raw log, `automation.failed` and the change. */
    const announce = Effect.fnUntraced(function* (
      run: Run,
      closing: Closing,
      now: DateTime.Utc,
    ) {
      const failed = closing.result === "failed";

      yield* log.append({
        kind: "run",
        text: `${run.definition.title} ${verb[closing.result]}${
          closing.summary === "" ? "" : `: ${closing.summary.slice(0, 200)}`
        }`,
        notable:
          failed ||
          closing.result === "held" ||
          closing.result === "cancelled" ||
          closing.result === "interrupted" ||
          closing.outputs.length > 0 ||
          wasWanted(run.fired),
        level: failed ? "error" : "info",
        run: run.id,
        automation: run.automation,
        coordinator: run.coordinator,
        key: `run-end:${run.id}`,
        data: {
          result: closing.result,
          merged: run.merged,
          agent: closing.agent,
          steps: closing.steps,
          outputs: closing.outputs,
          ...(run.bindings.repo !== undefined && { repo: run.bindings.repo }),
        },
      });

      if (
        closing.log !== undefined &&
        (closing.result === "failed" || closing.result === "held")
      )
        yield* log.keepRaw({
          run: run.id,
          text: closing.log,
          until: DateTime.addDuration(now, keptFor),
        });

      yield* PubSub.publish(
        changes,
        RunChange.cases.Ended.make({
          run: run.id,
          automation: run.automation,
          result: closing.result,
        }),
      );

      // The run that was waiting on this one can start now
      if (
        isSerial(run.definition) ||
        takesTurns(run.definition) ||
        readsEverything(run.definition)
      )
        yield* nudge();

      if (failed && !isHeal(run.fired)) {
        // A run that didn't fail ends a rate limit's streak; an interrupted
        // or cancelled one says nothing about the automation
        const clean = yield* sql<{
          readonly at: string | null;
        }>`SELECT MAX(at) AS at FROM run_recent
          WHERE automation = ${run.automation}
            AND result IN ('nothing', 'done', 'held')`.pipe(Effect.orDie);

        const cleanAt = clean[0]?.at;

        yield* emit({
          event: "automation.failed",
          ...(run.bindings.repo !== undefined && { repo: run.bindings.repo }),
          payload: encodeFailed({
            run: run.id,
            automation: run.automation,
            title: run.definition.title,
            coordinator: run.coordinator,
            summary: closing.summary.slice(0, failureSummaryLimit),
            fired: run.fired,
            ...(cleanAt !== null &&
              cleanAt !== undefined && {
                cleanAt: DateTime.makeUnsafe(cleanAt),
              }),
          }),
        });
      }
    });

    /** Takes a run out of the table with `closing`, for the paths that aren't a worker's `finish`. */
    const close = Effect.fnUntraced(function* (run: Run, closing: Closing) {
      const now = yield* DateTime.now;

      const left = yield* sql
        .withTransaction(leave(run, closing, now))
        .pipe(Effect.orDie);

      if (left) yield* announce(run, closing, now);
    });

    /** Each waiting run's automation's `when` as it is now, so a loosened definition counts for runs queued under the old one. */
    const currentWhens = Effect.fnUntraced(function* () {
      const waiting = yield* sql<{
        readonly automation: string;
      }>`SELECT DISTINCT automation FROM runs WHERE state IN ('queued', 'leased')`.pipe(
        Effect.orDie,
      );

      const whens = new Map<string, Definition["when"]>();

      for (const row of waiting) {
        const found = yield* getAutomation(
          AutomationId.make(row.automation),
        ).pipe(
          Effect.catchTag("AutomationNotFound", () =>
            Effect.succeed(undefined),
          ),
        );

        if (found !== undefined)
          whens.set(row.automation, found.definition.when);
      }

      return whens;
    });

    /**
     * In a claim's transaction, before anything is leased to `machine`: a run
     * it could take that has missed its window waits for the next one, and
     * never-started runs of one automation doing the same work on the same
     * machine fold into one, so a machine back from a few nights off doesn't
     * run each of them. An `any-time` run has no window to miss, so only a
     * schedule's fold.
     */
    const holdMissed = Effect.fnUntraced(function* (
      machine: MachineId,
      whens: ReadonlyMap<string, Definition["when"]>,
      workTime: WorkTime,
      now: DateTime.Utc,
    ) {
      const rows = yield* sql<Row>`SELECT * FROM runs
        WHERE started_by_hand != ${startedNow} AND (
          (state = 'queued' AND (machine IS NULL OR machine = ${machine}))
          OR (state = 'leased' AND lease_machine = ${machine}))
        ORDER BY queued_at, id`;

      const deferred: Array<{ run: Run; until: DateTime.Utc }> = [];
      const folded: Array<{ run: Run; into: string }> = [];
      const starting = new Map<string, string>();

      for (const row of rows) {
        const run = toRun(row);
        const when = whens.get(run.automation) ?? run.definition.when;

        if (
          wasWanted(run.fired) ||
          (when === "any-time" && !Predicate.isTagged(run.fired, "Schedule"))
        )
          continue;

        // What fired it, and the key it was queued under, don't change what a
        // run that reads every repository does
        const whole = readsEverything(run.definition);

        const work = JSON.stringify([
          row.automation,
          row.machine,
          whole ? null : [row.coalesce_key, row.bindings],
          row.steps,
          // A held run changes nothing, so it can't do another's work
          row.hold,
          // Nor can one made before its page's owner or machines changed
          run.definition.coordinator,
          run.definition.prefer,
        ]);

        const missed = !workTime.allows(when, now);

        const into = missed
          ? (yield* sql<{ readonly id: string }>`SELECT id FROM runs
              WHERE state = 'deferred' AND automation = ${row.automation}
                AND machine IS ${row.machine} AND steps = ${row.steps}
                AND hold = ${row.hold}
                AND json_extract(definition, '$.coordinator') =
                  json_extract(${row.definition}, '$.coordinator')
                AND json_extract(definition, '$.prefer') IS
                  json_extract(${row.definition}, '$.prefer')
                AND (${whole ? 1 : 0} = 1 OR
                  (coalesce_key IS ${row.coalesce_key} AND bindings = ${row.bindings}))
              ORDER BY queued_at, id LIMIT 1`)[0]?.id
          : starting.get(work);

        // A claim counts an attempt before the run starts; one already tried
        // may have left work behind, so it keeps to itself
        const untried =
          row.lapses === 0 && row.attempt === (row.state === "leased" ? 1 : 0);

        if (into !== undefined && untried) {
          yield* sql`UPDATE runs SET merged = merged + ${row.merged + 1} WHERE id = ${into}`;
          yield* sql`DELETE FROM runs WHERE id = ${row.id}`;
          folded.push({ run, into });
        } else if (missed) {
          const until = workTime.next(when, now);

          yield* sql`UPDATE runs SET state = 'deferred', deferred_until = ${iso(until)},
            lease_machine = NULL, lease_until = NULL,
            attempt = CASE WHEN state = 'leased' THEN MAX(attempt - 1, 0) ELSE attempt END
            WHERE id = ${row.id}`;

          deferred.push({ run, until });
        } else if (row.state === "queued") starting.set(work, row.id);
      }

      return { deferred, folded };
    });

    /** Says what `holdMissed` did, once its transaction has committed. */
    const announceMissed = Effect.fnUntraced(function* (
      missed: Effect.Success<ReturnType<typeof holdMissed>>,
      now: DateTime.Utc,
    ) {
      for (const { run, until } of missed.deferred) {
        yield* publishChanged(run.id);

        if (isFirstParty(run.definition))
          yield* noteDeferredFix({
            run: run.id,
            title: run.definition.title,
            automation: run.automation,
            coordinator: run.coordinator,
            at: now,
            until,
          });
        else
          yield* log.append({
            kind: "run",
            text: `${run.definition.title} missed its window, so it waits until ${iso(until)}`,
            notable: false,
            level: "info",
            run: run.id,
            automation: run.automation,
            coordinator: run.coordinator,
          });
      }

      for (const { run, into } of missed.folded) {
        yield* log.append({
          kind: "run",
          text: `${run.definition.title} was folded into ${into}, the run of it already waiting`,
          notable: false,
          level: "info",
          run: run.id,
          automation: run.automation,
          coordinator: run.coordinator,
          data: { into },
        });

        yield* PubSub.publish(
          changes,
          RunChange.cases.Ended.make({
            run: run.id,
            automation: run.automation,
            result: "cancelled",
          }),
        );

        yield* publishChanged(into);
      }

      yield* withdrawDeferredFix(missed.folded.map(({ run }) => run.id));
    });

    // When each queued run was first left for a preferred machine. No stored
    // time says when a run became free to start, and after a restart it's only
    // left that long again
    const left = new Map<string, number>();

    const claim = Effect.fn("Runs.claim")(function* (input: Claim) {
      if (input.lanes <= 0) return [];

      const machine = yield* machines
        .get({ machine: input.machine })
        .pipe(
          Effect.catchTag("MachineNotFound", () => Effect.succeed(undefined)),
        );

      if (machine === undefined) return [];

      const now = yield* DateTime.now;
      const leaseUntil = iso(DateTime.addDuration(now, leaseFor));
      const workTime = yield* calendar.current;
      const whens = yield* currentWhens();
      const all = yield* machines.list();

      const taken = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const missed = yield* holdMissed(machine.id, whens, workTime, now);

            const ids: Array<string> = [];
            const fresh: Array<string> = [];
            let filled = false;

            // A run no longer waiting is forgotten, so one cancelled doesn't
            // stay, and one put off is left its whole time again. Only the
            // missed window above puts a queued run off
            if (left.size > 0) {
              const waiting = new Set(
                (yield* sql<{
                  readonly id: string;
                }>`SELECT id FROM runs WHERE state = 'queued'`).map(
                  (each) => each.id,
                ),
              );

              for (const id of left.keys())
                if (!waiting.has(id)) left.delete(id);
            }

            const already = yield* sql<Row>`SELECT * FROM runs
              WHERE state = 'leased' AND lease_machine = ${input.machine}
              ORDER BY queued_at, id LIMIT ${input.lanes}`;

            for (const row of already) {
              if (!mayTake(machine, row)) continue;

              yield* sql`UPDATE runs SET lease_until = ${leaseUntil} WHERE id = ${row.id}`;

              ids.push(row.id);
            }

            if (ids.length >= input.lanes)
              return { ids, fresh, missed, filled };

            let limit = input.lanes;

            const busy = new Map(
              (yield* sql<{
                readonly lease_machine: string;
                readonly runs: number;
              }>`SELECT lease_machine, COUNT(*) AS runs FROM runs
                WHERE state IN ('leased', 'running') GROUP BY lease_machine`).map(
                (each) => [each.lease_machine, each.runs],
              ),
            );

            const mine = busy.get(input.machine) ?? 0;

            // While someone is at it, it runs one at a time
            if (machine.load?.reading.inUse === true)
              limit = Math.min(limit, ids.length + (mine > 0 ? 0 : 1));

            const queued = yield* sql<Row>`SELECT * FROM runs
              WHERE state = 'queued' AND (machine IS NULL OR machine = ${input.machine})
              ORDER BY queued_at, id`;

            for (const row of queued) {
              if (ids.length >= input.lanes) break;

              // A full or held machine takes no more than what's for it alone,
              // and someone at it doesn't hold back what they started for it
              const own = isOwnRun(machine, row);

              if (!own && !canTakeWork(machine)) continue;

              if (!mayTake(machine, row)) continue;

              if (ids.length >= limit && !jumpsQueue(machine, row)) continue;

              const candidate = toRun(row);

              if (!canRun(candidate, machine.capabilities)) continue;

              // A run of an automation that rebases branches waits for the one
              // working on the same repository, here or on another machine,
              // and one that reads every repository waits for any of its own,
              // unless he asked for it. One that updates dependencies waits
              // for its repository's alone, never for a sweep
              const alone =
                readsEverything(candidate.definition) && !startedByHand(row);

              const serial = alone || isSerial(candidate.definition);

              if (
                serial ||
                (takesTurns(candidate.definition) && row.coalesce_key !== null)
              ) {
                const working = yield* sql<{
                  readonly coalesce_key: string | null;
                }>`SELECT coalesce_key FROM runs
                  WHERE automation = ${row.automation} AND state IN ('leased', 'running') AND id != ${row.id}`;

                const keys = working.map((each) => each.coalesce_key);

                if (
                  serial
                    ? overlaps(alone ? null : row.coalesce_key, keys)
                    : keys.includes(row.coalesce_key)
                )
                  continue;
              }

              const prefer =
                row.machine === null ? (candidate.definition.prefer ?? []) : [];

              // A machine off the list ranks after every one on it
              const rank = prefer.indexOf(machine.id);
              const earlier = rank < 0 ? prefer : prefer.slice(0, rank);

              if (
                all.some(
                  (other) =>
                    earlier.includes(other.id) &&
                    wouldTake(other, candidate, busy.get(other.id) ?? 0),
                )
              ) {
                const since = left.get(row.id) ?? DateTime.toEpochMillis(now);

                if (
                  DateTime.toEpochMillis(now) - since <
                  Duration.toMillis(preferredFor)
                ) {
                  left.set(row.id, since);
                  continue;
                }
              }

              const leasedNow = yield* sql<{
                readonly id: string;
              }>`UPDATE runs SET state = 'leased', lease_machine = ${input.machine}, lease_until = ${leaseUntil}, attempt = attempt + 1
                WHERE id = ${row.id} AND state = 'queued' RETURNING id`;

              if (leasedNow.length === 0) continue;

              ids.push(row.id);
              fresh.push(row.id);
              left.delete(row.id);
            }

            filled = fresh.length > 0 && mine + fresh.length >= atOnce(machine);

            return { ids, fresh, missed, filled };
          }),
        )
        .pipe(Effect.orDie);

      yield* announceMissed(taken.missed, now);

      // A run left for this machine is offered again once it has no free lane
      if (taken.filled && left.size > 0) yield* nudge();

      const claimed: Array<Run> = [];

      for (const id of taken.ids) {
        const row = yield* byId(id).pipe(Effect.orDie);

        if (row !== undefined) claimed.push(toRun(row));
      }

      for (const id of taken.fresh) yield* publishChanged(id);

      return claimed;
    });

    const heartbeat = Effect.fn("Runs.heartbeat")(function* (input: LeaseRef) {
      const now = yield* DateTime.now;

      const row = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const found = yield* byId(input.run);

            if (found === undefined)
              return yield* new RunNotFound({ run: input.run });

            if (found.lease_machine !== input.machine)
              return yield* new LeaseLost({
                run: input.run,
                machine: input.machine,
              });

            const updated =
              yield* sql<Row>`UPDATE runs SET lease_until = ${iso(DateTime.addDuration(now, leaseFor))}
              WHERE id = ${input.run} AND lease_machine = ${input.machine} RETURNING *`;

            const [extended] = updated;

            if (extended === undefined)
              return yield* new LeaseLost({
                run: input.run,
                machine: input.machine,
              });

            return extended;
          }),
        )
        .pipe(Effect.catchTag("SqlError", Effect.die));

      return toRun(row);
    });

    const progress = Effect.fn("Runs.progress")(function* (input: Progress) {
      const now = yield* DateTime.now;

      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const seen = yield* sql<{
              readonly key: string;
            }>`SELECT key FROM run_keys WHERE key = ${input.key}`;

            if (seen.length > 0) return;

            const row = yield* byId(input.run);

            if (row === undefined)
              return yield* new RunNotFound({ run: input.run });

            if (row.lease_machine !== input.machine)
              return yield* new LeaseLost({
                run: input.run,
                machine: input.machine,
              });

            yield* sql`UPDATE runs SET state = 'running', started_at = COALESCE(started_at, ${iso(now)}), step = ${input.step},
              lease_until = ${iso(DateTime.addDuration(now, leaseFor))}
              WHERE id = ${input.run}`;

            yield* sql`INSERT INTO run_keys (key, run, at)
              VALUES (${input.key}, ${input.run}, ${iso(now)})`;

            return input.run;
          }),
        )
        .pipe(
          Effect.catchTag("SqlError", Effect.die),
          Effect.flatMap((changed) =>
            changed === undefined ? Effect.void : publishChanged(changed),
          ),
        );

      return yield* get({ run: input.run });
    });

    const finish = Effect.fn("Runs.finish")(function* (input: Finished) {
      const now = yield* DateTime.now;

      const closing: Closing = {
        result: input.result,
        summary: input.summary,
        steps: input.steps.length,
        outputs: input.outputs,
        agent: input.agent,
        key: input.key,
        ...(input.log !== undefined && { log: input.log }),
      };

      const finished = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const seen = yield* sql<{
              readonly key: string;
            }>`SELECT key FROM run_keys WHERE key = ${input.key}`;

            if (seen.length > 0) return undefined;

            const row = yield* byId(input.run);

            if (row === undefined)
              return yield* new RunNotFound({ run: input.run });

            if (row.lease_machine !== input.machine)
              return yield* new LeaseLost({
                run: input.run,
                machine: input.machine,
              });

            const run = toRun(row);

            yield* leave(run, closing, now);

            return run;
          }),
        )
        .pipe(Effect.catchTag("SqlError", Effect.die));

      if (finished !== undefined) yield* announce(finished, closing, now);
    });

    const release = Effect.fn("Runs.release")(function* (input: Release) {
      const now = iso(yield* DateTime.now);
      const resume = input.resume ? 1 : 0;

      const row = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const found = yield* byId(input.run);

            if (found === undefined)
              return yield* new RunNotFound({ run: input.run });

            if (found.lease_machine !== input.machine)
              return yield* new LeaseLost({
                run: input.run,
                machine: input.machine,
              });

            // A run that never started took no attempt of its own: its keys
            // are unused, so the next claim can count it again. A resume pins a
            // run that has no machine to this one, noting when so the pin can
            // lapse; a run placed on a machine already stays there
            yield* sql`UPDATE runs SET state = 'queued', lease_machine = NULL, lease_until = NULL, started_at = NULL, step = NULL,
              attempt = CASE WHEN state = 'leased' THEN MAX(attempt - 1, 0) ELSE attempt END,
              pinned_at = CASE WHEN ${resume} = 1 AND (machine IS NULL OR pinned_at IS NOT NULL) THEN ${now} ELSE pinned_at END,
              machine = CASE WHEN ${resume} = 1 AND machine IS NULL THEN ${input.machine} ELSE machine END
              WHERE id = ${input.run}`;

            return found;
          }),
        )
        .pipe(Effect.catchTag("SqlError", Effect.die));

      const run = toRun(row);

      yield* publishChanged(input.run);

      yield* log.append({
        kind: "run",
        text: `${run.definition.title} was handed back by ${input.machine}${input.resume ? ", to carry on there" : ""}`,
        notable: false,
        level: "info",
        run: run.id,
        automation: run.automation,
        coordinator: run.coordinator,
        key: `run-released:${run.id}:${row.attempt}`,
      });

      yield* nudge();
    });

    const cancel = Effect.fn("Runs.cancel")(function* (input: RunRef) {
      const row = yield* byId(input.run).pipe(Effect.orDie);

      if (row === undefined) return yield* new RunNotFound({ run: input.run });

      const run = toRun(row);

      if (row.lease_machine !== null) {
        const asked = yield* channel
          .worker(MachineId.make(row.lease_machine))
          .pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.succeed(false),
                onSome: (client) =>
                  client["worker.cancelRun"]({ run: input.run }).pipe(
                    Effect.as(true),
                    Effect.catch(() => Effect.succeed(false)),
                  ),
              }),
            ),
          );

        if (asked) return;
      }

      yield* close(run, {
        result: "cancelled",
        summary: "",
        steps: 0,
        outputs: [],
        agent: false,
      });

      yield* withdrawDeferredFix([input.run]);
    });

    const park = Effect.fn("Runs.park")(function* (input: NewPark) {
      const now = yield* DateTime.now;

      yield* sql`INSERT OR REPLACE INTO run_parks (repo, automation, reason, until, at)
        VALUES (${input.repo}, ${input.automation ?? ""}, ${input.reason}, ${input.until === undefined ? null : iso(input.until)}, ${iso(now)})`.pipe(
        Effect.orDie,
      );

      yield* log.append({
        kind: "run",
        text: `Parked ${input.repo}${input.automation === undefined ? "" : ` for ${input.automation}`}: ${input.reason}`,
        notable: true,
        level: "info",
        ...(input.automation !== undefined && { automation: input.automation }),
      });

      return decodePark({
        repo: input.repo,
        ...(input.automation !== undefined && {
          automation: input.automation,
        }),
        reason: input.reason,
        ...(input.until !== undefined && { until: iso(input.until) }),
        at: iso(now),
      });
    });

    const unpark = Effect.fn("Runs.unpark")(function* (input: Unpark) {
      yield* sql`DELETE FROM run_parks
        WHERE repo = ${input.repo} AND automation = ${input.automation ?? ""}`.pipe(
        Effect.orDie,
      );

      yield* log.append({
        kind: "run",
        text: `Unparked ${input.repo}${input.automation === undefined ? "" : ` for ${input.automation}`}`,
        notable: true,
        level: "info",
        ...(input.automation !== undefined && { automation: input.automation }),
      });
    });

    const parks = Effect.fn("Runs.parks")(function* () {
      const now = iso(yield* DateTime.now);

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM run_parks WHERE until IS NOT NULL AND until <= ${now}`;

            return (yield* sql<ParkRow>`SELECT * FROM run_parks
              ORDER BY repo, automation`).map(toPark);
          }),
        )
        .pipe(Effect.orDie);
    });

    const times = Effect.fn("Runs.times")(function* (
      automation: Queue["automation"],
    ) {
      if (yield* InTimes) return {};

      const found: Automation | undefined = yield* getAutomation(
        automation,
      ).pipe(
        Effect.catchTag("AutomationNotFound", () => Effect.succeed(undefined)),
      );

      const recent = yield* sql<{
        readonly at: string | null;
      }>`SELECT MAX(at) AS at FROM run_recent WHERE automation = ${automation}`.pipe(
        Effect.orDie,
      );

      const openRuns = yield* sql<{
        readonly at: string | null;
      }>`SELECT MAX(COALESCE(started_at, queued_at)) AS at FROM runs WHERE automation = ${automation}`.pipe(
        Effect.orDie,
      );

      const last = [recent[0]?.at, openRuns[0]?.at]
        .filter((at) => at !== null && at !== undefined)
        .toSorted()
        .at(-1);

      const now = yield* DateTime.now;
      const workTime = yield* calendar.current;
      const upcoming: Array<DateTime.Utc> = [];

      if (found?.enabled === true) {
        for (const trigger of found.definition.triggers) {
          if (!Predicate.isTagged(trigger, "Schedule")) continue;

          const cron = Cron.parse(trigger.cron, zone);

          if (Result.isFailure(cron)) continue;

          const at = DateTime.makeUnsafe(Cron.next(cron.success, now));

          upcoming.push(
            workTime.allows(found.definition.when, at)
              ? at
              : workTime.next(found.definition.when, at),
          );
        }
      }

      const next = upcoming.toSorted(
        (a, b) => DateTime.toEpochMillis(a) - DateTime.toEpochMillis(b),
      )[0];

      return {
        ...(last !== undefined && { lastRun: DateTime.makeUnsafe(last) }),
        ...(next !== undefined && { nextRun: next }),
      };
    });

    const sweepLeases = Effect.gen(function* () {
      const now = yield* DateTime.now;
      const nowIso = iso(now);

      const lapsed = yield* sql<Row>`SELECT * FROM runs
        WHERE state IN ('leased', 'running') AND lease_until < ${nowIso}`.pipe(
        Effect.orDie,
      );

      const started = new Map<string, number>(
        (yield* machines.list()).map((machine) => [
          machine.id,
          DateTime.toEpochMillis(machine.startedAt),
        ]),
      );

      let requeued = false;

      for (const row of lapsed) {
        // A running run cut off by a restart (its worker came back as a new
        // process, or this server started after its last heartbeat) loses
        // nothing to a fault, so it closes as interrupted, which heals
        // nothing, and the next run catches up. A link that merely dropped
        // and came back as the same process is no restart: that run beats on
        const lastBeat =
          row.lease_until === null
            ? 0
            : DateTime.toEpochMillis(DateTime.makeUnsafe(row.lease_until)) -
              Duration.toMillis(leaseFor);

        if (
          row.state === "running" &&
          row.lease_machine !== null &&
          cutByRestart({
            lastBeat,
            workerStartedAt: started.get(row.lease_machine),
            serverStartedAt: DateTime.toEpochMillis(bootedAt),
          })
        ) {
          yield* close(toRun(row), {
            result: "interrupted",
            summary: "its worker restarted; the next run catches up",
            steps: 0,
            outputs: [],
            agent: false,
            lapsedBefore: nowIso,
          });

          continue;
        }

        // Only a lease that ran out counts: a run handed back and claimed
        // again has been claimed twice and has lapsed never
        if (row.lapses >= 1) {
          yield* close(toRun(row), {
            result: "failed",
            summary: "Lost: the worker stopped sending heartbeats, again",
            steps: 0,
            outputs: [],
            agent: false,
            lapsedBefore: nowIso,
          });

          continue;
        }

        const back = yield* sql<{
          readonly id: string;
        }>`UPDATE runs SET state = 'queued', lease_machine = NULL, lease_until = NULL, started_at = NULL, step = NULL, lapses = lapses + 1
          WHERE id = ${row.id} AND state IN ('leased', 'running') AND lease_until < ${nowIso}
          RETURNING id`.pipe(Effect.orDie);

        if (back.length === 0) continue;

        requeued = true;

        yield* publishChanged(row.id);
      }

      // A run a hand-back pinned to a machine that hasn't come back would wait
      // for it for good: once that machine has been away past the grace, or
      // is not known at all, the pin is let go and the run starts again anywhere
      const graceAt = DateTime.subtractDuration(now, pinGrace);

      const pinned = yield* sql<Row>`SELECT * FROM runs
        WHERE state = 'queued' AND machine IS NOT NULL AND pinned_at IS NOT NULL AND pinned_at < ${iso(graceAt)}`.pipe(
        Effect.orDie,
      );

      const known = new Map(
        (yield* machines.list()).map((machine) => [
          String(machine.id),
          machine,
        ]),
      );

      for (const row of pinned) {
        const owner = row.machine === null ? undefined : known.get(row.machine);

        if (
          owner !== undefined &&
          (owner.connected ||
            DateTime.toEpochMillis(owner.lastSeen) >=
              DateTime.toEpochMillis(graceAt))
        )
          continue;

        const freed = yield* sql<{
          readonly id: string;
        }>`UPDATE runs SET machine = NULL, pinned_at = NULL
          WHERE id = ${row.id} AND state = 'queued' AND pinned_at IS NOT NULL
          RETURNING id`.pipe(Effect.orDie);

        if (freed.length === 0) continue;

        requeued = true;

        const run = toRun(row);

        yield* log.append({
          kind: "run",
          text: `${run.definition.title} was waiting for ${row.machine ?? "its machine"} to carry on with it, which has been away too long, so it starts again on any machine`,
          notable: false,
          level: "warn",
          run: run.id,
          automation: run.automation,
          coordinator: run.coordinator,
          key: `run-unpinned:${run.id}:${row.pinned_at}`,
        });

        yield* publishChanged(row.id);
      }

      if (requeued) yield* nudge();

      const cutoff = iso(DateTime.subtractDuration(now, keptFor));

      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM run_pushes WHERE at < ${cutoff}`;
            yield* sql`DELETE FROM run_recent WHERE at < ${cutoff}`;
            yield* sql`DELETE FROM run_keys WHERE at < ${cutoff}`;
          }),
        )
        .pipe(Effect.orDie);
    });

    const releaseDeferred = Effect.gen(function* () {
      const nowIso = iso(yield* DateTime.now);

      const rows = yield* sql<{
        readonly id: string;
      }>`UPDATE runs SET state = 'queued', deferred_until = NULL
        WHERE state = 'deferred' AND deferred_until <= ${nowIso} RETURNING id`.pipe(
        Effect.orDie,
      );

      yield* released(rows.map((row) => row.id));
    });

    /** Runs deferred under an automation's old definition, decided again under the one it has now: a `when` loosened by a save lets them go. */
    const reevaluate = Effect.fn("Runs.reevaluate")(function* (
      id: AutomationId,
    ) {
      const automation = yield* getAutomation(id).pipe(
        Effect.catchTag("AutomationNotFound", () => Effect.succeed(undefined)),
      );

      if (automation === undefined) return;

      const now = yield* DateTime.now;
      const workTime = yield* calendar.current;

      const waiting = (yield* sql<Row>`SELECT * FROM runs
        WHERE automation = ${id} AND state = 'deferred'`.pipe(
        Effect.orDie,
      )).map(toRun);

      const freed: Array<string> = [];

      for (const run of waiting) {
        const { failures, queuedLastHour } = yield* history(
          id,
          now,
          run.id,
        ).pipe(Effect.orDie);

        const decision = gate({
          automation,
          fired: run.fired,
          parks: [],
          open: [],
          tried: new Set(),
          pushedBy: new Set(),
          failures,
          queuedLastHour,
          now,
          workTime,
        });

        if (Predicate.isTagged(decision, "Queued")) {
          const back = yield* sql<{
            readonly id: string;
          }>`UPDATE runs SET state = 'queued', deferred_until = NULL
            WHERE id = ${run.id} AND state = 'deferred' RETURNING id`.pipe(
            Effect.orDie,
          );

          freed.push(...back.map((row) => row.id));

          continue;
        }

        if (
          Predicate.isTagged(decision, "Deferred") &&
          run.deferredUntil !== undefined &&
          DateTime.isLessThan(decision.until, run.deferredUntil)
        ) {
          yield* sql`UPDATE runs SET deferred_until = ${iso(decision.until)}
            WHERE id = ${run.id} AND state = 'deferred'`.pipe(Effect.orDie);

          yield* publishChanged(run.id);
        }
      }

      yield* released(freed);
    });

    yield* hooks.registerRuns({
      reevaluate,
      tryIt: (input) =>
        queue({
          automation: input.automation,
          fired: Fired.cases.TryIt.make(
            input.repo === undefined ? {} : { repo: input.repo },
          ),
        }),
      times,
    });

    const schedulePass = Effect.gen(function* () {
      const now = yield* DateTime.now;
      const workTime = yield* calendar.current;

      const all = yield* automations
        .list({})
        .pipe(Effect.provideService(InTimes, true));

      for (const automation of all) {
        for (const trigger of automation.definition.triggers) {
          if (!Predicate.isTagged(trigger, "Schedule")) continue;

          const rows = yield* sql<{
            readonly last: string;
          }>`SELECT last FROM run_schedule
            WHERE automation = ${automation.definition.id} AND cron = ${trigger.cron}`.pipe(
            Effect.orDie,
          );

          const seen = rows[0];

          if (seen === undefined || !automation.enabled) {
            yield* sql`INSERT OR REPLACE INTO run_schedule (automation, cron, last)
              VALUES (${automation.definition.id}, ${trigger.cron}, ${iso(now)})`.pipe(
              Effect.orDie,
            );

            continue;
          }

          const firing = due({
            cron: trigger.cron,
            last: DateTime.makeUnsafe(seen.last),
            now,
            zone,
          });

          if (firing === undefined) continue;

          // Out of work time Shepherd's sweep reads only the pull requests set
          // to any hours, so without one the firing is dropped, not deferred
          const anyHours =
            automation.definition.steps.some(
              (step) =>
                Predicate.isTagged(step, "shepherd") && step.mode === "sweep",
            ) && !workTime.allows("work-time", now)
              ? yield* hooks.shepherdsAnyHours
              : Option.some(true);

          // GitHub hasn't registered yet, so the next pass decides
          if (Option.isNone(anyHours)) continue;

          yield* sql`UPDATE run_schedule SET last = ${iso(firing)}
            WHERE automation = ${automation.definition.id} AND cron = ${trigger.cron}`.pipe(
            Effect.orDie,
          );

          if (!anyHours.value) continue;

          yield* queue({
            automation: automation.definition.id,
            fired: Fired.cases.Schedule.make({
              cron: trigger.cron,
              due: firing,
            }),
          }).pipe(Effect.catchTag("AutomationNotFound", () => Effect.void));
        }
      }
    });

    const every = (
      name: string,
      interval: Duration.Duration,
      pass: Effect.Effect<void>,
    ) =>
      pass.pipe(
        Effect.catchCause((cause) =>
          Effect.logError(`The runs ${name} failed`, cause),
        ),
        Effect.repeat(Schedule.spaced(interval)),
        Effect.forkScoped,
      );

    yield* every("lease sweep", sweepEvery, sweepLeases);
    yield* every("deferral release", sweepEvery, releaseDeferred);
    yield* every("scheduler", scheduleEvery, schedulePass);

    // An answered review that carries a change is settled by `review-settle`,
    // on the machine holding its kept worktree when the answer needs it there.
    // Shepherd's own held fixes name themselves and are left to its loop.
    const settling = new Set<string>();

    const settleReview = Effect.fnUntraced(function* (item: HeldItem) {
      const choice = item.answer?.choice;

      if (
        item.kind !== "review" ||
        item.state !== "answered" ||
        choice === undefined ||
        settling.has(item.id)
      )
        return;

      const detail = yield* held
        .detail({ held: item.id })
        .pipe(Effect.catchTag("HeldNotFound", () => Effect.succeed(null)));

      if (detail === null || detail.handler === "shepherd") return;

      // Approve lands on the builder's machine whenever it kept a worktree: only
      // there can the kept commits be pushed, or rebased over a branch that
      // moved. A whole patch known to be neither a rebase nor a merge goes
      // anywhere while that machine is off. A pull request's push is only ever
      // from the machine with its folder, and its other answers need none
      const away =
        detail.rebased === false &&
        detail.partial !== true &&
        !(yield* machines.list()).some(
          (machine) => machine.id === detail.machine && machine.connected,
        );

      const here =
        detail.pull !== undefined
          ? choice === "approve"
          : choice === "drop" ||
            choice === "revise-resume" ||
            (choice === "approve" &&
              !away &&
              (detail.partial === true ||
                detail.rebased === true ||
                detail.worktree !== undefined));

      const queued = yield* Effect.exit(
        queue(
          {
            automation: AutomationId.make("review-settle"),
            fired: Fired.cases.Upkeep.make({
              event: "review.answered",
              repo: detail.repo,
              payload: { held: item.id, choice },
            }),
            ...(here &&
              detail.machine !== undefined && { machine: detail.machine }),
          },
          item.answer?.decidedBy === undefined ? answered : 0,
        ),
      );

      // Only a queued settle uses the answer up: a failed one is said in the
      // Log and the item stays open to another try, as nothing replays it
      if (Exit.isFailure(queued)) {
        const error = Cause.pretty(queued.cause);

        yield* log.append({
          kind: "run",
          text: `The answer to review ${item.id} (${choice}, ${detail.repo}) wasn't settled: ${error}`,
          notable: true,
          level: "error",
          coordinator: item.coordinator,
          data: { held: item.id, choice, repo: detail.repo, error },
        });

        return;
      }

      settling.add(item.id);
    });

    // Start now on a deferred fix's failure takes its run out of the wait
    const startDeferred = Effect.fnUntraced(function* (item: HeldItem) {
      const run = item.about.run;

      if (
        item.kind !== "failure" ||
        item.state !== "answered" ||
        item.answer?.choice !== "start-now" ||
        run === undefined ||
        item.about.subject !== deferredFixSubject(run)
      )
        return;

      const back = yield* sql<{
        readonly id: string;
      }>`UPDATE runs SET state = 'queued', deferred_until = NULL, started_by_hand = ${startedNow}
        WHERE id = ${run} AND state = 'deferred' RETURNING id`.pipe(
        Effect.orDie,
      );

      yield* released(back.map((row) => row.id));
    });

    // Retry now on a held park lifts every park for the same error, so each automation runs on its next firing
    const unparkAnswered = Effect.fnUntraced(function* (item: HeldItem) {
      const cause = parkSubjectCause(item.about.subject);

      if (
        item.kind !== "failure" ||
        item.state !== "answered" ||
        item.answer?.choice !== "unpark-retry" ||
        cause === undefined
      )
        return;

      for (const each of yield* parks())
        if (parkedCause(each.reason) === cause)
          yield* unpark({
            repo: each.repo,
            ...(each.automation !== undefined && {
              automation: each.automation,
            }),
          });
    });

    // Push copies now on a held trial runs its automation for real
    const pushNow = Effect.fnUntraced(function* (item: HeldItem) {
      const automation = pushNowAutomation(item.about.subject);

      if (
        item.kind !== "output" ||
        item.state !== "answered" ||
        item.answer?.choice !== "approve" ||
        automation === undefined
      )
        return;

      yield* queue({
        automation: AutomationId.make(automation),
        fired: Fired.cases.ByHand.make({ by: "dashboard" }),
      });
    });

    // How much each machine took when last seen, whether it took runs, and how
    // many at once
    const reached = new Map<
      MachineId,
      { takes: number; open: boolean; lanes: number }
    >();

    // Queued runs wait while a machine is full or held back, so it's nudged once
    // it takes more; and when one takes less, the rest are, as a run left for it
    // may be theirs now
    yield* machines.changes().pipe(
      Stream.runForEach((all) =>
        Effect.forEach(
          all,
          (machine) =>
            Effect.gen(function* () {
              const before = reached.get(machine.id);
              const takes = reach(machine);
              const open = machine.placement.takesRuns;
              const lanes = atOnce(machine);

              reached.set(machine.id, { takes, open, lanes });

              if (before === undefined) return;

              const more = takes > before.takes || (open && !before.open);

              if (
                !more &&
                takes === before.takes &&
                open === before.open &&
                lanes >= before.lanes
              )
                return;

              const waiting =
                yield* sql`SELECT id FROM runs WHERE state = 'queued' LIMIT 1`;

              if (waiting.length > 0)
                yield* nudge(more ? machine.id : undefined);
            }),
          { discard: true },
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Couldn't nudge for a changed machine", cause),
          ),
        ),
      ),
      Effect.forkScoped,
    );

    yield* held.changes().pipe(
      Stream.runForEach((item) =>
        settleReview(item).pipe(
          Effect.andThen(startDeferred(item)),
          Effect.andThen(unparkAnswered(item)),
          Effect.andThen(pushNow(item)),
          Effect.catchCause((cause) =>
            Effect.logError("A held item's follow-up failed", cause),
          ),
        ),
      ),
      Effect.forkScoped,
    );

    // An approval is answered and then queued, and a restart can fall between
    // the two: a pull request's that no run was ever queued for is queued now
    const booted = yield* DateTime.now;

    yield* Effect.gen(function* () {
      for (const item of yield* held.list({
        states: ["answered"],
        kinds: ["review"],
      })) {
        const at = item.answer?.at;

        if (
          item.answer?.choice !== "approve" ||
          at === undefined ||
          DateTime.isGreaterThan(at, booted)
        )
          continue;

        const detail = yield* held
          .detail({ held: item.id })
          .pipe(Effect.catchTag("HeldNotFound", () => Effect.succeed(null)));

        if (detail?.pull === undefined || detail.pull.outcome !== undefined)
          continue;

        const ran = yield* sql`SELECT 1 FROM runs
          WHERE automation = 'review-settle'
            AND json_extract(bindings, '$.payload.held') = ${item.id}
          LIMIT 1`;

        if (ran.length === 0) yield* settleReview(item);
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Couldn't look for approvals left unqueued", cause),
      ),
      Effect.forkScoped,
    );

    return Service.of({
      queue,
      get,
      list,
      cancel,
      claim,
      heartbeat,
      progress,
      finish,
      release,
      park,
      unpark,
      parks,
      emit,
      workTime: () => calendar.status,
      changes: () => Stream.fromPubSub(changes),
    });
  }),
);

export const layerSql = Layer.merge(layerRuns, layerStarted);
