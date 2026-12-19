/**
 * The `hass-scan` step's section of the worker's config (`settings.hass-scan`):
 * the scans to run, the static code, pattern, bucket and metric scans, file
 * checks, dependency analyses and GitHub searches that `pre-rebuild`'s report
 * settings held. The input's `sections` picks some of them by id. W1's
 * `WorkerConfig.section` decodes it; without sections there's nothing to scan.
 */
import { Effect, Schema } from "effect";
import { Section } from "./sections.ts";

export const sectionKey = "hass-scan";

export const HassConfig = Schema.Struct({
  sections: Schema.Array(Section).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
});

export interface HassConfig extends Schema.Schema.Type<typeof HassConfig> {}
