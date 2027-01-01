/**
 * The Work service's RPC group, and `layerRemote`, the service answered by
 * the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { Authenticated } from "../auth.ts";
import { CoordinatorId } from "../ids.ts";
import { call, stream } from "../remote.ts";
import { SearchQuery } from "../search.ts";
import { Counts, Queue, Service as QueueService } from "./Queue.ts";
import {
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
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("work.projects", { success: Schema.Array(Project) }),
  Rpc.make("work.createProject", { payload: NewProject, success: Project }),
  Rpc.make("work.goals", {
    payload: GoalsOf,
    success: Schema.Array(Goal),
    error: ProjectNotFound,
  }),
  Rpc.make("work.createGoal", {
    payload: NewGoal,
    success: Goal,
    error: ProjectNotFound,
  }),
  Rpc.make("work.get", {
    payload: WorkRef,
    success: Work,
    error: WorkNotFound,
  }),
  Rpc.make("work.list", { payload: WorkFilter, success: Schema.Array(Work) }),
  Rpc.make("work.create", {
    payload: NewWork,
    success: Work,
    error: Schema.Union([GoalNotFound, StageNotAllowed]),
  }),
  Rpc.make("work.update", {
    payload: UpdateWork,
    success: Work,
    error: Schema.Union([WorkNotFound, GoalNotFound, StageNotAllowed]),
  }),
  Rpc.make("work.advance", {
    payload: Advance,
    success: Work,
    error: Schema.Union([WorkNotFound, StageNotAllowed]),
  }),
  Rpc.make("work.link", {
    payload: LinkWork,
    success: Work,
    error: WorkNotFound,
  }),
  Rpc.make("work.unlink", {
    payload: LinkWork,
    success: Work,
    error: WorkNotFound,
  }),
  Rpc.make("work.fanOut", {
    payload: FanOut,
    success: Schema.Array(Work),
    error: Schema.Union([WorkNotFound, GoalNotFound, StageNotAllowed]),
  }),
  Rpc.make("work.workOn", {
    payload: WorkOn,
    success: BranchClaim,
    error: Schema.Union([WorkNotFound, BranchClaimed, ShepherdFixRunning]),
  }),
  Rpc.make("work.release", { payload: BranchRef }),
  Rpc.make("work.claims", {
    payload: RepoFilter,
    success: Schema.Array(BranchClaim),
  }),
  Rpc.make("work.ownerOf", {
    payload: WorkRef,
    success: WorkOwner,
    error: WorkNotFound,
  }),
  Rpc.make("work.claimForRun", {
    payload: ClaimForRun,
    success: BranchClaim,
    error: BranchClaimed,
  }),
  Rpc.make("work.search", {
    payload: SearchQuery,
    success: Schema.Array(Work),
  }),
  Rpc.make("work.changes", { success: Work, stream: true }),
  Rpc.make("work.queue", { success: Queue }),
  Rpc.make("work.counts", {
    payload: { coordinator: CoordinatorId },
    success: Counts,
    stream: true,
  }),
) {}

const workRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      projects: () => call(client["work.projects"]()),
      createProject: (input) => call(client["work.createProject"](input)),
      goals: (input) => call(client["work.goals"](input)),
      createGoal: (input) => call(client["work.createGoal"](input)),
      get: (input) => call(client["work.get"](input)),
      list: (input) => call(client["work.list"](input)),
      create: (input) => call(client["work.create"](input)),
      update: (input) => call(client["work.update"](input)),
      advance: (input) => call(client["work.advance"](input)),
      link: (input) => call(client["work.link"](input)),
      unlink: (input) => call(client["work.unlink"](input)),
      fanOut: (input) => call(client["work.fanOut"](input)),
      workOn: (input) => call(client["work.workOn"](input)),
      release: (input) => call(client["work.release"](input)),
      claims: (input) => call(client["work.claims"](input)),
      ownerOf: (input) => call(client["work.ownerOf"](input)),
      claimForRun: (input) => call(client["work.claimForRun"](input)),
      search: (input) => call(client["work.search"](input)),
      changes: () => stream(client["work.changes"]()),
    });
  }),
);

const queueRemote = Layer.effect(
  QueueService,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return QueueService.of({
      queue: () => call(client["work.queue"]()),
      counts: (coordinator) => stream(client["work.counts"]({ coordinator })),
    });
  }),
);

export const layerRemote = Layer.mergeAll(workRemote, queueRemote);
