/**
 * Which agents belong to the chat that's open, kept apart from the element so
 * it can be property-tested. A session's agents are the OpenCode subagents
 * and Upkeep workers it started, at any depth: the chain is every session
 * whose parents lead back to it, and a permission one of them asks shows in
 * that chat. The ones it started itself are cards in the transcript, each at
 * the row that was going when it started, and what a card says is the
 * session's own state in the words the left column uses.
 */
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import type { SessionId } from "@upkeep/api/ids";
import type { Repository } from "@upkeep/api/repositories";
import type { Session, TranscriptMessage } from "@upkeep/api/sessions/Schema";
import { DateTime } from "effect";
import { agentName, chipOf } from "../sessions/nav.ts";
import { rowOf } from "../sessions/tree.ts";
import { clock } from "./lane.ts";

/** What the chain needs of a session. */
export interface Kin {
  readonly id: SessionId;
  readonly parent: SessionId | undefined;
  readonly role: string;
}

/**
 * Each session's parent as the left column nests it: the one it names, or,
 * for a worker nothing named a parent for, the coordinator's own session
 * (`adopter`), which is what a coordinator's chat shows its workers under.
 */
export const parentsOf = (
  sessions: Iterable<Kin>,
  adopter: SessionId | undefined,
): ReadonlyMap<SessionId, SessionId | undefined> =>
  new Map(
    [...sessions].map((session) => [
      session.id,
      session.parent ??
        (session.id !== adopter && session.role !== "coordinator"
          ? adopter
          : undefined),
    ]),
  );

/** The root and every session below it, at any depth. Parents that loop back are followed once. */
export const chainOf = (
  root: SessionId,
  parents: ReadonlyMap<SessionId, SessionId | undefined>,
): ReadonlySet<SessionId> => {
  const below = new Map<SessionId, Array<SessionId>>();

  for (const [id, parent] of parents)
    if (parent !== undefined)
      below.set(parent, [...(below.get(parent) ?? []), id]);

  const chain = new Set<SessionId>([root]);
  const queue = [root];

  for (let next = queue.shift(); next !== undefined; next = queue.shift())
    for (const child of below.get(next) ?? [])
      if (!chain.has(child)) {
        chain.add(child);
        queue.push(child);
      }

  return chain;
};

const millis = (at: DateTime.DateTime | undefined) =>
  at === undefined ? undefined : DateTime.toEpochMillis(at);

/** Whether a session reads the same wherever the chat shows it, so a change that leaves it so redraws nothing. */
export const sameKin = (a: Session, b: Session) =>
  a.state === b.state &&
  a.activity === b.activity &&
  a.contextPct === b.contextPct &&
  millis(a.stateSince) === millis(b.stateSince) &&
  a.title === b.title &&
  a.profile === b.profile &&
  a.role === b.role &&
  a.why === b.why &&
  a.until === b.until &&
  a.owner.parent === b.owner.parent &&
  a.owner.work === b.owner.work &&
  a.directory === b.directory &&
  millis(a.startedAt) === millis(b.startedAt) &&
  millis(a.endedAt) === millis(b.endedAt);

/** What placing needs of an agent. */
export interface Started {
  readonly id: SessionId;
  readonly at: number;
}

/** The sessions whose parent, as the chain has it, is `root`: the agents it started itself, not theirs. */
export const startedBy = (
  root: SessionId,
  parents: ReadonlyMap<SessionId, SessionId | undefined>,
  family: ReadonlyMap<SessionId, Session>,
): ReadonlyArray<Started> =>
  [...parents].flatMap(([id, parent]) => {
    const session = family.get(id);

    return parent === root && id !== root && session !== undefined
      ? [{ id, at: DateTime.toEpochMillis(session.startedAt) }]
      : [];
  });

/**
 * The message that started each agent, when one says so: the first with the
 * agent among its `children`. `messages` is oldest first.
 */
export const startsOf = (
  messages: ReadonlyArray<TranscriptMessage>,
): ReadonlyMap<SessionId, number> => {
  const starts = new Map<SessionId, number>();

  messages.forEach((message, index) => {
    for (const child of message.children ?? [])
      if (!starts.has(child)) starts.set(child, index);
  });

  return starts;
};

/**
 * Where each agent's card goes among messages that began at `begins` (oldest
 * first): after the message that started it, when `starts` knows, and
 * otherwise (a worker Upkeep started, which no message names) after the last
 * that began no later than the agent did, or at `-1`, before them all. An
 * agent from before the oldest message is left out while `older` ones remain
 * unread, since its place is among them.
 */
