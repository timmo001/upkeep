/**
 * Which branches drift rebases, and when. A branch is only ever rebased
 * onto a parent that is in step; parents come first; a parent that isn't a
 * branch or a loop is a problem, not a crash; and one flagged but still
 * stuck isn't found again until a day has passed. Properties over generated
 * chains, plus the cases lifted from the old branch-drift job.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { Result } from "effect";
import {
  day,
  decodeBranchFile,
  heldFor,
  inOrder,
  standings,
  stuck,
  type BranchFile,
} from "./branches.ts";
import { groupFindings, subjectOf } from "../agent/index.ts";
import { RepoSlug } from "@upkeep/api/ids";

test("a branch file says own, or rebase with a parent, and nothing else", () => {
  expect(decodeBranchFile("mode: own")).toEqual(
    Result.succeed({ mode: "own" }),
  );
  expect(
    decodeBranchFile("mode: rebase\nparent: main\nignore:\n  - docs/**"),
  ).toEqual(
    Result.succeed({ mode: "rebase", parent: "main", ignore: ["docs/**"] }),
  );
  expect(Result.isFailure(decodeBranchFile("mode: rebase"))).toBe(true);
  expect(Result.isFailure(decodeBranchFile("mode: merge"))).toBe(true);
  expect(Result.isFailure(decodeBranchFile("mode: ["))).toBe(true);
});

const rebase = (parent: string): BranchFile => ({ mode: "rebase", parent });

test("parents come before their children, and bad parents are problems", () => {
  const { order, problems } = inOrder(
    new Map<string, BranchFile>([
      ["c", rebase("b")],
      ["b", rebase("a")],
      ["a", rebase("main")],
      ["lost", rebase("gone")],
      ["x", rebase("y")],
      ["y", rebase("x")],
      ["own", { mode: "own" }],
    ]),
    new Set(["main", "a", "b", "c", "lost", "x", "y", "own"]),
  );

  expect(order.map((entry) => entry.branch)).toEqual(["a", "b", "c"]);
  expect(problems.get("lost")).toContain("isn't a branch");
  expect(problems.get("x")).toContain("loop");
  expect(problems.get("y")).toContain("loop");
});

test("a branch stuck in Held is quiet for a day, and only then", () => {
  expect(stuck(0, true, day - 1)).toBe(true);
  expect(stuck(0, true, day)).toBe(false);
  expect(stuck(0, false, 1)).toBe(false);
  expect(stuck(undefined, true, 1)).toBe(false);
});

test("only a change held for a branch makes that branch quiet, not one for another branch of the repository", () => {
  const repo = RepoSlug.make("timmo001/dotfiles");

  // The subject the agent step really holds a drift branch's review under: no kinds split
  const itemFor = (branch: string, where = repo) => {
    const [group] = groupFindings(
      [
        {
          key: `drift:${where}:branch:${branch}`,
          kind: "branch",
          summary: `${branch} is behind`,
          repo: where,
          data: { ref: branch, rewrite: true },
        },
      ],
      where,
      false,
    );

    return {
      about: {
        repo: where,
        subject: subjectOf("drift-branches", 1, group ?? { findings: [] }),
      },
    };
  };

  const open = [itemFor("distro/arch-station")];

  expect(heldFor(open[0] ?? itemFor(""), repo, "distro/arch-station")).toBe(
    true,
  );

  const quiet = (branch: string) =>
    standings([{ branch, parent: "main", ignore: [] }], {
      behind: () => 3,
      foundAt: () => 0,
      held: (entry) => open.some((item) => heldFor(item, repo, entry.branch)),
      undone: () => false,
      now: 1,
    })[0]?.[1].kind;

  expect(quiet("distro/arch-station")).toBe("quiet");
  expect(quiet("distro/ubuntu-server")).toBe("behind");
  expect(
    standings([{ branch: "distro/cloud", parent: "main", ignore: [] }], {
      behind: () => 3,
      foundAt: () => 0,
      held: () => false,
      undone: () => true,
      now: 1,
    })[0]?.[1].kind,
  ).toBe("undone");
  expect(
    heldFor(
      itemFor("distro/arch-station", RepoSlug.make("timmo001/other")),
      repo,
      "distro/arch-station",
    ),
  ).toBe(false);
  expect(heldFor({ about: { repo } }, repo, "distro/arch-station")).toBe(false);
});

propTest(
  "a stuck branch is found at most once in 24 hours, and a repeat is found again only after the day",
  property(
    gen.int({ min: 1, max: 3 }),
    gen.array(gen.int({ min: 0, max: 3 * day }), {
      minLength: 1,
      maxLength: 8,
    }),
    (behindBy, gaps) => {
      const entry = { branch: "feat", parent: "main", ignore: [] };

      let foundAt: number | undefined;
      let now = 0;
      let lastFound: number | undefined;

      for (const gap of gaps.toSorted((x, y) => x - y)) {
        now = gap;

        const standing = standings([entry], {
          behind: () => behindBy,
          foundAt: () => foundAt,
          held: () => true,
          undone: () => false,
          now,
        })[0]?.[1];

        if (standing?.kind === "behind") {
          // Found again only once a day has passed since the last time
          expect(lastFound === undefined || now - lastFound >= day).toBe(true);
          foundAt = now;
          lastFound = now;
        } else expect(standing?.kind).toBe("quiet");
      }
    },
  ),
);

const names = ["a", "b", "c", "d", "e"];

/** A chain or fan of up to five branches, each following an earlier one or main. */
const tree = gen.array(gen.int({ min: 0, max: 4 }), {
  minLength: 1,
  maxLength: 5,
});

const behindSet = gen.array(gen.int({ min: 0, max: 2 }), {
  minLength: 5,
  maxLength: 5,
});

const build = (parents: ReadonlyArray<number>) => {
  const files = new Map<string, BranchFile>();

  parents.forEach((parent, index) => {
    const name = names[index] ?? "";
    const target = parent >= index ? "main" : (names[parent] ?? "main");

    files.set(name, rebase(target));
  });

  return {
    files,
    branches: new Set(["main", ...files.keys()]),
  };
};

propTest(
  "a branch is only rebased onto a parent in step, and parents are checked first",
  property(tree, behindSet, gen.bool(), (parents, behinds, held) => {
    const { files, branches } = build(parents);
    const { order } = inOrder(files, branches);

    const standing = standings(order, {
      behind: (entry) => behinds[names.indexOf(entry.branch)] ?? 0,
      foundAt: () => 0,
      held: () => held,
      undone: () => false,
      now: 1,
    });

    const seen = new Map<string, string>();

    for (const [entry, state] of standing) {
      const before = seen.get(entry.parent);

      // The parent is checked before the child, unless it's main
      if (entry.parent !== "main") expect(before).toBeDefined();

      if (state.kind === "behind")
        expect(before === undefined || before === "in-step").toBe(true);

      if (before !== undefined && before !== "in-step")
        expect(state.kind).toBe("waiting");

      seen.set(entry.branch, state.kind);
    }

    expect(standing).toHaveLength(order.length);
  }),
);

propTest(
  "every managed branch is ordered or a problem, never lost",
  property(tree, (parents) => {
    const { files, branches } = build(parents);
    const { order, problems } = inOrder(files, branches);

    expect(order.length + problems.size).toBe(files.size);

    const placed = new Set<string>();

    for (const entry of order) {
      if (entry.parent !== "main") expect(placed.has(entry.parent)).toBe(true);

      placed.add(entry.branch);
    }
  }),
);
