/**
 * What a worker in a terminal pane runs through: a connector that starts an
 * agent of a kind in a pane of its own, on this machine or another, and
 * lists, reads, prompts and stops it. Herdr is the one there is now, in
 * `Herdr.ts`; `Workers` only knows this interface, so another can take its
 * place. The words every worker shares, its kind and state, live here too.
 */
import { Context, type Effect, Schema } from "effect";

/** The agents a worker can be. Only OpenCode also runs headless. */
export const WorkerKind = Schema.Literals([
  "opencode",
  "pi",
  "claude",
  "codex",
]);

export type WorkerKind = typeof WorkerKind.Type;

/**
 * Where a worker is: `working` on a turn, `blocked` on a question or
 * permission, `idle` or `done` waiting for its next prompt, `unknown` when
 * its connector can't tell, `unreachable` while the machine it runs on isn't
 * connected, and `gone` once it's stopped or closed.
 */
export const WorkerState = Schema.Literals([
  "working",
  "blocked",
  "idle",
  "done",
  "unknown",
  "unreachable",
  "gone",
]);

export type WorkerState = typeof WorkerState.Type;

/** Why a worker couldn't be started, found or driven, in words an agent can act on. */
export class WorkerFailed extends Schema.TaggedError<WorkerFailed>()(
  "WorkerFailed",
  { message: Schema.String },
) {}

/** A pane, by its connector's id or its agent's name, on a machine; null is this one. */
export interface PaneTarget {
  readonly pane: string;
  readonly machine: string | null;
}

/** A worker in a pane as its connector sees it. */
export interface PaneWorker {
  readonly pane: string;
  readonly name: string | null;
  /** Null once no agent runs there any more, or one Upkeep has no kind for. */
  readonly kind: WorkerKind | null;
  readonly machine: string | null;
  /** The agent's own session id, when its connector knows it. */
  readonly session: string | null;
  readonly directory: string | null;
  readonly title: string | null;
  readonly state: WorkerState;
  /** The linked worktree its workspace is open in, if any. */
  readonly worktree: string | null;
}

/** Where a pane worker starts: a new worktree made from a checkout, or a directory as it is. */
export type PanePlace =
  | {
      readonly kind: "worktree";
      readonly checkout: string;
      readonly branch: string;
      readonly base: string;
      readonly path: string;
    }
  | { readonly kind: "directory"; readonly directory: string };

export interface PaneStart {
  readonly kind: WorkerKind;
  /** The agent's name, unique on its machine. */
  readonly name: string;
  readonly prompt: string;
  readonly machine: string | null;
  readonly place: PanePlace;
  readonly title: string;
  readonly args: ReadonlyArray<string>;
}

/** An existing OpenCode session to open in a pane and bring to the front. */
export interface PaneAttach {
  readonly session: string;
  readonly directory: string;
  readonly title: string;
  readonly machine: string | null;
}

export class Panes extends Context.Service<
  Panes,
  {
    /** Open a pane, start the agent in it and type its prompt. */
    readonly start: (
      input: PaneStart,
    ) => Effect.Effect<PaneWorker, WorkerFailed>;
    /** The workers Upkeep started on a machine. */
    readonly list: (
      machine: string | null,
    ) => Effect.Effect<ReadonlyArray<PaneWorker>, WorkerFailed>;
    /** One worker; `gone` when its pane isn't there any more. */
    readonly get: (
      target: PaneTarget,
    ) => Effect.Effect<PaneWorker, WorkerFailed>;
    /** The last `lines` lines of its pane. */
    readonly read: (
      target: PaneTarget,
      lines: number,
    ) => Effect.Effect<string, WorkerFailed>;
    /** Type a prompt into it and submit it. */
    readonly send: (
      target: PaneTarget,
      text: string,
    ) => Effect.Effect<void, WorkerFailed>;
    /** Bring an existing pane worker to the front. */
    readonly focus: (target: PaneTarget) => Effect.Effect<void, WorkerFailed>;
    /**
     * Bring a headless OpenCode session to the front: focus its pane when one
     * is already attached to it, otherwise open a pane running
     * `opencode --session <id>` and focus that.
     */
    readonly attach: (
      input: PaneAttach,
    ) => Effect.Effect<PaneWorker, WorkerFailed>;
    /**
     * Close its pane and the workspace it was started in, and with
     * `removeWorktree` the worktree that workspace is open in.
     */
    readonly stop: (
      target: PaneTarget,
      options: {
        readonly removeWorktree: boolean;
        /** Taken on rather than started by Upkeep, so its name has no `upkeep-` to check. */
        readonly taken?: boolean | undefined;
      },
    ) => Effect.Effect<void, WorkerFailed>;
  }
>()("@upkeep/worker/workers/Panes") {}