export const placeAgents = (
  begins: ReadonlyArray<number>,
  agents: ReadonlyArray<Started>,
  older: boolean,
  starts: ReadonlyMap<SessionId, number> = new Map(),
): ReadonlyMap<number, ReadonlyArray<SessionId>> => {
  const placed = new Map<number, Array<SessionId>>();

  const ordered = agents.toSorted(
    (a, b) => a.at - b.at || a.id.localeCompare(b.id),
  );

  for (const agent of ordered) {
    const at =
      starts.get(agent.id) ??
      begins.findLastIndex((begin) => begin <= agent.at);

    if (at === -1 && older) continue;

    placed.set(at, [...(placed.get(at) ?? []), agent.id]);
  }

  return placed;
};

/** From this many on, the agents started in one place fold into one row with a count. */
export const foldFrom = 3;

/** What a card says of an agent. */
export interface Card {
  readonly id: SessionId;
  readonly badge: string | undefined;
  readonly title: string;
  readonly role: string;
  readonly state: Session["state"];
  /** The left column's chip: the state and how long it has run, or the permission it waits on. */
  readonly chip: string;
  readonly tone: ReturnType<typeof chipOf>["tone"];
  /** How many permissions it's waiting on that the page can answer. */
  readonly asking: number;
  /** How many agents under it, at any depth, are waiting on one. */
  readonly below: number;
  /** What it's doing now, when the session says. */
  readonly doing: string;
  /** How long it ran, once it has ended. */
  readonly ran: string | undefined;
}

/** How many agents under `root`, at any depth, are waiting on a permission: an ended one no longer is. */
export const askingUnder = (
  root: SessionId,
  parents: ReadonlyMap<SessionId, SessionId | undefined>,
  family: ReadonlyMap<SessionId, Session>,
  asking: ReadonlyMap<SessionId, number>,
): number =>
  [...chainOf(root, parents)].filter(
    (id) =>
      id !== root &&
      family.get(id)?.state !== "ended" &&
      (asking.get(id) ?? 0) > 0,
  ).length;

export const cardOf = (
  session: Session,
  coordinator: Coordinator,
  repositories: ReadonlyArray<Repository>,
  slugs: ReadonlyArray<string>,
  asking: number,
  below: number,
  now: number,
  answerer?: string,
): Card => {
  const row = rowOf(session);
  const { badge, title } = agentName(row, coordinator, repositories, slugs);
  const ended = session.state === "ended";

  const chip = chipOf(
    row,
    ended ? 0 : asking,
    now,
    undefined,
    undefined,
    answerer,
  );

  // What it waits on is its coordinator's to answer, so the card doesn't name it
  const until =
    answerer !== undefined && session.state === "waiting"
      ? undefined
      : session.until;

  return {
    id: session.id,
    badge,
    title,
    role: session.role,
    state: session.state,
    chip: ended ? "ended" : chip.chip,
    tone: ended ? "neutral" : chip.tone,
    asking: ended ? 0 : asking,
    below,
    doing: (until ?? session.why).trim(),
    ran:
      ended && session.endedAt !== undefined
        ? clock(
            DateTime.toEpochMillis(session.endedAt) -
              DateTime.toEpochMillis(session.startedAt),
          )
        : undefined,
  };
};

/** Whether an agent, or any under it, is on a permission. */
export const waiting = (card: Card) => card.asking > 0 || card.below > 0;

/**
 * The running line's cards: those waiting on a permission first, then the
 * newest. The ones `held` names, the order on screen while it's being used,
 * stay as they are there and any other goes after them.
 */
export const lineOrder = (
  agents: ReadonlyArray<{ readonly card: Card; readonly at: number }>,
  held: ReadonlyArray<SessionId> = [],
): ReadonlyArray<Card> => {
  const place = (card: Card) => {
    const index = held.indexOf(card.id);

    return index === -1 ? held.length : index;
  };

  return agents
    .toSorted(
      (a, b) =>
        Number(waiting(b.card)) - Number(waiting(a.card)) ||
        b.at - a.at ||
        a.card.id.localeCompare(b.card.id),
    )
    .map((agent) => agent.card)
    .toSorted((a, b) => place(a) - place(b));
};

/** What a folded row says of its agents: how many, who is at work, who is on a permission and who has ended. Each counts agents, never prompts. */
export const summaryOf = (cards: ReadonlyArray<Card>) => {
  const count = (test: (card: Card) => boolean) => cards.filter(test).length;

  const running = count(
    (card) => card.state === "running" || card.state === "starting",
  );

  const asking = count(waiting);
  const ended = count((card) => card.state === "ended");

  return {
    heading: `${cards.length} agents`,
    detail: [
      running === 0 ? undefined : `${running} running`,
      asking === 0 ? undefined : `${asking} on a permission`,
      ended === 0 ? undefined : `${ended} ended`,
    ]
      .filter((part) => part !== undefined)
      .join(" · "),
    asking,
  };
};
