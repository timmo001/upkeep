/**
 * What a wiki proposal would write, as a unified diff for `gw-code`: the page
 * as it reads now against the page as Approve leaves it. Pure: strings in, a
 * patch out. The page is written by `@upkeep/api/wiki/rewrite`, the same
 * function the server lands with, so the preview can't drift from the page.
 * Proposals land one after another, each on what the last wrote, so `apply`
 * takes the page as it stands and a batch is a fold of it.
 */
import { rewrite, sectionOf } from "@upkeep/api/wiki/rewrite";

/** A section before and after, with where it starts in the page (0-based). */
export interface Change {
  readonly before: string;
  readonly after: string;
  readonly line: number;
}

export interface Edit {
  readonly op: " " | "-" | "+";
  readonly text: string;
}

/** What a proposal writes, whatever else it carries. */
export interface Written {
  readonly kind: string;
  readonly heading?: string | undefined;
  readonly section?: string | undefined;
  readonly text: string;
}

/** The page after one proposal lands on it: a new page is the text whole, anything else replaces its entry. */
export const apply = (markdown: string, proposal: Written): string =>
  proposal.kind === "new-page"
    ? proposal.text.endsWith("\n")
      ? proposal.text
      : `${proposal.text}\n`
    : rewrite(markdown, proposal.heading, proposal.text, sectionOf(proposal));

/** The page after the proposals land on it one after another, in the order given. */
export const land = (markdown: string, proposals: ReadonlyArray<Written>) =>
  proposals.reduce(apply, markdown);

/** The page as each proposal finds it when they land one after another on `markdown`, and the page they leave. */
export const chainOf = (
  markdown: string,
  proposals: ReadonlyArray<Written & { readonly id: string }>,
) => {
  const before = new Map<string, string>();
  let page = markdown;

  for (const proposal of proposals) {
    before.set(proposal.id, page);
    page = apply(page, proposal);
  }

  return { before, after: page };
};

/** The whole page before and after, for a diff: the final newline isn't a line of its own. */
export const wholePage = (before: string, after: string): Change => ({
  before: before.replace(/\n$/, ""),
  after: after.replace(/\n$/, ""),
  line: 0,
});

const linesOf = (text: string) => (text === "" ? [] : text.split("\n"));

/** More cells than this and the middle is shown as all removed, then all added, rather than compared. */
const cellLimit = 4_000_000;

/** The line edits that turn `before` into `after`, longest common run kept. */
export const editsOf = (
  before: ReadonlyArray<string>,
  after: ReadonlyArray<string>,
): ReadonlyArray<Edit> => {
  let head = 0;

  while (
    head < before.length &&
    head < after.length &&
    before[head] === after[head]
  )
    head++;

  let tail = 0;

  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  )
    tail++;

  const a = before.slice(head, before.length - tail);
  const b = after.slice(head, after.length - tail);

  const kept = (lines: ReadonlyArray<string>): ReadonlyArray<Edit> =>
    lines.map((text) => ({ op: " ", text }));

  const middle = ((): ReadonlyArray<Edit> => {
    if (a.length * b.length > cellLimit)
      return [
        ...a.map((text): Edit => ({ op: "-", text })),
        ...b.map((text): Edit => ({ op: "+", text })),
      ];

    const width = b.length + 1;
    const table = new Uint32Array((a.length + 1) * width);

    for (let i = a.length - 1; i >= 0; i--) {
      for (let j = b.length - 1; j >= 0; j--) {
        table[i * width + j] =
          a[i] === b[j]
            ? (table[(i + 1) * width + j + 1] ?? 0) + 1
            : Math.max(
                table[(i + 1) * width + j] ?? 0,
                table[i * width + j + 1] ?? 0,
              );
      }
    }

    const out: Array<Edit> = [];
    let i = 0;
    let j = 0;

    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        out.push({ op: " ", text: a[i] ?? "" });
        i++;
        j++;
      } else if (
        (table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0)
      ) {
        out.push({ op: "-", text: a[i] ?? "" });
        i++;
      } else {
        out.push({ op: "+", text: b[j] ?? "" });
        j++;
      }
    }

    for (; i < a.length; i++) out.push({ op: "-", text: a[i] ?? "" });

    for (; j < b.length; j++) out.push({ op: "+", text: b[j] ?? "" });

    return out;
  })();

  return [
    ...kept(before.slice(0, head)),
    ...middle,
    ...kept(before.slice(before.length - tail)),
  ];
};

/** The change as a unified diff of `path`, with `context` unchanged lines around each hunk (empty when nothing changes), and how many lines it adds and removes. */
export const unified = (path: string, change: Change, context = 3) => {
  const edits = editsOf(linesOf(change.before), linesOf(change.after));
  const added = edits.filter((edit) => edit.op === "+").length;
  const removed = edits.filter((edit) => edit.op === "-").length;
  const windows: Array<[number, number]> = [];

  edits.forEach((edit, index) => {
    if (edit.op === " ") return;

    const from = Math.max(0, index - context);
    const to = Math.min(edits.length, index + context + 1);
    const last = windows.at(-1);

    if (last !== undefined && from <= last[1]) last[1] = Math.max(last[1], to);
    else windows.push([from, to]);
  });

  if (windows.length === 0) return { patch: "", added, removed };

  const hunks = windows.flatMap(([from, to]) => {
    const before = edits.slice(0, from);
    const shown = edits.slice(from, to);
    const oldCount = shown.filter((edit) => edit.op !== "+").length;
    const newCount = shown.filter((edit) => edit.op !== "-").length;
    const old = before.filter((edit) => edit.op !== "+").length;
    const now = before.filter((edit) => edit.op !== "-").length;

    return [
      `@@ -${change.line + old + 1},${oldCount} +${change.line + now + 1},${newCount} @@`,
      ...shown.map((edit) => `${edit.op}${edit.text}`),
    ];
  });

  return {
    patch: [`--- a/${path}`, `+++ b/${path}`, ...hunks].join("\n"),
    added,
    removed,
  };
};
