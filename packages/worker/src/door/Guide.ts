/**
 * The Inbox's guided review of a held change, made without an agent: one
 * section holding every file of the change's combined diff, titled from the
 * commit subjects, with the builder's summary and the review's notes as its
 * text. Pure: the door sends what it makes with `submit_guide`.
 */
import { filesOf } from "@upkeep/api/held/patch";
import type { ReviewDetail } from "@upkeep/api/held/Schema";
import { describe } from "../agents/run/Rebase.ts";

export type Guide = {
  readonly title: string;
  readonly intent: string;
  readonly sections: ReadonlyArray<{
    readonly title: string;
    readonly overview: string;
    readonly diffs: ReadonlyArray<{
      readonly file: string;
      readonly summary: string;
    }>;
  }>;
  readonly unplacedFiles: ReadonlyArray<string>;
};

const maxTitle = 100;

const clip = (text: string) =>
  text.length > maxTitle ? `${text.slice(0, maxTitle - 3)}...` : text;

const lines = (count: number) => `${count} ${count === 1 ? "line" : "lines"}`;

/**
 * The guide and the patch it describes for a change with a saved diff, or
 * nothing when it has none or a file's name can't be read, as the guide's
 * files must be the patch's exactly.
 */
export const guideOf = (
  detail: ReviewDetail,
  title: string,
): { readonly guide: Guide; readonly patch: string } | undefined => {
  if (detail.diff === undefined) return undefined;

  const files = filesOf(detail.diff);

  if (files.length === 0 || files.some(({ warning }) => warning !== undefined))
    return undefined;

  const subjects = detail.commits
    .map((commit) => commit.subject.trim())
    .filter((subject) => subject !== "");

  const summary = detail.agentSummary?.trim() ?? "";
  const notes = detail.reviewNotes?.trim() ?? "";
  const because = detail.heldBecause?.trim() ?? "";

  // Why it's held comes first, then the review's points, then what the rebase did and what the agent said
  const overview = [
    ...(because === "" ? [] : [because]),
    ...(because !== "" && notes !== "" ? [`Review points:\n${notes}`] : []),
    ...(detail.rebase === undefined ? [] : [describe(detail.rebase)]),
    summary === "" ? title : summary,
    ...(because === "" && notes !== "" ? [`Review notes:\n${notes}`] : []),
  ].join("\n\n");

  return {
    patch: detail.diff,
    guide: {
      title,
      intent: detail.reason?.trim() || summary || title,
      sections: [
        {
          title:
            detail.rebase !== undefined
              ? clip(`Rebase of ${detail.branch} onto ${detail.rebase.parent}`)
              : subjects.length === 0
                ? title
                : clip(subjects.join("; ")),
          overview,
          diffs: files.map(({ path, added, removed }) => ({
            file: path,
            summary: `Adds ${lines(added)} and removes ${lines(removed)}.`,
          })),
        },
      ],
      unplacedFiles: [],
    },
  };
};
