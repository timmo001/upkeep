/**
 * The hooks that break the cycles between Automations and its neighbours:
 * Runs needs Automations (definitions, the switch) and Automations needs
 * Runs for Try it and each automation's last and next run; saving needs the
 * Wiki, which needs Automations to reload; and Runs asks GitHub, which needs
 * Runs, whether Shepherd's sweep has anything to do out of work time. So
 * neither side is a dependency of the other's layer: this is a registry with
 * no dependencies that Runs (S7), the Wiki (S10) and GitHub fill in when
 * their layers build. Until then Try it dies, `times` is empty, saving fails
 * with why and it isn't known whether a pull request is set to any hours.
 */
import type { AutomationId } from "@upkeep/api/ids";
import type {
  AutomationNotFound,
  Save,
  TryIt,
} from "@upkeep/api/automations/Schema";
import { SaveFailed } from "@upkeep/api/automations/Schema";
import type { Queued } from "@upkeep/api/runs/Schema";
import { Context, type DateTime, Effect, Layer, Option, Ref } from "effect";

interface Times {
  readonly lastRun?: DateTime.Utc;
  readonly nextRun?: DateTime.Utc;
}

interface RunsImpl {
  readonly tryIt: (input: TryIt) => Effect.Effect<Queued, AutomationNotFound>;
  readonly times: (automation: AutomationId) => Effect.Effect<Times>;
  /** Decides an automation's deferred runs again, after a save changed its definition. */
  readonly reevaluate: (automation: AutomationId) => Effect.Effect<void>;
}

interface WikiImpl {
  /** Writes one file as his own change and lands it; fails with why. */
  readonly write: (input: Save) => Effect.Effect<void, SaveFailed>;
}

interface GitHubImpl {
  /** Whether Shepherd looks after a pull request at any hour. */
  readonly shepherdsAnyHours: Effect.Effect<boolean>;
}

export class AutomationHooks extends Context.Service<
  AutomationHooks,
  {
    readonly registerRuns: (impl: RunsImpl) => Effect.Effect<void>;
    readonly registerWiki: (impl: WikiImpl) => Effect.Effect<void>;
    readonly registerGitHub: (impl: GitHubImpl) => Effect.Effect<void>;
    /** None until GitHub has registered, so it isn't known yet. */
    readonly shepherdsAnyHours: Effect.Effect<Option.Option<boolean>>;
    readonly tryIt: (input: TryIt) => Effect.Effect<Queued, AutomationNotFound>;
    readonly times: (automation: AutomationId) => Effect.Effect<Times>;
    readonly reevaluate: (automation: AutomationId) => Effect.Effect<void>;
    readonly write: (input: Save) => Effect.Effect<void, SaveFailed>;
  }
>()("@upkeep/server/automations/Hooks") {}

export const layer: Layer.Layer<AutomationHooks> = Layer.effect(
  AutomationHooks,
  Effect.gen(function* () {
    const runs = yield* Ref.make<RunsImpl | undefined>(undefined);
    const wiki = yield* Ref.make<WikiImpl | undefined>(undefined);
    const github = yield* Ref.make<GitHubImpl | undefined>(undefined);

    const shepherdsAnyHours = Effect.gen(function* () {
      const impl = yield* Ref.get(github);

      return impl === undefined
        ? Option.none<boolean>()
        : Option.some(yield* impl.shepherdsAnyHours);
    });

    const tryIt = Effect.fn("AutomationHooks.tryIt")(function* (input: TryIt) {
      const impl = yield* Ref.get(runs);

      if (impl === undefined) return yield* Effect.die("Runs isn't running");

      return yield* impl.tryIt(input);
    });

    const times = Effect.fn("AutomationHooks.times")(function* (
      automation: AutomationId,
    ) {
      const impl = yield* Ref.get(runs);

      return impl === undefined ? {} : yield* impl.times(automation);
    });

    const reevaluate = Effect.fn("AutomationHooks.reevaluate")(function* (
      automation: AutomationId,
    ) {
      const impl = yield* Ref.get(runs);

      if (impl !== undefined) yield* impl.reevaluate(automation);
    });

    const write = Effect.fn("AutomationHooks.write")(function* (input: Save) {
      const impl = yield* Ref.get(wiki);

      if (impl === undefined)
        return yield* new SaveFailed({
          path: input.path,
          message: "The wiki isn't running",
        });

      return yield* impl.write(input);
    });

    return AutomationHooks.of({
      registerRuns: (impl) => Ref.set(runs, impl),
      registerWiki: (impl) => Ref.set(wiki, impl),
      registerGitHub: (impl) => Ref.set(github, impl),
      shepherdsAnyHours,
      tryIt,
      times,
      reevaluate,
      write,
    });
  }),
);
