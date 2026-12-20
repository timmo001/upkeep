/**
 * What one landing takes, as properties: landing in batches, each the next
 * landing's pick of what's left, gives the pages that applying the rows one at
 * a time in order gives, with no entry twice and no whole-page row beside
 * another row for its page inside a batch; and a failed commit or push is
 * told as a check's (a row can fix it) or as git's or the remote's (none can)
 * by what it prints; and a refusal is a row's to answer for only when every
 * markdownlint finding in it names that row's own page.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import {
  findingOf,
  isCheckFailure,
  nextLanding,
  ownFinding,
} from "./landing.ts";
import { named, rewrite } from "./rewrite.ts";

interface Row {
  readonly id: number;
  readonly path: string;
  readonly kind: "fix" | "decision" | "new-page";
  readonly heading: string | null;
  readonly text: string;
}

const rowOf = gen.record({
  path: gen.constantFrom("a", "b", "c"),
  kind: gen.constantFrom("fix", "decision", "new-page"),
  heading: gen.constantFrom(null, "Alpha", "### Alpha", "Beta", "Gamma"),
  text: gen.constantFrom("one", "two", "three", "- four"),
});

/** The proposed rows in order, each with its place as an id. */
const rowsOf = gen
  .array(rowOf, { minLength: 0, maxLength: 12 })
  .map((rows) => rows.map((row, id): Row => ({ ...row, id })));

const start = (): Map<string, string> =>
  new Map([
    ["a", "# A\n\nStart.\n\n### Alpha\n\nOld alpha.\n"],
    ["b", "# B\n\nStart.\n"],
  ]);

/** The page as landing writes it: a new page is its text, any other change a rewrite. */
const apply = (pages: Map<string, string>, row: Row) =>
  pages.set(
    row.path,
    row.kind === "new-page"
      ? `${row.text}\n`
      : rewrite(pages.get(row.path) ?? "", row.heading ?? undefined, row.text),
  );

const batchesOf = (rows: ReadonlyArray<Row>) => {
  const batches: Array<ReadonlyArray<Row>> = [];
  let rest = rows;

  while (rest.length > 0) {
    const batch = nextLanding(rest);

    expect(batch.length).toBeGreaterThan(0);

    batches.push(batch);
    rest = rest.filter((row) => !batch.includes(row));
  }

  return batches;
};

propTest(
  "landing in batches gives the pages that landing one at a time gives",
  property(rowsOf, (rows, cx) => {
    const batches = batchesOf(rows);

    cx.collect(batches.length > 1 ? "needed several landings" : "one landing");

    const together = start();
    const alone = start();

    for (const batch of batches) for (const row of batch) apply(together, row);

    for (const row of rows) apply(alone, row);

    expect(Object.fromEntries(together)).toEqual(Object.fromEntries(alone));
  }).cover("needed several landings", 20),
);

propTest(
  "a batch holds no entry twice and no whole-page row beside another for its page",
  property(rowsOf, (rows) => {
    for (const batch of batchesOf(rows)) {
      const seen = new Set<string>();
      const counts = new Map<string, number>();

      for (const row of batch) {
        const whole = row.kind === "new-page" || row.heading === null;
        const entry = `${row.path}\0${whole ? "" : named(row.heading ?? "")}`;

        expect(seen.has(entry)).toBe(false);
        seen.add(entry);
        counts.set(row.path, (counts.get(row.path) ?? 0) + 1);
      }

      for (const row of batch)
        if (row.kind === "new-page" || row.heading === null)
          expect(counts.get(row.path)).toBe(1);
    }
  }),
);

propTest(
  "every row lands once, each page's rows in the order they were proposed",
  property(rowsOf, (rows) => {
    const landed = batchesOf(rows).flat();

    expect(landed.map((row) => row.id).toSorted((a, b) => a - b)).toEqual(
      rows.map((row) => row.id),
    );

    for (const path of ["a", "b", "c"])
      expect(landed.filter((row) => row.path === path)).toEqual(
        rows.filter((row) => row.path === path),
      );
  }),
);

const ofHook = [
  "markdownlint: MD033/no-inline-html: <platform>",
  "hk: pre-push failed",
  "wiki/repos/timmo001/timmo.dev.md:12:5 MD033",
  "check:wiki: repos/timmo001/files has no front matter",
];

const ofGit = [
  "fatal: Could not read from remote repository.",
  "To git@github.com:timmo001/obsidian-notes.git",
  " ! [remote rejected] main -> main (pre-receive hook declined)",
  "! [rejected]        main -> main (fetch first)",
  "error: could not lock config file .git/config",
];

propTest(
  "a failure is a check's unless git or the remote says it is theirs",
  property(
    gen.array(gen.constantFrom(...ofHook), { minLength: 1, maxLength: 3 }),
    gen.array(gen.constantFrom(...ofGit), { minLength: 0, maxLength: 2 }),
    gen.int({ min: 0, max: 3 }),
    (hook, git, at, cx) => {
      const lines = [...hook];

      lines.splice(Math.min(at, lines.length), 0, ...git);
      cx.collect(git.length === 0 ? "a check" : "git or the remote");

      expect(isCheckFailure(lines.join("\n"))).toBe(git.length === 0);
    },
  ).cover("a check", 20),
);

const own = [
  "wiki/repos/a.md:3:1 error MD033/no-inline-html Inline HTML [Element: x]",
  "repos/a.md:9 error MD001/heading-increment Heading levels should only increment",
];

const other = [
  "wiki/repos/ab.md:3:1 error MD033/no-inline-html Inline HTML [Element: x]",
  "wiki/xrepos/a.md:3:1 error MD033/no-inline-html Inline HTML [Element: x]",
  "wiki/notes/broken.md:2:5 error MD034/no-bare-urls Bare URL used",
];

const noise = [
  "hk: pre-push markdownlint",
  "Summary: 1 issue in 1 file",
  "See /x/.git/hk/output.log for full command output",
  "error: failed to push some refs to 'git@example.com:x/y.git'",
];

propTest(
  "a row owns a refusal only when every finding names its own page, and the finding drops the noise",
  property(
    gen.array(gen.constantFrom(...own), { minLength: 0, maxLength: 2 }),
    gen.array(gen.constantFrom(...other), { minLength: 0, maxLength: 2 }),
    gen.array(gen.constantFrom(...noise), { minLength: 0, maxLength: 3 }),
    (mine, theirs, quiet, cx) => {
      const lines = [...quiet, ...mine, ...theirs].toSorted();
      const found = ownFinding(lines.join("\n"), "repos/a");
      const owned = mine.length > 0 && theirs.length === 0;

      cx.collect(owned ? "own" : "not own");

      expect(found !== undefined).toBe(owned);

      if (mine.length + theirs.length > 0)
        for (const line of quiet)
          expect(findingOf(lines.join("\n"))).not.toContain(line);
    },
  ).cover("own", 10),
);
