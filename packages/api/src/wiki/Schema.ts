/**
 * The wiki's shapes: the index, pages, briefs by remit, proposals, landing,
 * change notices and verify stamps. A change rewrites an entry to the
 * current fact; history is git's. Fixes land, decisions wait for him.
 */
import { Schema } from "effect";
import {
  CoordinatorId,
  HeldId,
  Instant,
  MessageId,
  SessionId,
  WikiPath,
} from "../ids.ts";

export const PageKind = Schema.Literals([
  "repo",
  "source",
  "coordinator",
  "automation",
  "interests",
  "machine",
  "note",
]);

export type PageKind = typeof PageKind.Type;

export const IndexEntry = Schema.Struct({
  path: WikiPath,
  title: Schema.NonEmptyString,
  kind: PageKind,
  summary: Schema.String,
  /** The coordinators whose remit the page falls in. */
  coordinators: Schema.Array(CoordinatorId),
  verifiedAt: Schema.optionalKey(Instant),
  updatedAt: Instant,
});

export interface IndexEntry extends Schema.Schema.Type<typeof IndexEntry> {}

export const Decision = Schema.Struct({
  heading: Schema.NonEmptyString,
  text: Schema.String,
  /** His decision, not an agent's. */
  his: Schema.Boolean,
});

export interface Decision extends Schema.Schema.Type<typeof Decision> {}

export const Page = Schema.Struct({
  entry: IndexEntry,
  markdown: Schema.String,
  decisions: Schema.Array(Decision),
});

export interface Page extends Schema.Schema.Type<typeof Page> {}

/** The pages a coordinator's brief carries: decisions and fresh facts only. */
export const BriefPages = Schema.Struct({
  coordinator: CoordinatorId,
  pages: Schema.Array(
    Schema.Struct({
      path: WikiPath,
      title: Schema.String,
      decisions: Schema.Array(Decision),
      facts: Schema.String,
    }),
  ),
});

export interface BriefPages extends Schema.Schema.Type<typeof BriefPages> {}

export const ProposalKind = Schema.Literals(["fix", "decision", "new-page"]);

export type ProposalKind = typeof ProposalKind.Type;

export const Proposal = Schema.Struct({
  id: Schema.NonEmptyString,
  path: WikiPath,
  kind: ProposalKind,
  /** The entry as it should read now, replacing what's there. */
  text: Schema.String,
  heading: Schema.optionalKey(Schema.String),
  why: Schema.String,
  by: Schema.Struct({
    coordinator: CoordinatorId,
    session: Schema.optionalKey(SessionId),
    handover: Schema.optionalKey(MessageId),
  }),
  state: Schema.Literals(["queued", "held", "landed", "rejected"]),
  held: Schema.optionalKey(HeldId),
  /** The `##` section a new `###` entry goes in (release-17: 4c). */
  section: Schema.optionalKey(Schema.NonEmptyString),
  /** The line a new page adds to `index.md` as it lands. */
  indexLine: Schema.optionalKey(Schema.NonEmptyString),
  at: Instant,
});

export interface Proposal extends Schema.Schema.Type<typeof Proposal> {}

export const NewProposal = Schema.Struct({
  /** Repeating a key returns the proposal already made for it. */
  key: Schema.optionalKey(Schema.NonEmptyString),
  path: WikiPath,
  kind: ProposalKind,
  text: Schema.String,
  heading: Schema.optionalKey(Schema.String),
  /**
   * The `##` section a new `###` entry goes at the end of, such as
   * `Decisions` or `Standing notes`; the end of the page when the section
   * isn't there (release-17: 4c).
   */
  section: Schema.optionalKey(Schema.NonEmptyString),
  /**
   * For a new page, its line in `index.md` as one list item, such as
   * `- [[sources/hex]]: what it covers.`; it names the page as
   * `[[<path>]]`. Landing adds it under the `##` section of the page's
   * first path segment, in sorted place, so the page needn't propose
   * `index.md` itself. Required when the vault's check would refuse the new
   * page for not being listed there.
   */
  indexLine: Schema.optionalKey(Schema.NonEmptyString),
  /**
   * The hash of the entry as the proposer read it, so landing can set the
   * change aside when the entry moved on since; the server takes it from the
   * page as it stands when this is left out (release-17: 4b).
   */
  baseHash: Schema.optionalKey(Schema.NonEmptyString),
  why: Schema.String,
  by: Proposal.fields.by,
  urgent: Schema.optionalKey(Schema.Boolean),
  /** Only for imported proposals, which keep their original time, write nothing to the Log and wait for the next batching. */
  at: Schema.optionalKey(Instant),
});

