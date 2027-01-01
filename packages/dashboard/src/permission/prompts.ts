/**
 * Which permission prompts `<upkeep-permissions>` draws. The user's are cards.
 * One a coordinator is still answering isn't: its chat says so in a line, and
 * has its card only once asked for. Only the server says when that ends, by
 * taking the coordinator off the item, never the clock here.
 */
import { answering } from "@upkeep/api/held/order";
import type { Held } from "@upkeep/api/held/Schema";
import type { HeldId, SessionId } from "@upkeep/api/ids";
import { needsOf } from "../needs/groups.ts";

export const promptsOf = (
  items: ReadonlyArray<Held>,
  {
    within,
    everywhere,
    peeked,
  }: {
    /** The sessions whose chat this is; unset for the Needs-you column. */
    readonly within: ReadonlySet<SessionId> | undefined;
    /** Every prompt of the user's as well, whoever asked. */
    readonly everywhere: boolean;
    /** The ones a coordinator is answering whose cards were asked for. */
    readonly peeked: ReadonlySet<HeldId>;
  },
) => {
  const theirs = needsOf(items).permissions;

  if (within === undefined) return { cards: theirs, held: [] };

  const here = items.filter(
    (item) =>
      item.kind === "permission" &&
      item.state === "open" &&
      item.about.session !== undefined &&
      within.has(item.about.session),
  );

  const held = here.filter(answering);

  return {
    // One asked for from the line comes first, so it shows right under it
    cards: [
      ...held.filter((item) => peeked.has(item.id)),
      ...(everywhere ? theirs : here.filter((item) => !answering(item))),
    ],
    held,
  };
};
