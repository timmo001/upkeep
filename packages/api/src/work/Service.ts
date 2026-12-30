/**
 * The Work service: the one work tree. It owns projects, goals and work, their
 * stages, states, flow options and links, and branch claims. `workOn` is the
 * collision check every coordinator runs before starting, with two hard
 * stops: a branch another piece of work holds, and a Shepherd fix running on
 * it. The server implements it in `server/src/work/`.
 */
import { Context, type Effect, type Stream } from "effect";
import type { CoordinatorId } from "../ids.ts";
import type { SearchQuery } from "../search.ts";
import type {
  Advance,
  BranchClaim,
  BranchClaimed,
  BranchRef,
  ClaimForRun,
  FanOut,
  Goal,
  GoalNotFound,
  GoalsOf,
  LinkWork,
  NewGoal,
  NewProject,
  NewWork,
  Project,
  ProjectNotFound,
  RepoFilter,
  ShepherdFixRunning,
  StageNotAllowed,
  UpdateWork,
  Work,
  WorkFilter,
  WorkNotFound,
  WorkOn,
  WorkOwner,
  WorkRef,
} from "./Schema.ts";

/** Who is changing work: the user, or an agent, which orders only the queue of the coordinator it is. */
export type Editor =
  "user" | { readonly coordinator: CoordinatorId | undefined };

export interface Interface {
  readonly projects: () => Effect.Effect<ReadonlyArray<Project>>;
  readonly createProject: (input: NewProject) => Effect.Effect<Project>;
  readonly goals: (
    input: GoalsOf,
  ) => Effect.Effect<ReadonlyArray<Goal>, ProjectNotFound>;
  readonly createGoal: (input: NewGoal) => Effect.Effect<Goal, ProjectNotFound>;
  readonly get: (input: WorkRef) => Effect.Effect<Work, WorkNotFound>;
  readonly list: (input: WorkFilter) => Effect.Effect<ReadonlyArray<Work>>;
  readonly create: (
    input: NewWork,
  ) => Effect.Effect<Work, GoalNotFound | StageNotAllowed>;
  readonly update: (
    input: UpdateWork,
    editor?: Editor,
  ) => Effect.Effect<Work, WorkNotFound | GoalNotFound | StageNotAllowed>;
  /** Moves to the next stage the work has, or to `review` past the last. */
  readonly advance: (
    input: Advance,
  ) => Effect.Effect<Work, WorkNotFound | StageNotAllowed>;
  readonly link: (input: LinkWork) => Effect.Effect<Work, WorkNotFound>;
  readonly unlink: (input: LinkWork) => Effect.Effect<Work, WorkNotFound>;
  /** Splits work into children linked `split-from` it, under the same coordinator. */
  readonly fanOut: (
    input: FanOut,
  ) => Effect.Effect<
    ReadonlyArray<Work>,
    WorkNotFound | GoalNotFound | StageNotAllowed
  >;
  /** Claims the branch for the work, failing on either hard stop. */
  readonly workOn: (
    input: WorkOn,
  ) => Effect.Effect<
    BranchClaim,
    WorkNotFound | BranchClaimed | ShepherdFixRunning
  >;
  readonly release: (input: BranchRef) => Effect.Effect<void>;
  readonly claims: (
    input: RepoFilter,
  ) => Effect.Effect<ReadonlyArray<BranchClaim>>;
  readonly ownerOf: (input: WorkRef) => Effect.Effect<WorkOwner, WorkNotFound>;
  /**
   * Claims a branch for a running Shepherd fix, from the worker. Work that
   * holds the branch fails it with `BranchClaimed`; while the run holds it,
   * `workOn` fails with `ShepherdFixRunning`. `release` frees it.
   */
  readonly claimForRun: (
    input: ClaimForRun,
  ) => Effect.Effect<BranchClaim, BranchClaimed>;
  /** Work whose title or body matches, newest first. */
  readonly search: (input: SearchQuery) => Effect.Effect<ReadonlyArray<Work>>;
  /** Every created or changed piece of work, from an in-process pubsub. */
  readonly changes: () => Stream.Stream<Work>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/work/Service",
) {}
