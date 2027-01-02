/**
 * Running one claimed run: a heartbeat in a fiber of its own, each step in
 * order (check, then act for what the check found), `runs.progress` around
 * every step, the retry of a transient failure, and `runs.finish` at the end.
 *
 * The run ends one of four ways, raced: its steps end (finish with their
 * result), it's stopped (`worker.cancelRun` finishes it `cancelled`), it's
 * handed back, or the server says the lease is gone (nothing more is said to
 * the server, since another machine may hold the run now). A worker that's
 * restarting hands its runs back, a drain's, a SIGTERM's: the run's steps are
 * stopped and `runs.release` queues it again, so its next attempt starts from
 * the first step, on this machine when a step left work here (an agent run's
 * session and worktree, which the attempt picks up) and on any when none did.
 * A worker that's draining hands an agent step back as soon as it's in one,
 * and starts none. When the server can't take the release the run is
 * finished `interrupted` instead, so it isn't left to lapse, fail and be
 * healed: the next run catches up. So is a run cut off in a step that can't
 * be run twice (`settling`), which would repeat what it already did, and such
 * a step's act isn't tried again after a dropped call either: the run fails
 * instead. A worker that is stopping, not restarting, doesn't pin a run that
 * had no machine to itself, since it may not come back.
 */
import { NotRunningHere } from "@upkeep/api/channel";
import type { RunId } from "@upkeep/api/ids";
import type {
  Finished,
  LeaseLost,
  Run,
  RunNotFound,
} from "@upkeep/api/runs/Schema";
import type { Unauthorized } from "@upkeep/api/infra/Schema";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import {
  agentSteps,
  type Finding,
  isBound,
  type StepContext,
  type StepFailed as StepFailedType,
  StepFailed,
  type StepId,
  type StepOutcome,
} from "@upkeep/api/steps";
import {
  Cause,
  Clock,
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  PubSub,
  Ref,
  Schedule,
} from "effect";
import { endRunGroups } from "../checkouts/runGroup.ts";
import { finishRetry, heartbeatDelay, transientDelay } from "./backoff.ts";
import { HandBack } from "./HandBack.ts";
import { Identity } from "./Hello.ts";
import { agentOf, resultOf, type Stopped, summaryOf } from "./outcome.ts";
import { RunLog } from "./RunLog.ts";
import { ServerClient } from "./Server.ts";
import { type Current, OnSuccess, StepRegistry } from "./Steps.ts";

/** How long a stopping worker waits for its runs to be handed back, inside the unit's stop timeout. */
export const handBackWithin = Duration.seconds(6);

/** How long one `runs.release` may take before the run is finished interrupted instead. */
const releaseWithin = Duration.seconds(3);

/**
 * Steps that change things outside Upkeep as they settle an answer (landing a
 * change, sending a builder its note) and can't be run again from the top: a
 * run cut off in one is finished interrupted, never queued again, and a
 * dropped call in its act fails the run rather than running the act again.
 */
const settling: ReadonlyArray<StepId> = ["review-settle"];

type Stopping = Stopped | "handback";

interface Entry {
  readonly stop: Deferred.Deferred<Stopping>;
  /** The step the run is in, while it's in one. */
  readonly step: Ref.Ref<StepId | undefined>;
  /** The step the run was last in, which stays after it is stopped. */
  readonly last: Ref.Ref<StepId | undefined>;
  /** Whether the run is being handed back, which steps read. */
  readonly requested: Ref.Ref<boolean>;
  /** Whether a step left work here that the run's next attempt picks up. */
  readonly left: Ref.Ref<boolean>;
  /** Hands the run back: its steps are told, then stopped. */
  readonly handBack: Effect.Effect<void>;
}

interface Done {
  readonly id: StepId;
  readonly outcome: StepOutcome;
}

