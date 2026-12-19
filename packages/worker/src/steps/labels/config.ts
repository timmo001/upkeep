/**
 * The `labels` step's section of the worker's config (`settings.labels`):
 * which repository holds groundwork's conventions, and where in it the
 * manifest's CLI lives. W1's `WorkerConfig.section` decodes it, falling back
 * to these defaults when the section is absent.
 */
import { RepoSlug } from "@upkeep/api/ids";
import { Effect, Schema } from "effect";

export const sectionKey = "labels";

export const LabelsConfig = Schema.Struct({
  manifestRepo: RepoSlug.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("timmo001/groundwork")),
  ),
  manifestPath: Schema.String.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("packages/conventions")),
  ),
});

export interface LabelsConfig extends Schema.Schema.Type<typeof LabelsConfig> {}
