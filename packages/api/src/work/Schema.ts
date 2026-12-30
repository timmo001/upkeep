/**
 * The work tree's shapes: Project › Goal › Task, Bug, Feature or Research,
 * each piece of work with only the stages it needs, a Kanban-like state, the
 * flow options its skip boxes set, and links to what it touches. Branch
 * claims stop two pieces of work using one branch.
 */
import { Schema } from "effect";
import {
  CoordinatorId,
  GoalId,
  InboxThreadId,
  Instant,
  MachineId,
  ProjectId,
  RepoSlug,
  RunId,
  SessionId,
  WorkId,
} from "../ids.ts";

export const Kind = Schema.Literals(["task", "bug", "feature", "research"]);

export type Kind = typeof Kind.Type;

export const Stage = Schema.Literals(["research", "spec", "build", "review"]);

export type Stage = typeof Stage.Type;

/** `todo` means it needs him; `stale` on the work marks a conversation to go back to. */
export const State = Schema.Literals([
  "backlog",
  "todo",
  "in-progress",
  "review",
  "done",
]);

export type State = typeof State.Type;

export const Project = Schema.Struct({
  id: ProjectId,
  title: Schema.NonEmptyString,
});

export interface Project extends Schema.Schema.Type<typeof Project> {}

export const Goal = Schema.Struct({
  id: GoalId,
  project: ProjectId,
  title: Schema.NonEmptyString,
});

export interface Goal extends Schema.Schema.Type<typeof Goal> {}

/**
 * The skip boxes, as plan card Decision rows at read-back. The defaults are
 * the full flow: full research, separate agents, a review, push.
 */
export const Flow = Schema.Struct({
  research: Schema.Literals(["full", "light", "none"]),
  agents: Schema.Literals(["separate", "one"]),
  review: Schema.Boolean,
  push: Schema.Literals(["push", "commit-only"]),
});

export interface Flow extends Schema.Schema.Type<typeof Flow> {}

export const defaultFlow: Flow = {
  research: "full",
  agents: "separate",
  review: true,
  push: "push",
};

export const Link = Schema.TaggedUnion({
  PullRequest: { repo: RepoSlug, number: Schema.Int },
  Issue: { repo: RepoSlug, number: Schema.Int },
  Branch: { repo: RepoSlug, branch: Schema.NonEmptyString },
  Thread: { thread: InboxThreadId },
  Session: { session: SessionId },
  Run: { run: RunId },
  Work: {
    work: WorkId,
    relation: Schema.Literals(["related", "blocks", "split-from"]),
  },
  Url: { url: Schema.NonEmptyString, title: Schema.optionalKey(Schema.String) },
});

export type Link = typeof Link.Type;

/** Who wrote a status: the user, or an agent, with its session when it said. */
export const Speaker = Schema.TaggedUnion({
  User: {},
  Agent: { session: Schema.optionalKey(SessionId) },
});

export type Speaker = typeof Speaker.Type;

const Line = Schema.NonEmptyString.check(Schema.isMaxLength(160));

/** The written line: what the work is doing, what comes next, and a date it waits for. */
export const NewStatus = Schema.Struct({
  text: Line,
  next: Schema.optionalKey(Line),
  until: Schema.optionalKey(Instant),
});

export interface NewStatus extends Schema.Schema.Type<typeof NewStatus> {}

export const Status = Schema.Struct({
  ...NewStatus.fields,
  by: Speaker,
  at: Instant,
});

export interface Status extends Schema.Schema.Type<typeof Status> {}

/**
 * Its place in the queue, lowest first. By `user`, or with no `by` on a row
 * only kept above one the user placed, `rank` is among all queued rows. By
 * `coordinator`, it's the order among that coordinator's own.
 */
export const Place = Schema.Struct({
  rank: Schema.Int,
  by: Schema.optionalKey(Schema.Literals(["user", "coordinator"])),
});

export interface Place extends Schema.Schema.Type<typeof Place> {}

