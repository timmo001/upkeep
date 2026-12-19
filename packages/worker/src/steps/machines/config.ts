/**
 * The `machine-stages` step's section of the worker's config
 * (`settings.machines`): the command that runs a stage, when `dot up` isn't
 * on `PATH` or runs some other way, such as over SSH. `{stage}` and
 * `{machine}` are replaced in each part. W1's `WorkerConfig.section` decodes
 * it; absent, the step runs `dot up <stage> --json`.
 */
import { Schema } from "effect";

export const sectionKey = "machines";

export const MachinesConfig = Schema.Struct({
  command: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString)),
});

export interface MachinesConfig extends Schema.Schema.Type<
  typeof MachinesConfig
> {}
