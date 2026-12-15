/**
 * What a worker and the answers about it look like, apart from `Workers`
 * itself, so `Remote` can carry them between machines without loading
 * everything a worker runs on.
 */
import { Schema } from "effect";
import { WorkerKind, WorkerState } from "./Panes";

/** How a headless worker's last turn ended, as OpenCode records it. */
export const SessionOutcome = Schema.Literals([
  "succeeded",
  "failed",
  "interrupted",
]);

export type SessionOutcome = typeof SessionOutcome.Type;

export const Worker = Schema.Struct({
  mode: Schema.Literals(["headless", "pane"]),
  /** Null for a pane whose agent has quit, or one Upkeep has no kind for. */
  kind: Schema.NullOr(WorkerKind),
  /** The OpenCode session, or the pane agent's own session where known. */
  session: Schema.NullOr(Schema.String),
  pane: Schema.NullOr(Schema.String),
  /** The pane agent's name, `upkeep-<id>`. */
  name: Schema.NullOr(Schema.String),
  /**
   * The machine it runs on, or null for this one: a pane's by its label in
   * the pane connector, a headless one's by its Upkeep worker's name.
   */
  machine: Schema.NullOr(Schema.String),
  directory: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  state: WorkerState,
});

export interface Worker extends Schema.Schema.Type<typeof Worker> {}

export const StartInput = Schema.Struct({
  kind: WorkerKind,
  prompt: Schema.String.check(Schema.isMinLength(1)),
  /** In a pane rather than headless. */
  pane: Schema.optionalKey(Schema.Boolean),
  /** `owner/name`, to work in a new worktree of its checkout here. */
  repo: Schema.optionalKey(Schema.String),
  /** An absolute path to work in as it is, with no worktree. */
  directory: Schema.optionalKey(Schema.String),
  /** The new worktree's branch, `upkeep/worker-<id>` by default. */
  branch: Schema.optionalKey(Schema.String),
  /**
   * Where it starts, over the session's machine order: a headless one on the
   * machine whose Upkeep worker has this name, a pane on the connector's
   * machine with this label.
   */
  machine: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  /** A headless worker's model, as `provider/model`. */
  model: Schema.optionalKey(Schema.String),
  variant: Schema.optionalKey(Schema.String),
  /** More arguments for a pane agent's command. */
  args: Schema.optionalKey(Schema.Array(Schema.String)),
});

export interface StartInput extends Schema.Schema.Type<typeof StartInput> {}

/** One swarm worker next to the others: its state and last words, and what it did in its worktree. */
export const Inspection = Schema.Struct({
  worker: Worker,
  /** Whether it works in a worktree Upkeep made for a worker, the only kind a swarm stops and removes. */
  ours: Schema.Boolean,
  text: Schema.String,
  branch: Schema.NullOr(Schema.String),
  /** Uncommitted changes, as `git status --porcelain` lines. */
  changes: Schema.Array(Schema.String),
  /** Its commits no remote has, newest first, one line each. */
  commits: Schema.Array(Schema.String),
  /** `git diff --stat` of everything it changed since it branched. */
  diff: Schema.String,
});

export interface Inspection extends Schema.Schema.Type<typeof Inspection> {}

export const StopResult = Schema.Struct({
  worker: Worker,
  /** What became of its worktree: removed, kept, or none to speak of. */
  worktree: Schema.Literals(["removed", "kept", "none"]),
  /** Why a worktree was kept, when it was. */
  note: Schema.NullOr(Schema.String),
});

export interface StopResult extends Schema.Schema.Type<typeof StopResult> {}
