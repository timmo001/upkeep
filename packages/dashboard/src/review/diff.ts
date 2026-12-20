/**
 * What a wiki proposal would write, as a unified diff for `gw-code`: the page
 * as it reads now against the page as Approve leaves it. Pure: strings in, a
 * patch out. `rewrite` and `sections` here read a page the way the server's
 * own `wiki/rewrite.ts` and `wiki/sections.ts` do (a `###` entry replaced, or
 * with no heading the body after the page's title), because a package never
 * imports another's source; `diff.test.ts` holds the two to the same result.
 * Proposals land one after another, each on what the last wrote, so `apply`
 * takes the page as it stands and a batch is a fold of it.
 */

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
  readonly text: string;
}

interface Heading {
  readonly level: number;
  readonly text: string;
  readonly line: number;
}

const headingLine = /^(#{1,6})[ \t]+(.+?)[ \t]*$/;

const fence = /^[ \t]*(```|~~~)/;

const named = (heading: string) => heading.replace(/^#+[ \t]*/, "").trim();

const clean = (text: string) => text.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();

/** The index of the front matter's closing `---`, or -1 when the page has none. */
const frontMatterEnd = (lines: ReadonlyArray<string>) => {
  if (lines[0]?.trimEnd() !== "---") return -1;

  for (let index = 1; index < lines.length; index++) {
    if (lines[index]?.trimEnd() === "---") return index;
  }

  return -1;
};

/** Whether each line is inside a fenced code block, or is its fence. */
const fenced = (lines: ReadonlyArray<string>) => {
  const inside: Array<boolean> = [];
  let open = false;

  for (const line of lines) {
    if (fence.test(line)) {
      inside.push(true);
      open = !open;
    } else {
      inside.push(open);
    }
  }

  return inside;
};

/** Every heading outside front matter and fences, in order. */
const headingsOf = (lines: ReadonlyArray<string>) => {
  const inside = fenced(lines);
  const found: Array<Heading> = [];

  for (let line = frontMatterEnd(lines) + 1; line < lines.length; line++) {
    if (inside[line] === true) continue;

    const match = headingLine.exec((lines[line] ?? "").replace(/\r$/, ""));

    if (match?.[1] !== undefined && match[2] !== undefined)
      found.push({ level: match[1].length, text: match[2], line });
  }

  return found;
};

/** The line where the heading at `index` ends: the next heading of its level or higher, or the end. */
const sectionEnd = (
  headings: ReadonlyArray<Heading>,
  index: number,
  total: number,
) => {
  const level = Math.min(headings[index]?.level ?? 3, 3);

  for (let next = index + 1; next < headings.length; next++) {
    const heading = headings[next];

    if (heading !== undefined && heading.level <= level) return heading.line;
  }

  return total;
};

/** The page with `text` as its `### <heading>` entry, or as its body when there's no heading. */
export const rewrite = (
  markdown: string,
  heading: string | undefined,
  text: string,
): string => {
  const body = clean(text);
  const lines = markdown.split("\n");

  if (heading === undefined) {
    const title = headingsOf(lines).find((found) => found.level === 1);
    const end = frontMatterEnd(lines);

    const prefix = (
      title === undefined
        ? lines.slice(0, end + 1)
        : lines.slice(0, title.line + 1)
    ).join("\n");

    if (prefix === "") return body === "" ? "" : `${body}\n`;

    return body === "" ? `${prefix}\n` : `${prefix}\n\n${body}\n`;
  }

  const name = named(heading);
  const headings = headingsOf(lines);

  const index = headings.findIndex(
    (found) => found.level === 3 && found.text === name,
  );

  const entry = headings[index];

  const section = [
    `### ${name}`,
    ...(body === "" ? [] : ["", ...body.split("\n")]),
    "",
  ];

  if (entry === undefined) {
    const separated = markdown === "" || markdown.endsWith("\n\n");
    const ended = markdown === "" || markdown.endsWith("\n");

    return `${markdown}${ended ? "" : "\n"}${separated ? "" : "\n"}${section.join("\n")}`;
  }

  return [
    ...lines.slice(0, entry.line),
    ...section,
    ...lines.slice(sectionEnd(headings, index, lines.length)),
  ].join("\n");
};

/** The page after one proposal lands on it: a new page is the text whole, anything else replaces its entry. */
export const apply = (markdown: string, proposal: Written): string =>
  proposal.kind === "new-page"
    ? proposal.text.endsWith("\n")
      ? proposal.text
      : `${proposal.text}\n`
    : rewrite(markdown, proposal.heading, proposal.text);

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
