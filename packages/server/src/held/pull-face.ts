/**
 * How a held pull request reads in Decisions: its title, the line at Approve
 * that names everything it does, and its three answers. The hand-in and the
 * card that asks again both use it.
 */
import type { PullCard } from "@upkeep/api/held/Schema";
import { approveLine } from "@upkeep/api/held/pull";

export const pullFace = (card: PullCard) => {
  const line = approveLine(card);

  return {
    title:
      card.number === undefined
        ? `Open a pull request on ${card.repo}: ${card.title}`
        : `Edit ${card.repo}#${card.number}: ${card.title}`,
    summary: card.why === undefined ? line : `${card.why}\n\n${line}`,
    choices: [
      { id: "approve", label: "Approve", detail: line },
      {
        id: "revise-resume",
        label: "Send feedback",
        detail: "Your notes go to the agent, which hands it in again",
      },
      { id: "drop", label: "Drop", detail: "Nothing is pushed or changed" },
    ],
  };
};
