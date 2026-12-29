import { Schema } from "effect";
import { Instant, RepoSlug, RunId, Sha } from "../ids.ts";

const oneLine = Schema.NonEmptyString.check(
  Schema.isPattern(/^[^\r\n]+$/),
  Schema.isMaxLength(200),
);

const pushed = {
  repo: RepoSlug,
  branch: Schema.NonEmptyString,
  /** The last commit of the push. */
  commit: Sha,
  /** The first commit of the push, when it had more than one. */
  first: Schema.optionalKey(Sha),
};

/** Whether it changes how something looks or works, so it was shown in a thread of its own as it landed. */
const visible = Schema.optionalKey(Schema.Boolean);

/** A small fix a session pushed itself. */
export const Add = Schema.Struct({
  ...pushed,
  line: oneLine,
  visible,
}).annotate({
  description:
    "Add a small fix or piece of upkeep you pushed to the Daily summary: owner/name, the branch, the full sha of the last commit (and `first`, the first one, when you pushed more than one) and one line saying what changed in plain words. Not for work that was asked for. A change to how something looks or works is never only in the summary: show it first in a thread of its own, as a walkthrough with nothing to approve, then add it with `visible` so its line is marked. Adding the same commit again changes nothing but its line and that mark",
});

export interface Add extends Schema.Schema.Type<typeof Add> {}

/** Whose a push was: only one made without the user's say is news to them. */
export const Whose = Schema.Literals(["automatic", "approved", "rewrite"]);

export type Whose = typeof Whose.Type;

/** A push a run made, recorded by its worker as it lands. */
export const Landed = Schema.Struct({
  ...pushed,
  run: RunId,
  whose: Whose,
  /** It only brought the branch up to date with its base. */
  updated: Schema.optionalKey(Schema.Boolean),
  /** Set once its own thread has shown it: the same push recorded again keeps it. */
  visible,
});

export interface Landed extends Schema.Schema.Type<typeof Landed> {}

/** One push the Daily summary covers. */
export const Push = Schema.Struct({
  ...pushed,
  /** Missing only when a webhook's ref named none. */
  branch: Schema.optionalKey(Schema.NonEmptyString),
  run: Schema.optionalKey(RunId),
  automation: Schema.optionalKey(Schema.NonEmptyString),
  line: Schema.optionalKey(oneLine),
  visible,
  /** Missing when only a webhook or a session's own line told of it. */
  whose: Schema.optionalKey(Whose),
  updated: Schema.optionalKey(Schema.Boolean),
  at: Instant,
});

export interface Push extends Schema.Schema.Type<typeof Push> {}

export const Since = Schema.Struct({ since: Instant });

export interface Since extends Schema.Schema.Type<typeof Since> {}

export const Pushed = Schema.Struct({
  until: Instant,
  /** The date of `until` in the server's time zone, as `YYYY-MM-DD`. */
  day: Schema.String,
  /** The dashboard's address, empty when it isn't set. */
  publicUrl: Schema.String,
  pushes: Schema.Array(Push),
});

export interface Pushed extends Schema.Schema.Type<typeof Pushed> {}
