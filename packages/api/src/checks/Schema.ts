/**
 * The checks' shapes: test, lint and suite runs reported by whoever ran them,
 * so a suite that just passed isn't run again. A full suite counts as fresh
 * for 24 hours at the same inputs, a fast one for the session, and a CI pass
 * on the same commit counts for the names `ciChecks` lists under its
 * workflow. Failures are never skipped.
 */
import { Schema } from "effect";
import { CheckId, Instant, RepoSlug, RunId, SessionId, Sha } from "../ids.ts";

export const CheckKind = Schema.Literals([
  "test",
  "lint",
  "typecheck",
  "suite",
  "build",
]);

export type CheckKind = typeof CheckKind.Type;

export const Speed = Schema.Literals(["fast", "full"]);

export type Speed = typeof Speed.Type;

/** What the tool schema tells callers `inputs` is: one hash string, not a list. */
const Inputs = Schema.NonEmptyString.annotate({
  description:
    "One hash string (not a list) of what the check read beyond the commit: lockfile, tool versions, dirty files.",
});

export const Ran = Schema.TaggedUnion({
  Session: { session: SessionId },
  Run: { run: RunId },
  Ci: { url: Schema.NonEmptyString },
});

export type Ran = typeof Ran.Type;

export const Check = Schema.Struct({
  id: CheckId,
  repo: RepoSlug,
  commit: Sha,
  /** The command, such as `mise run test` or `mise run test:tear:dashboard Chat`. */
  name: Schema.NonEmptyString,
  kind: CheckKind,
  speed: Speed,
  /** A hash of what the check read beyond the commit: lockfile, tool versions, dirty files. */
  inputs: Inputs,
  ran: Ran,
  state: Schema.Literals(["running", "passed", "failed"]),
  summary: Schema.String,
  startedAt: Instant,
  endedAt: Schema.optionalKey(Instant),
});

export interface Check extends Schema.Schema.Type<typeof Check> {}

export const StartCheck = Schema.Struct({
  /** Repeating a key returns the check already started for it. */
  key: Schema.NonEmptyString,
  repo: RepoSlug,
  commit: Sha,
  name: Schema.NonEmptyString,
  kind: CheckKind,
  speed: Speed,
  inputs: Inputs,
  ran: Ran,
});

export interface StartCheck extends Schema.Schema.Type<typeof StartCheck> {}

export const FinishCheck = Schema.Struct({
  check: CheckId,
  passed: Schema.Boolean,
  summary: Schema.String,
});

export interface FinishCheck extends Schema.Schema.Type<typeof FinishCheck> {}

/** Asks whether running this check again would tell anything new. */
export const FreshQuery = Schema.Struct({
  repo: RepoSlug,
  commit: Sha,
  name: Schema.NonEmptyString,
  speed: Speed,
  inputs: Inputs,
  session: Schema.optionalKey(SessionId),
});

export interface FreshQuery extends Schema.Schema.Type<typeof FreshQuery> {}

export const Freshness = Schema.TaggedUnion({
  Fresh: { check: Check },
  Stale: {
    reason: Schema.Literals([
      "never-ran",
      "failed",
      "older-than-24h",
      "other-session",
      "inputs-changed",
    ]),
  },
});

export type Freshness = typeof Freshness.Type;

export const CheckFilter = Schema.Struct({
  repo: Schema.optionalKey(RepoSlug),
  commit: Schema.optionalKey(Sha),
  states: Schema.optionalKey(
    Schema.Array(Schema.Literals(["running", "passed", "failed"])),
  ),
  limit: Schema.Int,
});

export interface CheckFilter extends Schema.Schema.Type<typeof CheckFilter> {}

export class CheckNotFound extends Schema.TaggedError<CheckNotFound>()(
  "CheckNotFound",
  { check: CheckId },
) {}
