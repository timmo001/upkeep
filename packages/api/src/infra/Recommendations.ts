/**
 * What model-check recommends, kept as one record in the server's settings
 * and shown read-only under Settings > Models: per role, how the models in
 * its lists and the best few outside them score on that role's tasks, with
 * each source's date and when it was last checked. It never changes a list;
 * Apply, in the dashboard, is the only thing that does, and it's the user's.
 */
import { Schema } from "effect";
import { Instant } from "../ids.ts";
import { Profile, Role } from "../sessions/Schema.ts";

/** What a model is scored on; each role maps to some of these. */
export const Task = Schema.Literals([
  "coding",
  "long-agentic",
  "research",
  "reasoning",
]);

export type Task = typeof Task.Type;

export const SourceId = Schema.Literals([
  "livebench",
  "frontiercode",
  "arena-agent",
  "arena-webdev",
]);

export type SourceId = typeof SourceId.Type;

/** A ranking the figures came from, with when its data is from and when it was last read. */
export const Source = Schema.Struct({
  id: SourceId,
  label: Schema.NonEmptyString,
  url: Schema.NonEmptyString,
  /** The date the source gives its data, such as LiveBench's release or Arena's publish date. */
  date: Schema.optionalKey(Schema.NonEmptyString),
  checkedAt: Instant,
  /** Why the last read failed; the figures stay those of `date` until one works. */
  error: Schema.optionalKey(Schema.String),
});

export interface Source extends Schema.Schema.Type<typeof Source> {}

/** One model's figure on one task from one source, and where it stands among the source's models. */
export const Score = Schema.Struct({
  task: Task,
  source: SourceId,
  value: Schema.Finite,
  rank: Schema.Int,
  of: Schema.Int,
  /** What the figure is for, such as the effort an Arena row was for. */
  detail: Schema.optionalKey(Schema.String),
});

export interface Score extends Schema.Schema.Type<typeof Score> {}

/** A model as the rankings name it, with every OpenCode model that serves it. */
export const Ranked = Schema.Struct({
  name: Schema.NonEmptyString,
  models: Schema.NonEmptyArray(Profile),
  /** The models of `models` that are in one of the role's lists. */
  listed: Schema.Array(Profile),
  scores: Schema.Array(Score),
  /** The smallest context window among `models`, in tokens. */
  context: Schema.optionalKey(Schema.Int),
  /** Set when a model in a list is retired or not served. */
  problem: Schema.optionalKey(Schema.Literals(["retired", "not-served"])),
});

export interface Ranked extends Schema.Schema.Type<typeof Ranked> {}

export const RoleRecommendation = Schema.Struct({
  role: Role,
  tasks: Schema.Array(Task),
  /** Said plainly when the role has no ranking of its own and another task stands in. */
  note: Schema.optionalKey(Schema.NonEmptyString),
  /** The models in this role's lists, in the order of their scores. */
  listed: Schema.Array(Ranked),
  /** The best few the lists don't have, in the order of their scores. */
  others: Schema.Array(Ranked),
});

export interface RoleRecommendation extends Schema.Schema.Type<
  typeof RoleRecommendation
> {}

/** A name a ranking gave that the table in code doesn't know, among its top. */
export const Unmapped = Schema.Struct({
  source: SourceId,
  name: Schema.NonEmptyString,
  rank: Schema.Int,
});

export interface Unmapped extends Schema.Schema.Type<typeof Unmapped> {}

export const Recommendations = Schema.Struct({
  /** When model-check last wrote this; absent until it has. */
  checkedAt: Schema.optionalKey(Instant),
  sources: Schema.Array(Source),
  roles: Schema.Array(RoleRecommendation),
  unmapped: Schema.Array(Unmapped),
});

export interface Recommendations extends Schema.Schema.Type<
  typeof Recommendations
> {}

/** What `recommendations()` answers until model-check has written one. */
export const emptyRecommendations: Recommendations = {
  sources: [],
  roles: [],
  unmapped: [],
};
