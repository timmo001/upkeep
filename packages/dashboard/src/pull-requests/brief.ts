/**
 * The message "Ask coordinator" sends: what the person asks, the item's link,
 * then only what Upkeep itself says or counts. It goes in with the person's
 * authority, so nothing other people wrote is in it, not a title, a label, a
 * branch or a check's name: the coordinator reads those on GitHub.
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

// GitHub's own characters for a name: anything else is left out, not trusted
const login = /^[A-Za-z0-9_-]+(\[bot\])?$/;

const slug = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export const messageOf = (
  item: Pick<PullRequestItem, "kind" | "url" | "author" | "section"> & {
    // Checked here, so any string can be given
    readonly repo: string;
    readonly signals: ReadonlyArray<
      Pick<PullRequestItem["signals"][number], "kind">
    >;
  },
  // Only what's counted: the shape keeps everyone else's words out of reach
  detail:
    | (Pick<PullRequestDetail, "mergeable"> & {
        readonly threads: ReadonlyArray<unknown>;
        readonly checks: ReadonlyArray<
          Pick<PullRequestDetail["checks"][number], "state">
        >;
      })
    | null,
  words: string,
) => {
  const pull = item.kind === "pull";
  const repo = slug.test(item.repo) ? ` on ${item.repo}` : "";

  const by =
    item.author !== null && login.test(item.author) ? ` by ${item.author}` : "";

  const failing = (detail?.checks ?? []).filter(
    (check) => check.state === "failed",
  ).length;

  const signals = item.signals.map((signal) => signalLabel[signal.kind]);

  return [
    words === "" ? defaultAsk : words,
    "",
    item.url,
    "",
    `- ${pull ? "Pull request" : "Issue"}${repo}${by}`,
    `- Section: ${groupHeading[item.section]}`,
    `- Signals: ${signals.join(", ") || "none"}`,
    ...(pull && detail?.mergeable === "CONFLICTING"
      ? ["- With conflicts"]
      : []),
    ...(failing === 0 ? [] : [`- Failing checks: ${failing}`]),
    ...(!pull || detail === null
      ? []
      : [`- Open review threads: ${detail.threads.length}`]),
  ].join("\n");
};
