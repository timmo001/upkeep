/**
 * The Inbox's guided review of a held change, made without an agent. A change
 * that comes explained (`explained`) is drawn as it says: its chapters, its
 * line notes and its own title. Any other is one section holding every file
 * of the combined diff, titled from the commit subjects, with the builder's
 * summary and the review's notes as its text. Pure: the door sends what it
 * makes with `submit_guide`.
 */
import { filesOf } from "@upkeep/api/held/patch";
import {
  sourceLead,
  sourceLinkWords,
  type ReviewDetail,
  type ReviewNote,
  type ReviewSource,
} from "@upkeep/api/held/Schema";
import { describe } from "../agents/run/Rebase.ts";
import { link, literal, prose } from "./Markdown.ts";

export type Guide = {
  readonly title: string;
  readonly intent: string;
  readonly sections: ReadonlyArray<{
    readonly title: string;
    readonly overview: string;
    readonly diffs: ReadonlyArray<{
      readonly file: string;
      readonly summary: string;
      readonly notes?: ReadonlyArray<{
        readonly lineStart: number;
        readonly lineEnd: number;
        readonly side: "new" | "old";
        readonly text: string;
      }>;
    }>;
  }>;
  readonly unplacedFiles: ReadonlyArray<string>;
  /** The checks run and what's left unchecked. */
  readonly overview?: { readonly text: string };
};

const maxTitle = 100;

const clipped = (text: string) =>
  text.length > maxTitle ? `${text.slice(0, maxTitle - 3)}...` : text;

const lines = (count: number) => `${count} ${count === 1 ? "line" : "lines"}`;

export const countsSummary = (added: number, removed: number) =>
  `Adds ${lines(added)} and removes ${lines(removed)}.`;

/** Who raised something, what they said in short and where, as markdown. */
export const sourceMarkdown = (source: ReviewSource) =>
  [
    literal(sourceLead(source)),
    source.quote === undefined ? "" : `: \u201c${prose(source.quote)}\u201d`,
    source.url === undefined
      ? ""
      : ` (${link(sourceLinkWords[source.what], source.url)})`,
  ].join("");

/** A note's why, then what it answers. */
export const noteMarkdown = (note: ReviewNote, separator = "\n\n") =>
  [
    ...(note.text.trim() === "" ? [] : [prose(note.text)]),
    ...note.sources.map(sourceMarkdown),
  ].join(separator);

/** The same for a line note, which the Inbox draws as plain text: an address stands on its own line. */
const notePlain = (note: ReviewNote) =>
  [
    note.text.trim(),
    ...note.sources.map((source) =>
      [
        `${sourceLead(source)}${source.quote === undefined ? "" : `: \u201c${source.quote}\u201d`}`,
        ...(source.url === undefined ? [] : [source.url]),
      ].join("\n"),
    ),
  ]
    .filter((part) => part !== "")
    .join("\n\n");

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

  const explained = detail.explained;

  if (explained !== undefined)
    return {
      patch: detail.diff,
      guide: {
        title: explained.title,
        intent: explained.intent,
        sections: explained.chapters.map((chapter) => ({
          title: chapter.title,
          overview: chapter.overview,
          diffs: chapter.files.map(({ file, summary, notes }) => ({
            file,
            summary,
            ...(notes.length > 0 && {
              notes: notes.map((note) => ({
                lineStart: note.lineStart,
                lineEnd: note.lineEnd,
                side: note.side,
                text: notePlain(note),
              })),
            }),
          })),
        })),
        unplacedFiles: [],
        overview: { text: explained.checks },
      },
    };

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
              ? clipped(
                  `Rebase of ${detail.branch} onto ${detail.rebase.parent}`,
                )
              : subjects.length === 0
                ? title
                : clipped(subjects.join("; ")),
          overview,
          diffs: files.map(({ path, added, removed }) => ({
            file: path,
            summary: countsSummary(added, removed),
          })),
        },
      ],
      unplacedFiles: [],
    },
  };
};
