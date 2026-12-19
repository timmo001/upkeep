/**
 * The `drift` step's section of the worker's config (`settings.drift`): how
 * many changed sources one run hands on, and the command that has to pass in
 * a repository, when it uses mise, before a pin move is pushed. W1's
 * `WorkerConfig.section` decodes it, falling back to these defaults when the
 * section is absent.
 */
import { Effect, Schema } from "effect";

export const sectionKey = "drift";

export const DriftConfig = Schema.Struct({
  sourcesPerRun: Schema.Int.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(3)),
  ),
  checkCommand: Schema.NonEmptyString.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("mise run check")),
  ),
});

export interface DriftConfig extends Schema.Schema.Type<typeof DriftConfig> {}
