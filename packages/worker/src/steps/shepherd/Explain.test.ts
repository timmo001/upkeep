/**
 * A held fix's explanation as properties: whatever block the agent sends over
 * whatever diff, each changed file is placed once and every note sits inside
 * a hunk, and nothing anyone else wrote can open a card, a fold, a picture or
 * a heading.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { codeSpans } from "@upkeep/api/held/code-spans";
import { expect } from "bun:test";
import { explain, hunksOf, inHunk, itemOf } from "./Explain.ts";
import { keyOf, type EventKind, type Noticed } from "./PullRequests.ts";
import type * as Talk from "./Talk.ts";

const names = ["src/menu.ts", "src/row.ts", "docs/usage.md", "old.ts"] as const;

const line = gen.constantFrom(" ", "+", "-");

/** A hunk as its gap after the one before, at least git's own, and its lines. */
const hunk = gen.record({
  gap: gen.int({ min: 7, max: 20 }),
  lines: gen.array(line, { minLength: 1, maxLength: 8 }),
});

const changedFile = gen.record({
  name: gen.constantFrom(...names),
  hunks: gen.array(hunk, { minLength: 1, maxLength: 3 }),
});

const changedFiles = gen.uniqueArray(changedFile, {
  minLength: 1,
  maxLength: 4,
  by: (file) => file.name,
});

interface Changed {
  readonly name: string;
  readonly hunks: ReadonlyArray<{
    readonly gap: number;
    readonly lines: ReadonlyArray<string>;
  }>;
}

const diffOf = (files: ReadonlyArray<Changed>) =>
  files
    .map((file) => {
      let oldAt = 1;
      let newAt = 1;

      const hunks = file.hunks.map(({ gap, lines }) => {
        oldAt += gap;
        newAt += gap;

        const oldCount = lines.filter((each) => each !== "+").length;
        const newCount = lines.filter((each) => each !== "-").length;
        const header = `@@ -${oldCount === 0 ? oldAt - 1 : oldAt},${oldCount} +${newCount === 0 ? newAt - 1 : newAt},${newCount} @@`;

        oldAt += oldCount;
        newAt += newCount;

        return [header, ...lines.map((each) => `${each}code`)].join("\n");
      });

      return [
        `diff --git a/${file.name} b/${file.name}`,
        `--- a/${file.name}`,
        `+++ b/${file.name}`,
        ...hunks,
      ].join("\n");
    })
    .join("\n")
    .concat("\n");

/** What could open a card, a fold, a picture or a heading, or break out of a line. */
const hostile = gen.stringOf(
  gen.constantFrom(
    ":::question",
    ":::",
    "\n",
    " ",
    "<details>",
    "</details>",
    "<summary>x</summary>",
    "<img src=x>",
    "![x](y)",
    "# ",
    "## Heading",
    "```",
    "`",
    "[a](https://x.test)",
    "\\",
    "<!--",
    "&lt;",
    "- [ ] ",
    "words",
    "#12",
    "\u2014",
  ),
  { maxLength: 12 },
);

const anyNote = gen.record({
  lineStart: gen.int({ min: -2, max: 90 }),
  length: gen.int({ min: -1, max: 6 }),
  side: gen.constantFrom("new", "old", "sideways"),
  item: gen.array(gen.int({ min: -1, max: 6 }), { maxLength: 3 }),
  text: hostile,
});

const anyFile = gen.record({
  file: gen.constantFrom(...names, "./src/row.ts", "b/old.ts", "nowhere.ts"),
  summary: hostile,
  notes: gen.array(anyNote, { maxLength: 4 }),
});

const anyChapter = gen.record({
  title: hostile,
  overview: hostile,
  files: gen.array(anyFile, { maxLength: 3 }),
});

const anyItem = gen.record({
  kind: gen.constantFrom<EventKind>(
    "thread",
    "comment",
    "review",
    "check",
    "conflict",
    "feedback",
  ),
  path: gen.option(gen.constantFrom(...names, "gone.ts")),
  line: gen.int({ min: 1, max: 90 }),
  body: hostile,
});

const scenario = gen.record({
  files: changedFiles,
  chapters: gen.array(anyChapter, { maxLength: 3 }),
  items: gen.array(anyItem, { maxLength: 4 }),
  block: gen.constantFrom("whole", "whole", "broken", "missing"),
  text: hostile,
  after: gen.option(changedFiles),
});

