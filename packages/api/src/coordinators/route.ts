/**
 * Routing, a pure module: which coordinator a subject belongs to. Named here
 * for the Coordinators part (S2) to implement; it takes everything it needs
 * as values, so routing is deterministic and property-tested.
 *
 * The first match wins, in this order: open work on the subject, a named
 * coordinator, the exact repository, a repository path entry (System
 * Bridge's Core integration, ranked above owner globs), the longest owner
 * glob, the machine, the topic, and otherwise General.
 */
import type { CoordinatorId, RepoSlug, WorkId } from "../ids.ts";
import type { Coordinator, Routed, RouteSubject } from "./Schema.ts";

export interface RouteInput {
  readonly subject: RouteSubject;
  /** Active coordinators only. */
  readonly coordinators: ReadonlyArray<Coordinator>;
  /** Open work on the subject's repository, or the subject's own work. */
  readonly openWork: ReadonlyArray<{
    readonly work: WorkId;
    readonly coordinator: CoordinatorId;
    readonly repos: ReadonlyArray<RepoSlug>;
  }>;
}

export type Route = (input: RouteInput) => Routed;