/** Where to move work in the queue. */
export const Move = Schema.Union([
  Schema.Struct({ to: Schema.Literal("top") }),
  Schema.Struct({ before: WorkId }),
  Schema.Struct({ after: WorkId }),
]);

export type Move = typeof Move.Type;

export const Work = Schema.Struct({
  id: WorkId,
  goal: Schema.optionalKey(GoalId),
  kind: Kind,
  title: Schema.NonEmptyString,
  body: Schema.String,
  /** Only the stages this work needs, in order. */
  stages: Schema.Array(Stage),
  stage: Schema.optionalKey(Stage),
  state: State,
  stale: Schema.Boolean,
  coordinator: CoordinatorId,
  thread: Schema.optionalKey(InboxThreadId),
  repos: Schema.Array(RepoSlug),
  flow: Flow,
  links: Schema.Array(Link),
  status: Schema.optionalKey(Status),
  place: Schema.optionalKey(Place),
  createdAt: Instant,
  updatedAt: Instant,
  /** When it was set done; absent unless it's done. */
  doneAt: Schema.optionalKey(Instant),
});

export interface Work extends Schema.Schema.Type<typeof Work> {}

/**
 * A branch held by a piece of work, or by a running Shepherd fix. Either
 * stops `workOn` on the branch: the work with `BranchClaimed`, the fix with
 * `ShepherdFixRunning`.
 */
export const BranchClaim = Schema.Struct({
  repo: RepoSlug,
  branch: Schema.NonEmptyString,
  work: Schema.optionalKey(WorkId),
  run: Schema.optionalKey(RunId),
  session: Schema.optionalKey(SessionId),
  since: Instant,
});

export interface BranchClaim extends Schema.Schema.Type<typeof BranchClaim> {}

export const NewWork = Schema.Struct({
  goal: Schema.optionalKey(GoalId),
  kind: Kind,
  title: Schema.NonEmptyString,
  body: Schema.optionalKey(Schema.String),
  stages: Schema.Array(Stage),
  coordinator: CoordinatorId,
  repos: Schema.optionalKey(Schema.Array(RepoSlug)),
  flow: Schema.optionalKey(Flow),
  links: Schema.optionalKey(Schema.Array(Link)),
  /** Only for imported work, which keeps its original time and writes nothing to the Log. */
  at: Schema.optionalKey(Instant),
  /** Only for imported work: the state it was in, in place of `backlog`. */
  state: Schema.optionalKey(State),
  /** Only for imported work: the Inbox thread it was discussed in. */
  thread: Schema.optionalKey(InboxThreadId),
});

export interface NewWork extends Schema.Schema.Type<typeof NewWork> {}

export const WorkPatch = Schema.Struct({
  title: Schema.optionalKey(Schema.NonEmptyString),
  body: Schema.optionalKey(Schema.String),
  goal: Schema.optionalKey(GoalId),
  stages: Schema.optionalKey(Schema.Array(Stage)),
  stage: Schema.optionalKey(Stage),
  state: Schema.optionalKey(State),
  stale: Schema.optionalKey(Schema.Boolean),
  coordinator: Schema.optionalKey(CoordinatorId),
  thread: Schema.optionalKey(InboxThreadId),
  repos: Schema.optionalKey(Schema.Array(RepoSlug)),
  flow: Schema.optionalKey(Flow),
  /** `null` clears the line; setting the work done clears it too. */
  status: Schema.optionalKey(Schema.NullOr(NewStatus)),
  /** Moves `todo` work; `null` takes its place away. An agent orders only its coordinator's work, among itself, and never a row the user placed. */
  place: Schema.optionalKey(Schema.NullOr(Move)),
});

export interface WorkPatch extends Schema.Schema.Type<typeof WorkPatch> {}

export const WorkFilter = Schema.Struct({
  coordinator: Schema.optionalKey(CoordinatorId),
  goal: Schema.optionalKey(GoalId),
  repo: Schema.optionalKey(RepoSlug),
  states: Schema.optionalKey(Schema.Array(State)),
  stale: Schema.optionalKey(Schema.Boolean),
});

export interface WorkFilter extends Schema.Schema.Type<typeof WorkFilter> {}

