/**
 * What a wiki proposal would change, as a unified diff for `gw-code`: the
 * section of the page as it is now against how it would read with the
 * proposal. Pure: strings in, a patch out. The server's own `rewrite` does
 * the real replacing when a change lands, but a package never imports
 * another's source, so this reads the same sections the same way (a `###`
 * entry, or with no heading the body after the page's title) and shows the
 * one section rather than the whole page.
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

/** Every heading outside front matter and fences: its level, text and line. */
const headingsOf = (lines: ReadonlyArray<string>) => {
  const found: Array<{ level: number; text: string; line: number }> = [];
  let open = false;

  for (let line = frontMatterEnd(lines) + 1; line < lines.length; line++) {
    const text = (lines[line] ?? "").replace(/\r$/, "");

    if (fence.test(text)) {
      open = !open;
      continue;
    }

    const match = open ? null : headingLine.exec(text);

    if (match?.[1] !== undefined && match[2] !== undefined)
      found.push({ level: match[1].length, text: match[2], line });
  }

  return found;
};

/** The section a proposal replaces, and what it would read as. `markdown` is undefined for a page that doesn't exist yet. */
export const changeOf = (
  markdown: string | undefined,
  heading: string | undefined,
  text: string,
): Change => {
  const body = clean(text);
  const lines = markdown === undefined ? [] : markdown.split("\n");

  if (heading === undefined) {
    const title = headingsOf(lines).find((found) => found.level === 1);

    const start =
      title === undefined ? frontMatterEnd(lines) + 1 : title.line + 1;

    const rest = lines.slice(start);
    const skipped = rest.findIndex((line) => line.trim() !== "");

    return {
      before: clean(skipped === -1 ? "" : rest.slice(skipped).join("\n")),
      after: body,
      line: start + Math.max(skipped, 0),
    };
  }

  const name = named(heading);
  const headings = headingsOf(lines);

  const index = headings.findIndex(
    (found) => found.level === 3 && found.text === name,
  );

  const entry = headings[index];
  const after = body === "" ? `### ${name}` : `### ${name}\n\n${body}`;

  if (entry === undefined) return { before: "", after, line: lines.length };

  const next = headings
    .slice(index + 1)
    .find((found) => found.level <= 3)?.line;

  return {
    before: clean(lines.slice(entry.line, next ?? lines.length).join("\n")),
    after,
    line: entry.line,
  };
};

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
