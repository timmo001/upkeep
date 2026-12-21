/**
 * How a commit in the right column is marked, as properties: outside Upkeep's
 * own repository, or with no answer from GitHub about the server's build, it
 * is only `pushed`; inside it, `not-live` exactly when the server's build
 * lacks it, and `live` otherwise, naming the machines whose build lacks it
 * still. And how GitHub's reply is read into a commit.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { RepoSlug } from "@upkeep/api/ids";
import { upkeepRepo } from "@upkeep/api/sidebar";
import {
  type Builds,
  cursorText,
  mark,
  newestFirst,
  pageOf,
  parseCursor,
  type Read,
  readOf,
} from "./commits.ts";

const other = RepoSlug.make("timmo001/skills");

const shas = ["a1", "b2", "c3", "d4", "e5", "f6"];

const reads = gen.array(
  gen.record({
    repo: gen.constantFrom(upkeepRepo, other),
    sha: gen.constantFrom(...shas),
    at: gen.int({ min: 0, max: 1000 }),
  }),
  { maxLength: 20 },
);

const readOfPart = (part: {
  repo: RepoSlug;
  sha: string;
  at: number;
}): Read => ({
  ...part,
  subject: "A change",
  author: "me",
  url: `https://github.com/${part.repo}/commit/${part.sha}`,
});

const sets = gen.array(gen.constantFrom(...shas), { maxLength: 6 });

const builds = (
  server: ReadonlyArray<string> | undefined,
  machine: ReadonlyArray<string> | undefined,
): Builds => ({
  server: "0.0.0.r1.gabcdef0",
  serverMissing: server === undefined ? undefined : new Set(server),
  machines: [
    {
      name: "laptop",
      missing: machine === undefined ? undefined : new Set(machine),
    },
  ],
});

propTest(
  "commits outside Upkeep's repository are only pushed, whatever the builds lack",
  property(
    gen.record({ given: reads, server: sets, machine: sets }),
    ({ given, server, machine }) => {
      const marked = mark(
        given.filter((part) => part.repo === other).map(readOfPart),
        builds(server, machine),
      );

      expect(marked.every((commit) => commit.standing === "pushed")).toBe(true);
    },
  ),
);

propTest(
  "with no answer about the server's build every commit is only pushed",
  property(
    gen.record({ given: reads, machine: sets }),
    ({ given, machine }) => {
      expect(
        mark(given.map(readOfPart), builds(undefined, machine)).every(
          (commit) => commit.standing === "pushed",
        ),
      ).toBe(true);
      expect(
        mark(given.map(readOfPart), undefined).every(
          (commit) => commit.standing === "pushed",
        ),
      ).toBe(true);
    },
  ),
);

propTest(
  "in Upkeep's repository a commit is not live exactly when the server's build lacks it, and live ones name the machines behind",
  property(
    gen.record({ given: reads, server: sets, machine: sets }),
    ({ given, server, machine }) => {
      const marked = mark(
        given.filter((part) => part.repo === upkeepRepo).map(readOfPart),
        builds(server, machine),
      );

      for (const commit of marked) {
        expect(commit.standing === "not-live").toBe(
          server.includes(commit.sha),
        );

        if (commit.standing === "live") {
          expect(commit.build).toBe("0.0.0.r1.gabcdef0");
          expect(commit.behind?.length ?? 0).toBe(
            machine.includes(commit.sha) ? 1 : 0,
          );
        } else {
          expect(commit.behind).toBeUndefined();
        }
      }
    },
  ),
);

propTest(
  "commits list newest first, and those at the same time keep the order they were read in",
  property(reads, (given) => {
    const read = given.map(readOfPart);
    const sorted = newestFirst(mark(read, undefined));

    expect(sorted.map((commit) => commit.at)).toEqual(
      sorted.map((commit) => commit.at).toSorted((a, b) => b - a),
    );

    for (const at of new Set(read.map((commit) => commit.at)))
      expect(
        sorted.filter((commit) => commit.at === at).map((commit) => commit.sha),
      ).toEqual(
        read.filter((commit) => commit.at === at).map((commit) => commit.sha),
      );
  }),
);

test("a commit as GitHub replies is read to its first line, author and time", () => {
  const read = readOf(upkeepRepo, {
    sha: "abc",
    html_url: "https://github.com/timmo001/upkeep/commit/abc",
    commit: {
      message: "Fix the thing\n\nLonger words",
      author: { name: "Aidan", date: "2026-12-18T12:00:00Z" },
      committer: { date: "2026-12-18T13:00:00Z" },
    },
    author: { login: "timmo001" },
  });

  expect(read).toEqual({
    repo: upkeepRepo,
    sha: "abc",
    subject: "Fix the thing",
    author: "timmo001",
    at: Date.parse("2026-12-18T13:00:00Z"),
    url: "https://github.com/timmo001/upkeep/commit/abc",
  });
});

const shaFor = (index: number) => index.toString(16).padStart(8, "0");

propTest(
  "pages of any size join up to the whole list, each cursor is read back, and only the last has no next",
  property(
    gen.record({
      times: gen.array(gen.int({ min: 0, max: 5 }), { maxLength: 40 }),
      limit: gen.int({ min: 1, max: 12 }),
    }),
    ({ times, limit }) => {
      const sorted = times
        .map((step, index) => ({ at: 1000 - step, sha: shaFor(index) }))
        .toSorted((a, b) => b.at - a.at);

      const joined: Array<string> = [];
      let before: ReturnType<typeof parseCursor>;

      for (let turn = 0; turn <= sorted.length; turn++) {
        const page = pageOf(sorted, before, limit);

        joined.push(...page.commits.map((commit) => commit.sha));

        if (page.next === undefined) {
          expect(joined).toEqual(sorted.map((commit) => commit.sha));

          return;
        }

        expect(page.commits).toHaveLength(limit);

        before = parseCursor(page.next);

        expect(before).toBeDefined();
      }

      throw new Error("the pages never ended");
    },
  ),
);

test("a cursor is only what cursorText writes", () => {
  expect(parseCursor(cursorText({ at: 1234, sha: "abcdef01" }))).toEqual({
    at: 1234,
    sha: "abcdef01",
  });
  expect(parseCursor("")).toBeUndefined();
  expect(parseCursor("12.zz")).toBeUndefined();
  expect(parseCursor("-1.abcdef01")).toBeUndefined();
  expect(parseCursor("12.abcdef01;drop")).toBeUndefined();
});
