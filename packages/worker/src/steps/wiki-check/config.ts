/**
 * The `wiki-check` step's section of the worker's config (`settings.wiki-check`):
 * how long an entry stays verified, how many a run checks, and how long work
 * in progress may go without a log entry before it counts as stale. W1's
 * `WorkerConfig.section` decodes it, falling back to these defaults.
 */
import { Effect, Schema } from "effect";

export const sectionKey = "wiki-check";

const positive = Schema.Int.check(Schema.isGreaterThan(0));

export const WikiCheckConfig = Schema.Struct({
  staleDays: positive.pipe(Schema.withDecodingDefaultKey(Effect.succeed(30))),
  perRun: positive.pipe(Schema.withDecodingDefaultKey(Effect.succeed(10))),
  staleWorkDays: positive.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(14)),
  ),
});

export interface WikiCheckConfig extends Schema.Schema.Type<
  typeof WikiCheckConfig
> {}
