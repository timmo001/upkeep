/**
 * The `triage` step's section of the worker's config (`settings.triage`):
 * the triage server's address and an admin token that can read its issues.
 * Without both the step finds nothing, with a line in the run log. W1's
 * `WorkerConfig.section` decodes it.
 */
import { Schema } from "effect";

export const sectionKey = "triage";

export const TriageConfig = Schema.Struct({
  url: Schema.optionalKey(Schema.NonEmptyString),
  token: Schema.optionalKey(Schema.RedactedFromValue(Schema.NonEmptyString)),
});

export interface TriageConfig extends Schema.Schema.Type<typeof TriageConfig> {}