export class Executor extends Context.Service<
  Executor,
  {
    /** Starts the run on its own fiber; false when it's already running here. */
    readonly start: (run: Run) => Effect.Effect<boolean>;
    readonly running: Effect.Effect<ReadonlyArray<RunId>>;
    /** Ends the run with `cancelled`, once its fiber has stopped. */
    readonly cancel: (run: RunId) => Effect.Effect<void, NotRunningHere>;
    /** From now on a run that gets to an agent step is handed back there instead of starting it. */
    readonly beginDrain: Effect.Effect<void>;
    /** Hands back the runs in an agent step, or every run here, for a restart. Returns once they've been asked, not once they're gone. */
    readonly handBack: (which: "agents" | "all") => Effect.Effect<void>;
    /** Completes once no run is running here. */
    readonly idle: Effect.Effect<void>;
    /** Wakes whenever a run has ended, so the claim loop can fill the lane. */
    readonly ended: PubSub.PubSub<RunId>;
  }
>()("@upkeep/worker/runtime/Executor/Executor") {}

const failed = (message: string): StepOutcome => ({
  outcome: "failed",
  summary: message,
  findings: [],
  outputs: [],
  agent: false,
});

const nothing: StepOutcome = {
  outcome: "nothing",
  summary: "Nothing found",
  findings: [],
  outputs: [],
  agent: false,
};

const firstLine = (text: string) => text.split("\n")[0] ?? text;

/** A step's failure cause as the `StepFailed` it comes to: a typed one as it is, a dropped call as transient, any other defect as permanent. */
const failureOf = (step: StepId, cause: Cause.Cause<StepFailedType>) => {
  const typed = cause.reasons
    .filter(Cause.isFailReason)
    .map((reason) => reason.error)[0];

  if (typed !== undefined) return typed;

  const dropped = cause.reasons
    .filter(Cause.isDieReason)
    .some((reason) => Predicate.isTagged(reason.defect, "RpcClientError"));

  return new StepFailed({
    step,
    message: dropped
      ? "The server couldn't be reached"
      : firstLine(Cause.pretty(cause)),
    transient: dropped,
  });
};

