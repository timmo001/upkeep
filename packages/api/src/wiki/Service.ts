/**
 * The Wiki service: the index, pages, briefs by remit, proposals and their
 * landing, change notices and verify stamps. Fixes land and the coordinators
 * relying on the entry are told; decision changes are held for him, per
 * coordinator at 10 entries or 24 hours, urgent ones at once. The server
 * implements it in `server/src/wiki/`.
 */
import { Context, type Effect } from "effect";
import type { SearchQuery } from "../search.ts";
import type {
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
  Stamp,
} from "./Schema.ts";
import type { CoordinatorRef } from "../coordinators/Schema.ts";

export interface Interface {
  readonly index: () => Effect.Effect<ReadonlyArray<IndexEntry>>;
  readonly page: (input: PathRef) => Effect.Effect<Page, PageNotFound>;
  readonly search: (
    input: SearchQuery,
  ) => Effect.Effect<ReadonlyArray<IndexEntry>>;
  readonly brief: (input: CoordinatorRef) => Effect.Effect<BriefPages>;
  /** Queues a fix to land, or holds a decision change for him. */
  readonly propose: (
    input: NewProposal,
  ) => Effect.Effect<Proposal, ProposalInvalid | PageNotFound>;
  readonly proposals: () => Effect.Effect<ReadonlyArray<Proposal>>;
  /** Lands a batch of what's queued or approved as one commit, then sends notices. */
  readonly land: (input: Land) => Effect.Effect<Landed, LandingFailed>;
  readonly reject: (
    input: ProposalRef,
  ) => Effect.Effect<Proposal, ProposalNotFound>;
  /** Called when a held decision change is approved; the next `land` takes it. */
  readonly approve: (
    input: ProposalRef,
  ) => Effect.Effect<Proposal, ProposalNotFound | NotApproved>;
  readonly rely: (input: Rely) => Effect.Effect<void, PageNotFound>;
  readonly notices: (
    input: CoordinatorRef,
  ) => Effect.Effect<ReadonlyArray<Notice>>;
  readonly stamp: (input: Stamp) => Effect.Effect<IndexEntry, PageNotFound>;
  /** Re-reads the wiki checkout after a pull. */
  readonly reindex: () => Effect.Effect<number>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/wiki/Service",
) {}
