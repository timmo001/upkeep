/**
 * The `ci` step's section of the worker's config (`settings.ci`): the command
 * that runs a repository's checks at the failing commit, and per repository
 * where it differs. W1's `WorkerConfig.section` decodes it, falling back to
 * these defaults when the section is absent.
 */
import { RepoSlug } from "@upkeep/api/ids";
import { Effect, Schema } from "effect";

export const sectionKey = "ci";

export const CiConfig = Schema.Struct({
  command: Schema.NonEmptyString.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("mise run check")),
  ),
  repos: Schema.Record(
    RepoSlug,
    Schema.Struct({ command: Schema.NonEmptyString }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
});

export interface CiConfig extends Schema.Schema.Type<typeof CiConfig> {}
