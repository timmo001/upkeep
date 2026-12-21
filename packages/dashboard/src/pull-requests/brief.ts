/**
 * The brief "Start agent" hands a session: what to look at, then where the
 * item stands, built from what the sheet already has of it (the row and its
 * detail), so starting an agent reads nothing more from GitHub.
 */
import type {
  PullRequestDetail,
  PullRequestItem,
} from "@upkeep/api/pull-requests";
import { groupHeading } from "./model.ts";
import { signalLabel } from "@upkeep/api/pull-requests";

/** How much of a description or comment goes in the brief. */
const maxText = 3000;

/** How many failing checks have their log tail in. */
const maxLogs = 2;

const clip = (text: string) =>
  text.length > maxText ? `${text.slice(0, maxText)}…` : text;

const tidy = (text: string) =>
  clip(text.replaceAll(/<!--[\s\S]*?-->/g, "").trim());

/** What to ask when the person says nothing. */
export const defaultAsk =
  "Look at where this stands and what it needs from me next, then tell me what you'd do before changing anything.";

/** The brief for an agent started in `repo`, which may not be the repository the item is on. */
export const briefOf = (
  item: PullRequestItem,
  detail: PullRequestDetail | null,
  prompt: string | null,
  repo: string,
) => {
  const elsewhere = item.repo.toLowerCase() !== repo.toLowerCase();

  const pull = item.kind === "pull";

  const threads = detail?.threads ?? [];

  const failing = (detail?.checks ?? []).filter(
    (check) => check.state === "failed",
  );

  const logs = failing.flatMap((check) =>
    check.log === null ? [] : [{ name: check.name, log: check.log }],
  );

  const said = (detail?.comments ?? [])
    .filter((comment) => !comment.bot && comment.body.trim() !== "")
    .slice(-5);

  return [
    `# ${item.title}`,
    "",
    prompt ?? defaultAsk,
    "",
    elsewhere
      ? `This brief comes from Upkeep's Pull requests sheet. You're started in ${repo}, not the repository of what it's about, so work on it through \`gh\` with \`--repo\` rather than checking it out here, unless I ask.`
      : `This brief comes from Upkeep's Pull requests sheet.${pull ? " For a pull request, check out its branch with `gh pr checkout` first." : ""}`,
    "",
    `## ${item.title}`,
    "",
    `${item.url}: ${pull ? "pull request" : "issue"} on ${item.repo}${item.author === null ? "" : ` by ${item.author}`}, in "${groupHeading[item.section]}" on the sheet.`,
    `Signals: ${item.signals.map((signal) => `${signalLabel[signal.kind]}${signal.detail === null ? "" : ` (${signal.detail})`}`).join(", ") || "none"}. Labels: ${item.labels.join(", ") || "none"}.`,
    ...(detail?.head === null || detail?.head === undefined
      ? []
      : [
          `Branch ${detail.head} into ${detail.base ?? "the default branch"}${detail.mergeable === "CONFLICTING" ? `, with conflicts: merge origin/${detail.base ?? "the base"} to see which files` : ""}.`,
        ]),
    "",
    "### Description",
    "",
    detail === null || detail.body.trim() === "" ? "(none)" : tidy(detail.body),
    ...(threads.length === 0
      ? []
      : [
          "",
          "### Unresolved review threads",
          "",
          ...threads.map((thread) => {
            const last = thread.comments.at(-1);

            return `- ${thread.path}${thread.line === null ? "" : `:${thread.line}`}${last === undefined ? "" : `, ${last.author ?? "someone"}: ${tidy(last.body)}`}`;
          }),
        ]),
    ...(failing.length === 0
      ? []
      : [
          "",
          "### Failing checks",
          "",
          ...failing.map(
            (check) =>
              `- ${check.name}${check.url === null ? "" : `: ${check.url}`}`,
          ),
          ...logs
            .slice(0, maxLogs)
            .flatMap(({ name, log }) => [
              "",
              `The end of ${name}'s failed steps:`,
              "",
              "```",
              log,
              "```",
            ]),
        ]),
    ...((detail?.closes ?? []).length === 0
      ? []
      : [
          "",
          "### Issues it closes",
          "",
          ...(detail?.closes ?? []).map(
            (issue) =>
              `- ${issue.url} (${issue.state.toLowerCase()}): ${issue.title}`,
          ),
        ]),
    ...(said.length === 0
      ? []
      : [
          "",
          "### Latest comments",
          "",
          ...said.map(
            (comment) =>
              `- ${comment.author ?? "someone"}: ${tidy(comment.body)}`,
          ),
        ]),
  ].join("\n");
};
