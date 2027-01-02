/**
 * The `deps` step's section of the worker's config (`settings.deps`): for
 * each repository the commands that check an update, that regenerate
 * committed files, and that make up its regression check, and how long each
 * may run. `bump`, `sync` and `stalled-updates` read the same shapes from
 * their own sections. Which repositories it applies updates in isn't set
 * here: a repository opts in by turning Renovate off in its own config.
 */
import { Effect, Schema } from "effect";

export const sectionKey = "deps";

/** A repository's commands, by repository name. */
const ByRepo = <S extends Schema.Constraint>(value: S) =>
  Schema.Record(Schema.String, value);

export const Commands = Schema.Array(Schema.NonEmptyString);

export const Regression = Schema.Struct({
  commands: Schema.optionalKey(Commands),
});

export type Regression = typeof Regression.Type;

const none = Effect.succeed({});

/** What a step reads of a repository's setup: its checks, generated files and regression opt-in. */
export const RepoCommands = {
  /** The commands that check a change, else `mise run --force check` where the repository has that task. */
  checks: ByRepo(Commands).pipe(Schema.withDecodingDefaultKey(none)),
  /** The commands that rebuild files committed from the dependencies, run before the checks. */
  generate: ByRepo(Commands).pipe(Schema.withDecodingDefaultKey(none)),
  /** A repository's regression check: its commands, or none to leave a needed one to an agent. */
  regression: ByRepo(Regression).pipe(Schema.withDecodingDefaultKey(none)),
  /** The minutes each of a repository's generate and check commands may run, where 30 isn't enough. */
  timeLimitMinutes: ByRepo(Schema.Finite.check(Schema.isGreaterThan(0))).pipe(
    Schema.withDecodingDefaultKey(none),
  ),
};

export const RepoSettings = Schema.Struct(RepoCommands);

export interface RepoSettings extends Schema.Schema.Type<typeof RepoSettings> {}

export const DepsConfig = Schema.Struct(RepoCommands);

export interface DepsConfig extends Schema.Schema.Type<typeof DepsConfig> {}
