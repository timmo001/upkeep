/**
 * The step registry the executor looks steps up in, and `CurrentRun`, what a
 * step sees of the run it's in. A step is made with `defineStep` and
 * registered with `registerSteps`, which captures the services the steps need
 * once, when the layer is built. The executor hands each call the run's
 * `CurrentRun` value, so a registered step needs nothing further.
 */
import type { MachineId } from "@upkeep/api/ids";
import type { Run } from "@upkeep/api/runs/Schema";
import type {
  BoundCall,
  Finding,
  Step,
  StepContext,
  StepFailed,
  StepId,
  StepOutcome,
} from "@upkeep/api/steps";
import { Context, Effect, Layer, Option } from "effect";

/** What a step sees of the run it's in: its firing, its bindings, and the findings of the step before. */
export class CurrentRun extends Context.Service<
  CurrentRun,
  {
    readonly run: Run;
    readonly step: StepId;
    readonly index: number;
    readonly automation: Run["automation"];
    readonly coordinator: Run["coordinator"];
    readonly machine: MachineId;
    readonly fired: Run["fired"];
    readonly bindings: Run["bindings"];
    readonly hold: boolean;
    /** The findings of the step before; empty for the first step. */
    readonly previous: ReadonlyArray<Finding>;
  }
>()("@upkeep/worker/runtime/Steps/CurrentRun") {}

export type Current = CurrentRun["Service"];

/**
 * Holds a step's write back until every step of the run has gone well, so a
 * run that fails or is cut off reads the same again. Without an executor, as in
 * a step's own tests, it's made at once.
 */
export const OnSuccess = Context.Reference<
  (write: Effect.Effect<void>) => Effect.Effect<void>
>("@upkeep/worker/runtime/Steps/OnSuccess", {
  defaultValue: () => (write) => write,
});

/** A registered step: the same `check` and `act`, taking any bound call and the run it's in, and needing nothing else. */
export interface Registered {
  readonly id: StepId;
  readonly check: (
    input: BoundCall,
    context: StepContext,
    current: Current,
  ) => Effect.Effect<ReadonlyArray<Finding>, StepFailed>;
  readonly act: (
    findings: ReadonlyArray<Finding>,
    input: BoundCall,
    context: StepContext,
    current: Current,
  ) => Effect.Effect<StepOutcome, StepFailed>;
}

export class StepRegistry extends Context.Service<
  StepRegistry,
  {
    readonly find: (id: StepId) => Option.Option<Registered>;
    /** The ids this registry holds. */
    readonly ids: ReadonlyArray<StepId>;
  }
>()("@upkeep/worker/runtime/Steps/StepRegistry") {
  /** A worker that knows no steps: every run on it fails with "This worker has no <id> step". */
  static readonly layerEmpty = Layer.succeed(
    StepRegistry,
    StepRegistry.of({ find: () => Option.none(), ids: [] }),
  );
}

/** Every step, one per id: the union keeps each step's input matched to its id. */
export type AnyStep<R> = { [Id in StepId]: Step<Id, R> }[StepId];

/**
 * Whether the step is the one this call is for. The wider parameter lets the
 * predicate narrow a union of steps to one that takes any bound call.
 */
const takes = <R>(
  step: Step<StepId, R> | AnyStep<R>,
  call: BoundCall,
): step is Step<StepId, R> => step.id === call._tag;

const register = <R>(
  step: AnyStep<R>,
  captured: Context.Context<Exclude<R, CurrentRun>>,
): Registered => {
  const wrong = (call: BoundCall) =>
    Effect.die(new Error(`${step.id} was given a ${call._tag} input`));

  return {
    id: step.id,
    check: (input, context, current) =>
      takes(step, input)
        ? step
            .check(input, context)
            .pipe(
              Effect.provideService(CurrentRun, current),
              Effect.provide(captured),
            )
        : wrong(input),
    act: (findings, input, context, current) =>
      takes(step, input)
        ? step
            .act(findings, input, context)
            .pipe(
              Effect.provideService(CurrentRun, current),
              Effect.provide(captured),
            )
        : wrong(input),
  };
};

/**
 * A registry of these steps. The layer needs whatever the steps need beyond
 * `CurrentRun`, and builds once: the executor then runs them with nothing
 * further.
 */
export const registerSteps = <R>(steps: ReadonlyArray<AnyStep<R>>) =>
  Layer.effect(
    StepRegistry,
    Effect.gen(function* () {
      const captured = yield* Effect.context<Exclude<R, CurrentRun>>();

      const byId = new Map<StepId, Registered>(
        steps.map((step) => [step.id, register(step, captured)]),
      );

      return StepRegistry.of({
        find: (id) => Option.fromNullishOr(byId.get(id)),
        ids: [...byId.keys()],
      });
    }),
  );