export const layer = Layer.effect(
  Executor,
  Effect.gen(function* () {
    const client = yield* ServerClient;
    const log = yield* RunLog;
    const registry = yield* StepRegistry;
    const { machine } = yield* Identity;
    const entries = yield* Ref.make<ReadonlyMap<RunId, Entry>>(new Map());
    const draining = yield* Ref.make(false);
    const stopping = yield* Ref.make(false);
    const ended = yield* PubSub.unbounded<RunId>();

    const retrying = <A>(
      run: RunId,
      step: StepId,
      phase: "check" | "act",
      effect: Effect.Effect<A, StepFailedType>,
    ) => {
      const attempt = (retry: number): Effect.Effect<A, StepFailedType> =>
        effect.pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);

            const error = failureOf(step, cause);

            // Its act may already have done part of what it does, such as
            // sending a builder its note, which another go would do again
            if (error.transient && phase === "act" && settling.includes(step))
              return log
                .write(
                  run,
                  "warn",
                  `${step} act: ${error.message}; not tried again, as ${step} can't be run twice`,
                )
                .pipe(Effect.andThen(Effect.fail(error)));

            const delay = error.transient ? transientDelay(retry) : undefined;

            if (delay === undefined) return Effect.fail(error);

            return log
              .write(
                run,
                "warn",
                `${step} ${phase}: ${error.message}; trying again in ${Duration.format(Duration.millis(delay))}`,
              )
              .pipe(
                Effect.andThen(Effect.sleep(Duration.millis(delay))),
                Effect.andThen(attempt(retry + 1)),
              );
          }),
        );

      return attempt(0);
    };

    const execute = Effect.fnUntraced(function* (run: Run, entry: Entry) {
      const { stop } = entry;
      const done: Array<Done> = [];
      const onSuccess: Array<Effect.Effect<void>> = [];
      const lost = yield* Deferred.make<void>();
      const leaseLost = yield* Ref.make(false);
      const attemptNumber = run.lease?.attempt ?? 1;

      yield* log.open(run.id);

      yield* log.write(
        run.id,
        "info",
        `Starting ${run.automation} (attempt ${attemptNumber})`,
      );

      /** The lease is gone: say nothing more, and park until the race stops this fiber. */
      const lose = Deferred.succeed(lost, undefined).pipe(
        Effect.andThen(Effect.never),
      );

      /** A lapsed lease, which the step must know of before it is stopped: the run may be queued again. */
      const lapsed = Ref.set(leaseLost, true);

      /** A call the runtime makes on its own account: a dropped link is retried by the caller, a refusal logged. */
      const guarded = <A>(
        call: Effect.Effect<
          A,
          RunNotFound | LeaseLost | RpcClientError | Unauthorized
        >,
      ) =>
        call.pipe(
          Effect.catchTags({
            RunNotFound: () => lose,
            LeaseLost: () => lapsed.pipe(Effect.andThen(lose)),
          }),
        );

      const progress = (
        key: string,
        step: number,
        outcome: StepOutcome | undefined,
      ) => {
        const base = {
          key: `${run.id}:${attemptNumber}:${step}:${key}`,
          run: run.id,
          machine,
          step,
        };

        return guarded(
          outcome === undefined
            ? client["runs.progress"](base)
            : client["runs.progress"]({ ...base, outcome }),
        ).pipe(
          Effect.retry({
            while: Predicate.isTagged("RpcClientError"),
            schedule: Schedule.spaced("1 second"),
            times: 3,
          }),
          Effect.catch((error) =>
            log.write(
              run.id,
              "warn",
              `Couldn't report step ${step}: ${error.message}`,
            ),
          ),
          Effect.asVoid,
        );
      };

      const beat = (delay: number): Effect.Effect<void> =>
        Effect.sleep(Duration.millis(delay)).pipe(
          Effect.andThen(client["runs.heartbeat"]({ run: run.id, machine })),
          Effect.flatMap((updated) =>
            Effect.map(Clock.currentTimeMillis, (now) =>
              heartbeatDelay(
                updated.lease === undefined
                  ? now
                  : DateTime.toEpochMillis(updated.lease.until),
                now,
              ),
            ),
          ),
          Effect.catchTags({
            RunNotFound: () =>
              Deferred.succeed(lost, undefined).pipe(Effect.as(undefined)),
            LeaseLost: () =>
              lapsed.pipe(
                Effect.andThen(Deferred.succeed(lost, undefined)),
                Effect.as(undefined),
              ),
          }),
          Effect.catch(() => Effect.succeed(delay)),
          Effect.flatMap((next) =>
            next === undefined ? Effect.void : beat(next),
          ),
        );

      const runStep = Effect.fnUntraced(function* (
        index: number,
        previous: ReadonlyArray<Finding>,
      ) {
        const call = run.steps[index];

        if (call === undefined) return failed(`Step ${index} is missing`);

        const id = call._tag;

        yield* Ref.set(entry.step, id);
        yield* Ref.set(entry.last, id);

        // A draining worker starts no agent: the run goes back to the queue
        // before the step begins, to start again once the worker is back
        if ((yield* Ref.get(draining)) && agentSteps.includes(id)) {
          yield* entry.handBack;

          return yield* Effect.never;
        }

        yield* progress("start", index, undefined);
        yield* log.write(run.id, "info", `Step ${index + 1}: ${id}`);

        const fail = (message: string) =>
          log
            .write(run.id, "error", `${id}: ${message}`)
            .pipe(Effect.as(failed(message)));

        const failEarly = (message: string) =>
          fail(message).pipe(
            Effect.tap((outcome) => progress("end", index, outcome)),
          );

        if (!isBound(call)) return yield* failEarly(`${id} came unbound`);

        const registered = registry.find(id);

        if (Option.isNone(registered))
          return yield* failEarly(`This worker has no ${id} step`);

        const context: StepContext = {
          run: run.id,
          automation: run.automation,
          coordinator: run.coordinator,
          machine,
          bindings: run.bindings,
          hold: run.hold,
        };

        const current: Current = {
          run,
          step: id,
          index,
          automation: run.automation,
          coordinator: run.coordinator,
          machine,
          fired: run.fired,
          bindings: run.bindings,
          hold: run.hold,
          previous,
        };

        const step = registered.value;

        const handBackState = {
          requested: Ref.get(entry.requested),
          leaseLost: Ref.get(leaseLost),
          leftWork: Ref.set(entry.left, true),
        };

        const outcome = yield* Effect.gen(function* () {
          const findings = yield* retrying(
            run.id,
            id,
            "check",
            step.check(call, context, current),
          );

          if (findings.length === 0) return nothing;

          return yield* retrying(
            run.id,
            id,
            "act",
            step.act(findings, call, context, current),
          );
        }).pipe(
          Effect.provideService(HandBack, handBackState),
          Effect.provideService(OnSuccess, (write) =>
            Effect.sync(() => {
              onSuccess.push(write);
            }),
          ),
          Effect.catchTag("StepFailed", (error) => fail(error.message)),
        );

        yield* log.write(
          run.id,
          outcome.outcome === "failed" ? "error" : "info",
          `${id}: ${outcome.outcome}, ${outcome.summary}`,
        );

        yield* progress("end", index, outcome);

        return outcome;
      });

      const steps = Effect.gen(function* () {
        let previous: ReadonlyArray<Finding> = [];

        for (let index = 0; index < run.steps.length; index++) {
          const outcome = yield* runStep(index, previous).pipe(
            Effect.ensuring(Ref.set(entry.step, undefined)),
          );

          const call = run.steps[index];

          if (call !== undefined) done.push({ id: call._tag, outcome });

          if (outcome.outcome === "failed") return;

          previous = outcome.findings;
        }

        yield* Effect.all(onSuccess, { discard: true });
      });

      const first = run.lease
        ? heartbeatDelay(
            DateTime.toEpochMillis(run.lease.until),
            yield* Clock.currentTimeMillis,
          )
        : 15_000;

      /** Tells the server how the run ended, with the outcomes so far. */
      const report = Effect.fnUntraced(function* (
        stopped: Stopped | undefined,
        retries = true,
      ) {
        const result = resultOf(
          done.map(({ outcome }) => outcome),
          stopped,
        );

        const text = yield* log.text(run.id);

        const base = {
          key: `${run.id}:${attemptNumber}:finish`,
          run: run.id,
          machine,
          result,
          summary: summaryOf(done),
          steps: done.map(({ outcome }) => outcome),
          outputs: done.flatMap(({ outcome }) => outcome.outputs),
          agent: agentOf(done.map(({ outcome }) => outcome)),
        };

        const finished: Finished =
          result === "failed" || result === "held"
            ? { ...base, log: text }
            : base;

        const refused = (error: RunNotFound | LeaseLost | Unauthorized) =>
          log.write(
            run.id,
            "warn",
            `The server didn't take the finish: ${error._tag}`,
          );

        yield* client["runs.finish"](finished).pipe(
          Effect.retry({
            while: Predicate.isTagged("RpcClientError"),
            schedule: Schedule.spaced(Duration.millis(finishRetry.every)),
            times: retries ? finishRetry.giveUp / finishRetry.every : 0,
          }),
          Effect.catchTags({
            RpcClientError: () =>
              log.write(
                run.id,
                "error",
                "Gave up telling the server how the run ended",
              ),
            RunNotFound: refused,
            LeaseLost: refused,
            Unauthorized: refused,
          }),
        );

        yield* log.close(run.id);
      });

      /** Gives the run back to the queue; finishes it interrupted when the server can't take it, or when it was cut off in a step that can't be run again. */
      const handBack = Effect.fnUntraced(function* () {
        const left = yield* Ref.get(entry.left);
        const cutIn = yield* Ref.get(entry.last);

        const finishInterrupted = (why: string) =>
          log
            .write(run.id, "warn", why)
            .pipe(
              Effect.andThen(
                report("interrupted", false).pipe(
                  Effect.timeoutOption(releaseWithin),
                  Effect.ignore,
                ),
              ),
            );

        if (cutIn !== undefined && settling.includes(cutIn))
          return yield* finishInterrupted(
            `The worker is restarting in ${cutIn}, which can't be run twice, so this run is finished interrupted`,
          );

        // A stopping machine may not come back: a run that had no machine of
        // its own isn't pinned to it, so any other can take it up
        const resume =
          left &&
          ((yield* Ref.get(stopping)) === false || run.machine !== undefined);

        yield* log.write(
          run.id,
          "warn",
          resume
            ? "The worker is restarting, so this run goes back to the queue, to carry on here"
            : "The worker is restarting, so this run goes back to the queue",
        );

        const outcome = yield* client["runs.release"]({
          run: run.id,
          machine,
          resume,
        }).pipe(
          Effect.as("released" as const),
          Effect.catchTags({
            RunNotFound: () => Effect.succeed("gone" as const),
            LeaseLost: () => Effect.succeed("gone" as const),
          }),
          Effect.catchCause(() => Effect.succeed("refused" as const)),
          Effect.timeoutOption(releaseWithin),
          Effect.map(Option.getOrElse(() => "refused" as const)),
        );

        if (outcome === "refused")
          return yield* finishInterrupted(
            "The server didn't take the run back, so it is finished interrupted",
          );

        yield* log.close(run.id);
      });

      const how = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(beat(first));

          return yield* Effect.raceAll([
            steps.pipe(Effect.as("ended" as const)),
            Deferred.await(lost).pipe(Effect.as("lost" as const)),
            Deferred.await(stop),
          ]);
        }),
      );

      if (how === "lost" || (yield* Deferred.isDone(lost))) {
        yield* log.write(
          run.id,
          "warn",
          "This machine no longer holds the run's lease, so it says nothing more of it",
        );

        return yield* log.close(run.id);
      }

      if (how === "handback") return yield* handBack();

      yield* report(how === "ended" ? undefined : how);
    });

    const start = Effect.fnUntraced(function* (run: Run) {
      const stop = yield* Deferred.make<Stopping>();
      const requested = yield* Ref.make(false);

      const entry: Entry = {
        stop,
        step: yield* Ref.make<StepId | undefined>(undefined),
        last: yield* Ref.make<StepId | undefined>(undefined),
        requested,
        left: yield* Ref.make(false),
        handBack: Ref.set(requested, true).pipe(
          Effect.andThen(Deferred.succeed(stop, "handback")),
          Effect.asVoid,
        ),
      };

      const added = yield* Ref.modify(entries, (all) =>
        all.has(run.id)
          ? ([false, all] as const)
          : ([true, new Map(all).set(run.id, entry)] as const),
      );

      if (!added) return false;

      // Not in the layer's scope: a stopping worker hands its runs back
      // (below) rather than having their fibers cut off mid-step
      yield* execute(run, entry).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.void
            : log.write(run.id, "error", firstLine(Cause.pretty(cause))),
        ),
        Effect.ensuring(endRunGroups(run.id)),
        Effect.ensuring(
          Ref.update(entries, (all) => {
            const rest = new Map(all);

            rest.delete(run.id);

            return rest;
          }).pipe(Effect.andThen(PubSub.publish(ended, run.id))),
        ),
        Effect.forkDetach,
      );

      return true;
    });

    const running = Effect.map(Ref.get(entries), (all) => [...all.keys()]);

    const cancel = Effect.fnUntraced(function* (run: RunId) {
      const entry = (yield* Ref.get(entries)).get(run);

      if (entry === undefined) return yield* new NotRunningHere({ run });

      yield* Deferred.succeed(entry.stop, "cancelled");
    });

    const beginDrain = Ref.set(draining, true);

    const handBackRuns = Effect.fnUntraced(function* (which: "agents" | "all") {
      for (const entry of (yield* Ref.get(entries)).values()) {
        const step = yield* Ref.get(entry.step);

        if (
          which === "all" ||
          (step !== undefined && agentSteps.includes(step))
        )
          yield* entry.handBack;
      }
    });

    const idle = Effect.scoped(
      Effect.gen(function* () {
        const sub = yield* PubSub.subscribe(ended);

        while ((yield* Ref.get(entries)).size > 0) yield* PubSub.take(sub);
      }),
    );

    // A worker told to stop (SIGTERM) hands every run back while its link is
    // still up, within the unit's stop timeout, so none is left to lapse
    yield* Effect.addFinalizer(() =>
      Ref.set(stopping, true).pipe(
        Effect.andThen(handBackRuns("all")),
        Effect.andThen(idle),
        Effect.timeoutOption(handBackWithin),
        Effect.ignore,
      ),
    );

    return Executor.of({
      start,
      running,
      cancel,
      beginDrain,
      handBack: handBackRuns,
      idle,
      ended,
    });
  }),
);
