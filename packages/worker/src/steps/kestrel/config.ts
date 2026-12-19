/**
 * The `kestrel-health` step's section of the worker's config
 * (`settings.kestrel`): Kestrel's address and a token that can read its API,
 * and the thresholds a problem has to pass. Without an address and token the
 * step finds nothing, with a line in the run log. W1's `WorkerConfig.section`
 * decodes it, falling back to these defaults.
 */
import { Effect, Schema } from "effect";

export const sectionKey = "kestrel";

const positive = Schema.Finite.check(Schema.isGreaterThan(0));

export const KestrelConfig = Schema.Struct({
  url: Schema.optionalKey(Schema.NonEmptyString),
  token: Schema.optionalKey(Schema.RedactedFromValue(Schema.NonEmptyString)),
  clockSkewSeconds: positive.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(30)),
  ),
  minFreePercent: positive.pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(10)),
  ),
  gapMinutes: positive.pipe(Schema.withDecodingDefaultKey(Effect.succeed(15))),
});

export interface KestrelConfig extends Schema.Schema.Type<
  typeof KestrelConfig
> {}
