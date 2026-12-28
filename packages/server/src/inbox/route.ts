/**
 * Where a reply he wrote in the Inbox should go, as a pure plan: the
 * targets to try in order, each one falling through to the next when it
 * can't take the reply. A held question comes first, then the session that
 * asked and its coordinator, then the thread's session, the work's
 * coordinator and the thread's coordinator, and General last, so a reply
 * with no link goes nowhere but General and is never dropped.
 */
import {
  CoordinatorId,
  HeldId,
  InboxMessageId,
  SessionId,
  WorkId,
} from "@upkeep/api/ids";
import { Schema } from "effect";

/** One message Upkeep sent into a thread. */
export interface SentRef {
  readonly message: InboxMessageId;
  readonly held?: HeldId | undefined;
  readonly session?: SessionId | undefined;
  readonly coordinator?: CoordinatorId | undefined;
}

export interface ThreadLinks {
  readonly work?: WorkId | undefined;
  readonly session?: SessionId | undefined;
  readonly coordinator?: CoordinatorId | undefined;
}

/** The session that wrote the message a reply is about, as the door saw it. */
export interface Asker {
  readonly session: SessionId;
  /** Its owner, when Upkeep knows the session. */
  readonly coordinator?: CoordinatorId | undefined;
}

export interface RouteState {
  readonly thread: ThreadLinks;
  readonly asker?: Asker | undefined;
  /** The sent message the reply answers, when its `inReplyTo` matches one. */
  readonly answered?: SentRef | undefined;
  /** The thread's sent questions that are still open: a lone one is what a reply is about when neither `answered` nor `asker` says. */
  readonly open: ReadonlyArray<SentRef>;
}

export const Target = Schema.TaggedUnion({
  /** The item, and the message that asked it. */
  Held: { held: HeldId, message: InboxMessageId },
  Session: { session: SessionId },
  Work: { work: WorkId },
  Coordinator: { coordinator: CoordinatorId },
  General: {},
});

export type Target = typeof Target.Type;

/** The sent message a reply is about: the one it answers, else, when nobody is known to have written what it's about, the thread's one open question. */
export const aboutOf = (state: RouteState): SentRef | undefined =>
  state.answered ??
  (state.asker === undefined && state.open.length === 1
    ? state.open[0]
    : undefined);

/** The targets to try, in order; the last is always General. */
export const plan = (state: RouteState): ReadonlyArray<Target> => {
  const about = aboutOf(state);
  const targets: Array<Target> = [];

  if (about?.held !== undefined)
    targets.push(
      Target.cases.Held.make({ held: about.held, message: about.message }),
    );

  // A message Upkeep sent keeps its own links
  const asker = state.answered === undefined ? state.asker : undefined;

  if (asker !== undefined) {
    targets.push(Target.cases.Session.make({ session: asker.session }));

    if (asker.coordinator !== undefined)
      targets.push(
        Target.cases.Coordinator.make({ coordinator: asker.coordinator }),
      );
  }

  const session = about?.session ?? state.thread.session;

  if (session !== undefined && session !== asker?.session)
    targets.push(Target.cases.Session.make({ session }));

  if (state.thread.work !== undefined)
    targets.push(Target.cases.Work.make({ work: state.thread.work }));

  const coordinator = about?.coordinator ?? state.thread.coordinator;

  if (coordinator !== undefined)
    targets.push(Target.cases.Coordinator.make({ coordinator }));

  targets.push(Target.cases.General.make({}));

  return targets;
};
