/**
 * What one landing takes, as properties: landing in batches, each the next
 * landing's pick of what's left, gives the pages that applying the rows one at
 * a time in order gives, with no entry twice and no whole-page row beside
 * another row for its page inside a batch; and a failed commit or push is
 * told as a check's (a row can fix it) or as git's or the remote's (none can)
 * by what it prints; a refusal is a row's to answer for only when every
 * finding in it names exactly that row's own page file, and is told with the
 * check that failed and its first finding; and a finding the page
 * already had, wherever its line has moved to, isn't new with the row, and
 * likewise for the whole vault's check, by the page each finding names.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { named, nextLanding } from "@upkeep/api/wiki/landing";
import { rewrite } from "@upkeep/api/wiki/rewrite";
import { expect } from "bun:test";
import {
  broughtFindings,
  failedCheck,
  findingsOf,
  isCheckFailure,
  newFindings,
  ownFindings,
} from "./landing.ts";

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

const noise = [
  "hk: pre-push markdownlint",
  "Summary: 1 issue in 1 file",
  "See /x/.git/hk/output.log for full command output",
  "error: failed to push some refs to 'git@example.com:x/y.git'",
];

/** A page's path, from a few names so pages often share a tail or a head. */
const pageOf = gen
  .array(gen.constantFrom("a", "b", "notes", "interests", "repos"), {
    minLength: 1,
    maxLength: 3,
  })
  .map((parts) => parts.join("/"));

const vaultAt = gen.constantFrom("", "wiki/");

/** Each way a finding can name a file that isn't the row's, beside the row's own. */
const namings = [
  "its own file",
  "the same name deeper",
  "a page below it",
  "a longer name",
  "another vault folder",
  "any other page",
] as const;

const fileFor = (
  naming: (typeof namings)[number],
  page: string,
  vault: string,
  other: string,
) => {
  switch (naming) {
    case "its own file":
      return `${vault}${page}.md`;
    case "the same name deeper":
      return `${vault}notes/${page}.md`;
    case "a page below it":
      return `${vault}${page}/b.md`;
    case "a longer name":
      return `${vault}${page}b.md`;
    case "another vault folder":
      return `${vault === "" ? "wiki/" : ""}${page}.md`;
    case "any other page":
      return `${vault}${other}.md`;
  }
};

const printed = (file: string, check: boolean, line: number) =>
  check
    ? `${file}: no frontmatter`
    : `${file}:${line}:7 error MD033/no-inline-html Inline HTML [Element: x]`;

propTest(
  "a row owns a refusal only when every finding names exactly its own page file, whichever check printed it",
  property(
    pageOf,
    vaultAt,
    gen.array(
      gen.tuple(
        gen.constantFrom(
          ...namings,
          "its own file",
          "its own file",
          "its own file",
        ),
        pageOf,
        gen.bool(),
        gen.int({ min: 1, max: 30 }),
      ),
      { minLength: 0, maxLength: 3 },
    ),
    gen.array(gen.constantFrom(...noise), { minLength: 0, maxLength: 3 }),
    (page, vault, found, quiet, cx) => {
      const file = `${vault}${page}.md`;

      const files = found.map(([naming, other]) =>
        fileFor(naming, page, vault, other),
      );

      const lines = [
        ...quiet,
        ...found.map(([, , check, line], at) =>
          printed(files[at] ?? "", check, line),
        ),
      ];

      const owned = files.length > 0 && files.every((each) => each === file);

      cx.collect(owned ? "own" : "not own");

      expect(ownFindings(lines.join("\n"), file) !== undefined).toBe(owned);

      const output = lines.join("\n");
      const told = failedCheck("git push", findingsOf(output), output);

      if (files.length > 0) {
        expect(told).toContain(
          printed(files[0] ?? "", found[0]?.[2] ?? false, found[0]?.[3] ?? 1),
        );
        expect(told).toStartWith(
          found[0]?.[2] === true
            ? "git push failed: "
            : "markdownlint failed: ",
        );

        for (const line of quiet) expect(told).not.toContain(line);
      }
    },
  ).cover("own", 5),
);

const whats = [
  "MD033/no-inline-html Inline HTML [Element: x]",
  "MD001/heading-increment Heading levels should only increment by one level at a time",
  "MD034/no-bare-urls Bare URL used",
];

propTest(
  "the findings new with a row are what it added to the page, wherever their lines are",
  property(
    gen.array(gen.constantFrom(...whats), { minLength: 0, maxLength: 3 }),
    gen.array(gen.constantFrom(...whats), { minLength: 0, maxLength: 3 }),
    gen.int({ min: 1, max: 20 }),
    gen.int({ min: 1, max: 20 }),
    (before, added, was, now) => {
      const printedAt = (each: ReadonlyArray<string>, line: number) =>
        findingsOf(
          each.map((what) => `wiki/a.md:${line}:1 error ${what}`).join("\n"),
        );

      const fresh = newFindings(
        printedAt([...before, ...added], now),
        printedAt(before, was),
      );

      expect(fresh.map((found) => found.what).toSorted()).toEqual(
        added.toSorted(),
      );
    },
  ),
);

propTest(
  "the findings a change brings to the vault are those its pages did not have, wherever their lines are",
  property(
    gen.array(
      gen.tuple(gen.constantFrom("a", "b"), gen.constantFrom(...whats)),
      {
        minLength: 0,
        maxLength: 4,
      },
    ),
    gen.array(
      gen.tuple(gen.constantFrom("a", "b"), gen.constantFrom(...whats)),
      {
        minLength: 0,
        maxLength: 3,
      },
    ),
    gen.int({ min: 1, max: 20 }),
    gen.int({ min: 1, max: 20 }),
    (before, added, was, now) => {
      const printedAt = (
        each: ReadonlyArray<readonly [string, string]>,
        line: number,
      ) =>
        findingsOf(
          each
            .map(([page, what]) => `wiki/${page}.md:${line}:1 error ${what}`)
            .join("\n"),
        );

      const brought = broughtFindings(
        printedAt([...before, ...added], now),
        printedAt(before, was),
      );

      expect(
        brought.map((found) => `${found.file} ${found.what}`).toSorted(),
      ).toEqual(
        added.map(([page, what]) => `wiki/${page}.md ${what}`).toSorted(),
      );
    },
  ),
);
