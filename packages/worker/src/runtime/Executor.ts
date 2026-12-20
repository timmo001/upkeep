/**
 * Running one claimed run: a heartbeat in a fiber of its own, each step in
 * order (check, then act for what the check found), `runs.progress` around
 * every step, the retry of a transient failure, and `runs.finish` at the end.
 *
 * The run ends one of three ways, raced: its steps end (finish with their
 * result), it's stopped (`worker.cancelRun` finishes it `cancelled`; a drain
 * that runs out of time finishes it `interrupted`, both with the outcomes so
 * far), or the server says the lease is gone (nothing more is said to the
 * server, since another machine may hold the run now). A worker told to stop
 * while a run is going (SIGTERM) finishes it `interrupted` too, before its
 * link closes, so the server doesn't fail it or heal it: the next run catches
 * up.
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
import { finishRetry, heartbeatDelay, transientDelay } from "./backoff.ts";
import { Identity } from "./Hello.ts";
import { agentOf, resultOf, type Stopped, summaryOf } from "./outcome.ts";
import { RunLog } from "./RunLog.ts";
import { ServerClient } from "./Server.ts";
import { type Current, StepRegistry } from "./Steps.ts";

interface Entry {
  readonly stop: Deferred.Deferred<Stopped>;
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
    /** Ends every run here with `interrupted`, for a drain that has waited long enough. */
    readonly interruptAll: Effect.Effect<void>;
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
    const scope = yield* Effect.scope;
    const entries = yield* Ref.make<ReadonlyMap<RunId, Entry>>(new Map());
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

    const execute = Effect.fnUntraced(function* (
      run: Run,
      stop: Deferred.Deferred<Stopped>,
    ) {
      const done: Array<Done> = [];
      const lost = yield* Deferred.make<void>();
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
            LeaseLost: () => lose,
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
              Deferred.succeed(lost, undefined).pipe(Effect.as(undefined)),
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
        }).pipe(Effect.catchTag("StepFailed", (error) => fail(error.message)));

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
          const outcome = yield* runStep(index, previous);
          const call = run.steps[index];

          if (call !== undefined) done.push({ id: call._tag, outcome });

          if (outcome.outcome === "failed") return;

          previous = outcome.findings;
        }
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

      const how = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(beat(first));

          return yield* Effect.raceAll([
            steps.pipe(Effect.as("ended" as const)),
            Deferred.await(lost).pipe(Effect.as("lost" as const)),
            Deferred.await(stop),
          ]);
        }),
      ).pipe(
        // A worker told to stop with this run in hand (SIGTERM) says so while
        // its link is still up, so the run is closed `interrupted` and isn't
        // left to lapse, fail and be healed
        Effect.onInterrupt(() =>
          Deferred.isDone(lost).pipe(
            Effect.flatMap((gone) =>
              gone
                ? Effect.void
                : log
                    .write(
                      run.id,
                      "warn",
                      "The worker is stopping, so this run was interrupted",
                    )
                    .pipe(Effect.andThen(report("interrupted", false))),
            ),
            Effect.timeoutOption("10 seconds"),
            Effect.ignore,
          ),
        ),
      );

      if (how === "lost" || (yield* Deferred.isDone(lost))) {
        yield* log.write(
          run.id,
          "warn",
          "This machine no longer holds the run's lease, so it says nothing more of it",
        );

        return yield* log.close(run.id);
      }

      yield* report(how === "ended" ? undefined : how);
    });

    const start = Effect.fnUntraced(function* (run: Run) {
      const stop = yield* Deferred.make<Stopped>();

      const added = yield* Ref.modify(entries, (all) =>
        all.has(run.id)
          ? ([false, all] as const)
          : ([true, new Map(all).set(run.id, { stop })] as const),
      );

      if (!added) return false;

      yield* execute(run, stop).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.void
            : log.write(run.id, "error", firstLine(Cause.pretty(cause))),
        ),
        Effect.ensuring(
          Ref.update(entries, (all) => {
            const rest = new Map(all);

            rest.delete(run.id);

            return rest;
          }).pipe(Effect.andThen(PubSub.publish(ended, run.id))),
        ),
        Effect.forkIn(scope),
      );

      return true;
    });

    const running = Effect.map(Ref.get(entries), (all) => [...all.keys()]);

    const cancel = Effect.fnUntraced(function* (run: RunId) {
      const entry = (yield* Ref.get(entries)).get(run);

      if (entry === undefined) return yield* new NotRunningHere({ run });

      yield* Deferred.succeed(entry.stop, "cancelled");
    });

    const interruptAll = Effect.gen(function* () {
      for (const entry of (yield* Ref.get(entries)).values())
        yield* Deferred.succeed(entry.stop, "interrupted");
    });

    const idle = Effect.scoped(
      Effect.gen(function* () {
        const sub = yield* PubSub.subscribe(ended);

        while ((yield* Ref.get(entries)).size > 0) yield* PubSub.take(sub);
      }),
    );

    return Executor.of({ start, running, cancel, interruptAll, idle, ended });
  }),
);