export interface NewProposal extends Schema.Schema.Type<typeof NewProposal> {}

/**
 * The sections a coordinator's state page has: what the next session needs
 * to carry on without asking what it was doing.
 */
export const stateSections = [
  "Open work",
  "Workers",
  "Waiting on the user",
  "Promised",
  "The user's direction",
  "Kept branches and builds",
  "Later",
] as const;

/** A coordinator's state page, saved at once: it lands at `coordinators/<id>/state` and holds no decisions. */
export const SaveState = Schema.Struct({
  coordinator: CoordinatorId,
  text: Schema.NonEmptyString,
});

export interface SaveState extends Schema.Schema.Type<typeof SaveState> {}

/** Told to each coordinator relying on an entry that changed. */
export const Notice = Schema.Struct({
  path: WikiPath,
  heading: Schema.optionalKey(Schema.String),
  summary: Schema.String,
  coordinators: Schema.Array(CoordinatorId),
  at: Instant,
});

export interface Notice extends Schema.Schema.Type<typeof Notice> {}

export const PathRef = Schema.Struct({ path: WikiPath });

export interface PathRef extends Schema.Schema.Type<typeof PathRef> {}

/** Which queued or approved proposals one `land` takes: up to `batch`, oldest first, or the ones named. */
export const Land = Schema.Struct({
  batch: Schema.optionalKey(Schema.Int),
  proposals: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
});

export interface Land extends Schema.Schema.Type<typeof Land> {}

export const ProposalRef = Schema.Struct({ proposal: Schema.NonEmptyString });

export interface ProposalRef extends Schema.Schema.Type<typeof ProposalRef> {}

export const Rely = Schema.Struct({
  coordinator: CoordinatorId,
  path: WikiPath,
});

export interface Rely extends Schema.Schema.Type<typeof Rely> {}

export const Stamp = Schema.Struct({
  path: WikiPath,
  by: CoordinatorId,
});

export interface Stamp extends Schema.Schema.Type<typeof Stamp> {}

export const Landed = Schema.Struct({
  proposals: Schema.Array(Proposal),
  notices: Schema.Array(Notice),
  commit: Schema.optionalKey(Schema.String),
});

export interface Landed extends Schema.Schema.Type<typeof Landed> {}

export class PageNotFound extends Schema.TaggedError<PageNotFound>()(
  "PageNotFound",
  { path: WikiPath },
) {}

export class ProposalNotFound extends Schema.TaggedError<ProposalNotFound>()(
  "ProposalNotFound",
  { proposal: Schema.NonEmptyString },
) {}

/**
 * A proposal `wiki.propose` refuses: a path or text the wiki can't take.
 * `findings` are the markdownlint findings, or the other reasons it was
 * refused, one a line (release-17: 4a).
 */
export class ProposalInvalid extends Schema.TaggedError<ProposalInvalid>()(
  "ProposalInvalid",
  {
    path: WikiPath,
    findings: Schema.Array(Schema.String),
    message: Schema.String,
  },
) {}

/** The landing guard: a decision change needs his approval first. */
export class NotApproved extends Schema.TaggedError<NotApproved>()(
  "NotApproved",
  { proposal: Schema.NonEmptyString, held: Schema.optionalKey(HeldId) },
) {}

/** Landing failed to write or push; the proposals go back in the queue. */
export class LandingFailed extends Schema.TaggedError<LandingFailed>()(
  "LandingFailed",
  { message: Schema.String },
) {}
