/**
 * What pressing an agent in the left column shows, as the facts for a
 * Groundwork popover: its state and for how long, what it's doing, its role,
 * the machine it runs on and its model, with the repository between what it
 * is doing and its role when the repository list finds one. The row says the
 * state and the role
 * at once; the rest comes from the session's own record, so those facts read
 * "…" for the moment after the popover opens rather than the list moving.
 */
import type { Fact } from "@timmo001/groundwork-ui/gw-facts.ts";
import type { Repository } from "@upkeep/api/repositories";
import { waitsForRoom, type Session } from "@upkeep/api/sessions/Schema";
import { movedText } from "@upkeep/api/sessions/moved";
import { modelOf } from "../models/picked.ts";
import { since } from "../live/support.ts";
import { type Names, savedFacts } from "./moves.ts";
import { stateWords, waitingFor } from "./nav.ts";
import type { Row } from "./tree.ts";

const pending = "…";

export const peekFacts = (
  row: Row,
  session: Session | undefined,
  now: number,
  repository?: Repository,
  names?: Names,
  /** The machine that holds the session copies. */
  keeper?: string,
  /** The coordinator answering the session's permission, by name. */
  answerer?: string,
): ReadonlyArray<Fact> => {
  const elapsed = since(row.stateSince, now);
  // Its words say where it's starting, so the reason isn't said again
  const starting = row.queued === true && !waitsForRoom(row);

  const named =
    answerer !== undefined
      ? waitingFor(answerer)
      : row.stopped === true
        ? "stopped with an error"
        : starting
          ? stateWords(row)
          : row.state;

  const state = elapsed === "now" ? named : `${named} for ${elapsed}`;

  const until =
    row.state === "ended" || answerer !== undefined || starting
      ? undefined
      : (session?.until ?? row.until);

  const { activity, contextPct } = row;

  return [
    {
      label: "State",
      value: until === undefined ? state : `${state}: ${until}`,
    },
    { label: "Doing", value: session?.why ?? pending },
    ...(activity === undefined || row.state !== "running"
      ? []
      : [{ label: "Tool", value: activity }]),
    ...(contextPct === undefined
      ? []
      : [{ label: "Context", value: `${contextPct}% used` }]),
    ...(repository === undefined
      ? []
      : [{ label: "Repository", value: repository.name }]),
    { label: "Role", value: row.role },
    ...(row.queued === true
      ? []
      : [
          {
            label: "Machine",
            value:
              session === undefined
                ? pending
                : (names?.get(session.machine) ?? session.machine),
          },
        ]),
    {
      label: "Model",
      value: session === undefined ? pending : modelOf(session),
    },
    ...(session?.moved === undefined
      ? []
      : [{ label: "Moved", value: movedText(session.moved) }]),
    ...(session === undefined
      ? []
      : savedFacts(session, keeper, names ?? new Map(), now)),
  ];
};
