/**
 * The `skills` step's section of the worker's config (`settings.skills`):
 * the shared skills repository whose `skill-maintenance` it builds and runs.
 */
import { RepoSlug } from "@upkeep/api/ids";
import { Effect, Schema } from "effect";

export const sectionKey = "skills";

export const SkillsConfig = Schema.Struct({
  repo: RepoSlug.pipe(
    Schema.withDecodingDefaultKey(
      Effect.succeed(RepoSlug.make("timmo001/skills")),
    ),
  ),
});

export interface SkillsConfig extends Schema.Schema.Type<typeof SkillsConfig> {}
