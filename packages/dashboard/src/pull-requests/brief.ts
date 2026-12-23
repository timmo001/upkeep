/**
 * The message "Ask coordinator" sends: what the person asks, then the item and
 * a few facts of where it stands, from the row and its detail. It goes in with
 * the person's authority, so nothing other people wrote is in it but the title
 * and label names: the coordinator reads the rest on GitHub.
 */
import type {
  PullRequestDetail,
  PullRequestItem,
} from "@upkeep/api/pull-requests";
import { signalLabel } from "@upkeep/api/pull-requests";
import { groupHeading } from "./model.ts";

/** What to ask when the person says nothing. */
export const defaultAsk =
  "Look at where this stands and what it needs from me next, then tell me what you'd do before changing anything.";

export const messageOf = (
  item: Pick<
    PullRequestItem,
    | "kind"
    | "url"
    | "title"
    | "repo"
    | "author"
    | "section"
    | "signals"
    | "labels"
  >,
  // Only what goes in: the shape keeps the threads' and checks' words out of reach
  detail:
    | (Pick<PullRequestDetail, "head" | "base" | "mergeable"> & {
        readonly threads: ReadonlyArray<unknown>;
        readonly checks: ReadonlyArray<
          Pick<PullRequestDetail["checks"][number], "name" | "state">
        >;
      })
    | null,
  words: string,
) => {
  const pull = item.kind === "pull";

  const failing = (detail?.checks ?? []).filter(
    (check) => check.state === "failed",
  );

  const signals = item.signals.map(
    (signal) =>
      `${signalLabel[signal.kind]}${signal.detail === null ? "" : ` (${signal.detail})`}`,
  );

  return [
    words === "" ? defaultAsk : words,
    "",
    item.url,
    item.title,
    "",
    `- ${pull ? "Pull request" : "Issue"} on ${item.repo}${item.author === null ? "" : ` by ${item.author}`}`,
    `- Section: ${groupHeading[item.section]}`,
    `- Signals: ${signals.join(", ") || "none"}`,
    `- Labels: ${item.labels.join(", ") || "none"}`,
    ...(!pull || detail === null || detail.head === null
      ? []
      : [
          `- Branch: ${detail.head} into ${detail.base ?? "the default branch"}${detail.mergeable === "CONFLICTING" ? ", with conflicts" : ""}`,
        ]),
    ...(failing.length === 0
      ? []
      : [`- Failing checks: ${failing.map((check) => check.name).join(", ")}`]),
    ...(!pull || detail === null
      ? []
      : [`- Open review threads: ${detail.threads.length}`]),
  ].join("\n");
};
