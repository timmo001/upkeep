/**
 * Why the agent whose chat is open can't be written to, so what's typed there
 * goes to its coordinator instead, and what the composer says of it.
 */
import type { Session } from "@upkeep/api/sessions/Schema";

export type NoWay =
  "missing" | "ended" | "queued" | "away" | "run" | "subagent";

/**
 * An agent not read yet is taken to take messages: the server says why when it
 * doesn't. `away` is that its computer can't be reached.
 */
export const noWayTo = (
  session: Session | undefined,
  missing: boolean,
  away: boolean,
): NoWay | undefined => {
  if (missing) return "missing";

  if (session === undefined) return undefined;

  if (session.state === "ended") return "ended";

  if (session.queued === true) return "queued";

  return session.noMessages ?? (away ? "away" : undefined);
};

/** Why, unless the banner at the top of the chat already says it. */
const why = (noWay: NoWay, machine: string) =>
  ({
    missing: undefined,
    ended: undefined,
    queued: "This agent hasn't started yet.",
    away: `${machine} is away, so this agent can't be written to.`,
    run: "This is a run's own agent, which takes no messages.",
    subagent: "This is a subagent, which takes no messages.",
  })[noWay];

/** What the composer says before anything is sent. */
export const insteadNote = (
  noWay: NoWay,
  coordinator: string,
  machine: string,
) => {
  const send = `Send goes to ${coordinator}, saying it was typed to this agent.`;
  const because = why(noWay, machine);

  return because === undefined ? send : `${because} ${send}`;
};
