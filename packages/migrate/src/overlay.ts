/**
 * What the import takes from outside the repository at run time: the
 * private repositories and machine ids each coordinator's remit gains, the
 * machines the per-machine stage definitions are made for, and the old Inbox
 * watcher's handled-reply ids. It comes from the private dotfiles overlay as
 * one JSON file named by `--overlay`; none of it is ever written into this
 * repository. The same file's `handovers`, by coordinator id, are read by the
 * runbook's step 8, not by the import.
 */
import { InboxMessageId, MachineId, RepoSlug } from "@upkeep/api/ids";
import { Schema } from "effect";

export const RemitExtras = Schema.Struct({
  repos: Schema.optionalKey(Schema.Array(RepoSlug)),
  ownerGlobs: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  machines: Schema.optionalKey(Schema.Array(MachineId)),
});

export interface RemitExtras extends Schema.Schema.Type<typeof RemitExtras> {}

/**
 * A machine the stage definitions are expanded for: every stage, or only the
 * ones `stages` names, such as `first-party` or `dotfiles`. The first-party
 * stage also needs the packages repository and its publish workflow.
 */
export const StageMachine = Schema.Struct({
  id: MachineId,
  stages: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  packagesRepo: Schema.optionalKey(RepoSlug),
  publishWorkflow: Schema.optionalKey(Schema.NonEmptyString),
});

export interface StageMachine extends Schema.Schema.Type<typeof StageMachine> {}

export const Overlay = Schema.Struct({
  /** By coordinator id: what its remit gains. */
  coordinators: Schema.optionalKey(Schema.Record(Schema.String, RemitExtras)),
  machines: Schema.optionalKey(Schema.Array(StageMachine)),
  /** Inbox replies the old watcher already handled: the import marks them handled in the Inbox, so only newer ones are delivered. */
  handledReplies: Schema.optionalKey(Schema.Array(InboxMessageId)),
});

export interface Overlay extends Schema.Schema.Type<typeof Overlay> {}

export const decodeOverlay = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Overlay),
);
