/**
 * The Wiki service's RPC group, and `layerRemote`, the service answered by
 * the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { CoordinatorRef } from "../coordinators/Schema.ts";
import { Authenticated } from "../auth.ts";
import { call } from "../remote.ts";
import { SearchQuery } from "../search.ts";
import {
  BriefPages,
  IndexEntry,
  Land,
  Landed,
  LandingFailed,
  NewProposal,
  Notice,
  NotApproved,
  Page,
  PageNotFound,
  PathRef,
  Proposal,
  ProposalInvalid,
  ProposalNotFound,
  ProposalRef,
  Rely,
  SaveState,
  Stamp,
} from "./Schema.ts";
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("wiki.index", { success: Schema.Array(IndexEntry) }),
  Rpc.make("wiki.page", {
    payload: PathRef,
    success: Page,
    error: PageNotFound,
  }),
  Rpc.make("wiki.search", {
    payload: SearchQuery,
    success: Schema.Array(IndexEntry),
  }),
  Rpc.make("wiki.brief", { payload: CoordinatorRef, success: BriefPages }),
  Rpc.make("wiki.propose", {
    payload: NewProposal,
    success: Proposal,
    error: Schema.Union([ProposalInvalid, PageNotFound]),
  }),
  Rpc.make("wiki.proposals", { success: Schema.Array(Proposal) }),
  Rpc.make("wiki.saveState", {
    payload: SaveState,
    success: IndexEntry,
    error: Schema.Union([ProposalInvalid, LandingFailed]),
  }),
  Rpc.make("wiki.land", {
    payload: Land,
    success: Landed,
    error: LandingFailed,
  }),
  Rpc.make("wiki.reject", {
    payload: ProposalRef,
    success: Proposal,
    error: ProposalNotFound,
  }),
  Rpc.make("wiki.approve", {
    payload: ProposalRef,
    success: Proposal,
    error: Schema.Union([ProposalNotFound, NotApproved]),
  }),
  Rpc.make("wiki.rely", { payload: Rely, error: PageNotFound }),
  Rpc.make("wiki.notices", {
    payload: CoordinatorRef,
    success: Schema.Array(Notice),
  }),
  Rpc.make("wiki.stamp", {
    payload: Stamp,
    success: IndexEntry,
    error: PageNotFound,
  }),
  Rpc.make("wiki.reindex", { success: Schema.Int }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      index: () => call(client["wiki.index"]()),
      page: (input) => call(client["wiki.page"](input)),
      search: (input) => call(client["wiki.search"](input)),
      brief: (input) => call(client["wiki.brief"](input)),
      propose: (input) => call(client["wiki.propose"](input)),
      proposals: () => call(client["wiki.proposals"]()),
      saveState: (input) => call(client["wiki.saveState"](input)),
      land: (input) => call(client["wiki.land"](input)),
      reject: (input) => call(client["wiki.reject"](input)),
      approve: (input) => call(client["wiki.approve"](input)),
      rely: (input) => call(client["wiki.rely"](input)),
      notices: (input) => call(client["wiki.notices"](input)),
      stamp: (input) => call(client["wiki.stamp"](input)),
      reindex: () => call(client["wiki.reindex"]()),
    });
  }),
);
