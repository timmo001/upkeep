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
  /** Triage host names that aren't a machine's id or its last word, to the machine id, such as `desktop` to the Omarchy desktop's. */
  hosts: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.NonEmptyString),
  ),
});

export interface TriageConfig extends Schema.Schema.Type<typeof TriageConfig> {}