/** What `workOn` claims: a branch in a repository, for a session. */
export const WorkOn = Schema.Struct({
  work: WorkId,
  repo: RepoSlug,
  branch: Schema.NonEmptyString,
  session: Schema.optionalKey(SessionId),
});

export interface WorkOn extends Schema.Schema.Type<typeof WorkOn> {}

/** A Shepherd fix claiming its branch for the run, from the worker. */
export const ClaimForRun = Schema.Struct({
  repo: RepoSlug,
  branch: Schema.NonEmptyString,
  run: RunId,
  machine: MachineId,
});

export interface ClaimForRun extends Schema.Schema.Type<typeof ClaimForRun> {}

/** Who owns a piece of work, for the session owner chain. */
export const WorkOwner = Schema.Struct({
  work: WorkId,
  coordinator: CoordinatorId,
});

export interface WorkOwner extends Schema.Schema.Type<typeof WorkOwner> {}

export const WorkRef = Schema.Struct({ work: WorkId });

export interface WorkRef extends Schema.Schema.Type<typeof WorkRef> {}

export const NewProject = Schema.Struct({ title: Schema.NonEmptyString });

export interface NewProject extends Schema.Schema.Type<typeof NewProject> {}

export const NewGoal = Schema.Struct({
  project: ProjectId,
  title: Schema.NonEmptyString,
});

export interface NewGoal extends Schema.Schema.Type<typeof NewGoal> {}

export const GoalsOf = Schema.Struct({
  project: Schema.optionalKey(ProjectId),
});

export interface GoalsOf extends Schema.Schema.Type<typeof GoalsOf> {}

export const UpdateWork = Schema.Struct({
  work: WorkId,
  patch: WorkPatch,
  /** The agent session it comes from, set by the plugin and the CLI; absent from the user. */
  session: Schema.optionalKey(SessionId),
});

export interface UpdateWork extends Schema.Schema.Type<typeof UpdateWork> {}

export const Advance = Schema.Struct({
  work: WorkId,
  to: Schema.optionalKey(Stage),
});

export interface Advance extends Schema.Schema.Type<typeof Advance> {}

export const LinkWork = Schema.Struct({ work: WorkId, link: Link });

export interface LinkWork extends Schema.Schema.Type<typeof LinkWork> {}

export const FanOut = Schema.Struct({
  work: WorkId,
  children: Schema.Array(NewWork),
});

export interface FanOut extends Schema.Schema.Type<typeof FanOut> {}

export const BranchRef = Schema.Struct({
  repo: RepoSlug,
  branch: Schema.NonEmptyString,
});

export interface BranchRef extends Schema.Schema.Type<typeof BranchRef> {}

export const RepoFilter = Schema.Struct({ repo: Schema.optionalKey(RepoSlug) });

export interface RepoFilter extends Schema.Schema.Type<typeof RepoFilter> {}

export class WorkNotFound extends Schema.TaggedError<WorkNotFound>()(
  "WorkNotFound",
  { work: WorkId },
) {}

export class GoalNotFound extends Schema.TaggedError<GoalNotFound>()(
  "GoalNotFound",
  { goal: GoalId },
) {}

export class ProjectNotFound extends Schema.TaggedError<ProjectNotFound>()(
  "ProjectNotFound",
  { project: ProjectId },
) {}

/** A stage the work doesn't have, or a move back past one it finished. */
export class StageNotAllowed extends Schema.TaggedError<StageNotAllowed>()(
  "StageNotAllowed",
  { work: WorkId, stage: Stage, stages: Schema.Array(Stage) },
) {}

/** Hard stop: another piece of work holds this branch. */
export class BranchClaimed extends Schema.TaggedError<BranchClaimed>()(
  "BranchClaimed",
  { claim: BranchClaim },
) {}

/** Hard stop: a Shepherd fix is running on this branch. */
export class ShepherdFixRunning extends Schema.TaggedError<ShepherdFixRunning>()(
  "ShepherdFixRunning",
  { repo: RepoSlug, branch: Schema.NonEmptyString, run: RunId },
) {}