const run = (input: {
  readonly files: ReadonlyArray<Changed>;
  readonly chapters: ReadonlyArray<unknown>;
  readonly items: ReadonlyArray<{
    readonly kind: EventKind;
    readonly path: string | null;
    readonly line: number;
    readonly body: string;
  }>;
  readonly block: string;
  readonly text: string;
  readonly after: ReadonlyArray<Changed> | null;
}) => {
  const { text } = input;

  const items: ReadonlyArray<Talk.Item> = input.items.map((each, at) =>
    itemOf({
      key: keyOf("a/b", 1, each.kind, String(at)),
      kind: each.kind,
      title: each.body,
      url: "https://github.com/a/b/pull/1",
      author: "someone",
      trusted: true,
      at: 0,
      ...(each.path !== null && { path: each.path, line: each.line }),
    } satisfies Noticed),
  );

  const json = JSON.stringify({
    chapters: input.chapters,
    unchanged: [{ item: 1, why: text }],
  });

  const block =
    input.block === "missing"
      ? ""
      : `\`\`\`guide\n${input.block === "broken" ? json.slice(1) : json}\n\`\`\``;

  return explain({
    repo: "a/b",
    number: 1,
    url: "https://github.com/a/b/pull/1",
    branch: "fix",
    diff: diffOf(input.files),
    subjects: [text],
    summary: text,
    said: `${text}\n${block}`,
    items,
    handled: [],
    // Every other item is a person's, so their text goes through both lists
    talk: items.map((item, at) => ({
      key: item.key,
      action: at % 2 === 0 ? ("reply" as const) : ("tell" as const),
      text,
    })),
    voices: new Map(
      items.map((item, at) => [
        item.key,
        at % 2 === 0
          ? { of: "bot-thread" as const }
          : { of: "person" as const, person: null },
      ]),
    ),
    posting: new Set(items.map((item) => item.key)),
    resolving: new Set(),
    after: input.after === null ? undefined : diffOf(input.after),
    waits: {
      row: text,
      setting: "standard",
      stop: text,
      failedCheck: false,
      openPoints: false,
    },
    evidence: text,
    check: { command: text, passed: false, summary: text },
    review: { open: true, notes: text },
  });
};

propTest(
  "whatever the block and the diff, each file is placed once and each note sits in a hunk",
  property(scenario, (input) => {
    const made = run({
      ...input,
      chapters: input.chapters.map((chapter) => ({
        ...chapter,
        files: chapter.files.map((file) => ({
          ...file,
          notes: file.notes.map((note) => ({
            ...note,
            lineEnd: note.lineStart + note.length,
          })),
        })),
      })),
    });

    const files = made?.chapters.flatMap((chapter) => chapter.files) ?? [];
    const diff = diffOf(input.files);

    expect(files.map((file) => file.file).toSorted()).toEqual(
      input.files.map((file) => file.name).toSorted(),
    );

    for (const file of files) {
      const patch = diff
        .split(/^(?=diff --git )/m)
        .find((part) => part.startsWith(`diff --git a/${file.file} `));

      for (const note of file.notes)
        expect(
          inHunk(hunksOf(patch ?? ""), note.side, note.lineStart, note.lineEnd),
        ).toBe(true);
    }
  }),
);

const inert = new RegExp(`\\\\[\\s\\S]|${codeSpans.source}`, "g");

/** The markdown with what can't mean anything, escaped characters and code spans, blanked to a letter. A span never leaves its line here, as every entry written is one line. */
const bare = (markdown: string) =>
  markdown
    .split("\n")
    .map((line) => line.replace(inert, "x"))
    .join("\n");

propTest(
  "nothing anyone wrote opens a card, a fold, a picture or a heading",
  property(scenario, (input) => {
    const made = run(input);
    const message = made?.message ?? "";

    // The folds are Upkeep's own, so they're taken off first
    expect(bare(message).match(/<details>/g)).toHaveLength(
      input.items.length === 0 ? 1 : 3,
    );

    const joined =
      made?.chapters.flatMap((chapter) => [
        chapter.overview,
        ...chapter.files.map((file) => file.summary),
      ]) ?? [];

    // Sentences set side by side leave no backtick to pair with another
    for (const each of joined) expect(bare(each)).not.toContain("`");

    const written = [
      message.replace(/^<\/?details>$|^<summary>[A-Za-z ]+<\/summary>$/gm, ""),
      made?.intent ?? "",
      made?.checks ?? "",
      ...joined,
    ];

    for (const each of written) {
      expect(bare(each)).not.toContain(":::");
      expect(bare(each)).not.toContain("<");
      expect(bare(each)).not.toContain("![");
      expect(bare(each)).not.toMatch(/^\s{0,3}#{1,6}\s/m);
    }

    // A chapter's title and a line note are drawn as plain text, where only a
    // new line could set a quote apart from who said it
    for (const chapter of made?.chapters ?? []) {
      expect(chapter.title).not.toContain("\n");

      for (const note of chapter.files.flatMap((file) => file.notes))
        for (const source of note.sources)
          expect(source.quote ?? "").not.toContain("\n");
    }
  }),
);
