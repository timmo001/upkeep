/** How Shepherd's Inbox messages read, and how your answers to held fixes are taken. */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { BunServices } from "@effect/platform-bun";
import type { Api, Domain } from "@upkeep/api";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Option, Path, type Scope } from "effect";
import { run } from "./Command";
import {
  bodyOf,
  choicesOf,
  decisionOf,
  guideOf,
  type LayerFiles,
  type Links,
  reviewBodyOf,
  settledText,
  stackReviewDiff,
  verdictDecisionOf,
} from "./ShepherdReports";

const links: Links = {
  run: "https://upkeep.example/runs/01RUN",
};

const noLinks: Links = { run: null };

const pr = {
  id: "01PR",
  repo: "me/app",
  number: 7,
  branch: "tidy",
  title: "Tidy the menu",
  setting: "standard",
  override: null,
  hours: null,
  state: "watching",
  stopped: null,
  heldBy: null,
  heldAt: null,
  theirs: false,
  confirm: false,
  session: null,
  exported: false,
  thread: null,
  machine: null,
  reportThread: null,
  head: null,
  base: "main",
  stack: null,
  fork: null,
  forkWorker: null,
  attempts: 0,
  readMark: null,
  readAt: null,
  stale: false,
  lastEvent: null,
  waiting: 0,
  addedAt: 1,
  updatedAt: 1,
} satisfies Domain.ShepherdPr;

const fix = (
  outcome: Domain.ShepherdOutcome,
  commit: string | null,
): Api.ShepherdReport => {
  const one = layer(outcome, commit);

  return { ...one, layers: [one] };
};

const layer = (
  outcome: Domain.ShepherdOutcome,
  commit: string | null,
  on: Domain.ShepherdPr = pr,
) =>
  ({
    pr: on,
    fix: {
      run: "01RUN",
      pr: on.id,
      worker: "station",
      state: "done",
      row: "Check fix that changes behaviour",
      outcome,
      summary: "Fixed the failing test.\n\nThe menu now closes on Escape.",
      from: "aaaaaaa1",
      commit,
      pushed: outcome === "ship" || outcome === "show",
      evidence: "Ran the menu tests",
      agent: "openai/gpt-5#high",
      at: 1,
      endedAt: 2,
      reported: null,
      answer: null,
      note: null,
      settled: null,
      settledNote: null,
      talk: [],
      talked: false,
    },
    events: [],
  }) satisfies Api.ShepherdReport["layers"][number];

test("a held fix asks the question that fits what it can do", () => {
  expect(choicesOf(fix("ask", "bbbbbbb2").fix)).toEqual([
    "Approve",
    "Send back",
    "Drop",
  ]);
  expect(choicesOf(fix("ask", null).fix)).toEqual([
    "Agree, change nothing",
    "Send back",
  ]);
  expect(choicesOf(fix("follow-up", null).fix)).toEqual([
    "Fix it here",
    "Leave it",
  ]);

  const asked = bodyOf(fix("ask", "bbbbbbb2"), links, true);

  expect(asked).toContain(
    "### Ask: [me/app#7](https://github.com/me/app/pull/7)",
  );
  expect(asked).toContain("Push this fix to me/app#7?");
  expect(asked).toContain("- [ ] Approve");
  expect(asked).toContain(
    "[Run](https://upkeep.example/runs/01RUN) · The patch is attached.",
  );
  expect(asked).not.toContain("```");
  // The question comes last
  expect(asked.trimEnd().endsWith(":::")).toBe(true);
});

test("a held fix's guided review asks no question and says what its verdicts do", () => {
  const body = reviewBodyOf(
    fix("ask", "bbbbbbb2"),
    links,
    "https://upkeep.example/shepherd/01PR",
  );

  expect(body).toContain(
    "### Ask: [me/app#7](https://github.com/me/app/pull/7)",
  );
  expect(body).not.toContain(":::question");
  expect(body).not.toContain("attached");
  expect(
    body
      .trimEnd()
      .endsWith(
        "Approve pushes it to `tidy` on [me/app#7](https://github.com/me/app/pull/7), merged onto anything pushed since. Send feedback gives the next fix your notes, starting from this one. To drop it, use [its Shepherd page](https://upkeep.example/shepherd/01PR).",
      ),
  ).toBe(true);
});

test("Approve on a held fix's guided review pushes it, and Send feedback sends it back with your notes", () => {
  expect(verdictDecisionOf("approved", "I approved your review")).toEqual(
    Option.some({ answer: "approve" }),
  );
  expect(
    verdictDecisionOf("changes_requested", " Keep the timer shared \n"),
  ).toEqual(Option.some({ answer: "revise", note: "Keep the timer shared" }));
  expect(verdictDecisionOf("closed", "")).toEqual(Option.none());
});

test("a stack's held fix is one message, with a line for each layer and one question", () => {
  const above = { ...pr, id: "01UP", number: 8, branch: "tidy-more" };
  const bottom = layer("ask", null);
  const top = layer("ask", "ddddddd4", above);

  const asked = bodyOf({ ...bottom, layers: [bottom, top] }, noLinks, false);

  expect(asked).toContain("### Ask: me/app stack #7, #8");
  expect(asked).toContain(
    "- [me/app#7](https://github.com/me/app/pull/7): unchanged",
  );
  expect(asked).toContain(
    "- [me/app#8](https://github.com/me/app/pull/8): held [ddddddd](https://github.com/me/app/commit/ddddddd4)",
  );
  expect(asked).toContain(
    "Push this fix to every layer of me/app stack #7, #8?",
  );
  expect(asked).toContain("- [ ] Approve");
  expect(asked.match(/:::question/g)).toHaveLength(1);
});

test("a ship and a show are each one line, with their links", () => {
  const shipped = bodyOf(fix("ship", "ccccccc3"), noLinks, false);

  expect(shipped).toBe(
    "**Shipped** to [me/app#7](https://github.com/me/app/pull/7): [ccccccc](https://github.com/me/app/commit/ccccccc3) · `openai/gpt-5#high`. Fixed the failing test.",
  );

  const shown = bodyOf(fix("show", "ccccccc3"), links, true);

  expect(shown).toBe(
    "**Shown** on [me/app#7](https://github.com/me/app/pull/7): [ccccccc](https://github.com/me/app/commit/ccccccc3) · `openai/gpt-5#high`. Fixed the failing test. [Run](https://upkeep.example/runs/01RUN)",
  );
});

test("a held fix's guided review covers each file its patch changes, once", () => {
  const patch = [
    "diff --git a/src/menu.ts b/src/menu.ts",
    "--- a/src/menu.ts",
    "+++ b/src/menu.ts",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "diff --git a/old.ts b/new.ts",
    "rename from old.ts",
    "rename to new.ts",
  ].join("\n");

  const guide = Option.getOrThrow(guideOf(fix("ask", "bbbbbbb2"), patch));

  expect(guide.sections[0]?.diffs.map(({ file }) => file)).toEqual([
    "src/menu.ts",
    "new.ts",
  ]);
  expect(guide.intent).toBe("Fixed the failing test.");
  expect(Option.isNone(guideOf(fix("ask", "bbbbbbb2"), ""))).toBe(true);
});

test("only a plain Approve pushes; a note on its own sends the fix back", () => {
  expect(decisionOf({ selected: ["Approve"] })).toEqual(
    Option.some({ answer: "approve" }),
  );
  expect(
    decisionOf({ selected: ["Send back"], note: " Keep the name " }),
  ).toEqual(Option.some({ answer: "revise", note: "Keep the name" }));
  expect(decisionOf({ selected: ["Fix it here"] })).toEqual(
    Option.some({ answer: "revise", note: "Fix it in this pull request" }),
  );
  expect(decisionOf({ selected: ["Leave it"] })).toEqual(
    Option.some({ answer: "drop" }),
  );
  // Agreeing with a held fix that changed nothing posts its replies
  expect(decisionOf({ selected: ["Agree, change nothing"] })).toEqual(
    Option.some({ answer: "approve" }),
  );
  expect(decisionOf({ selected: [], other: "Do it differently" })).toEqual(
    Option.some({ answer: "revise", note: "Do it differently" }),
  );
  expect(decisionOf({ selected: [] })).toEqual(Option.none());
});

test("what came of an answer is said plainly", () => {
  expect(
    settledText(fix("ask", "bbbbbbb2"), {
      settled: "pushed",
      commit: "ddddddd4",
    }),
  ).toBe(
    "Pushed [ddddddd](https://github.com/me/app/commit/ddddddd4) to [me/app#7](https://github.com/me/app/pull/7).",
  );
  expect(
    settledText(fix("ask", "bbbbbbb2"), {
      settled: "failed",
      note: "me/app#7 merged first",
    }),
  ).toBe("Couldn't push it: me/app#7 merged first. Nothing was pushed.");
});

test("a stack's held fix guided review lists every layer and says what Approve pushes", () => {
  const above = { ...pr, id: "01UP", number: 8, branch: "tidy-more" };
  const bottom = layer("ask", null);
  const top = layer("ask", "ddddddd4", above);

  const body = reviewBodyOf(
    { ...bottom, layers: [bottom, top] },
    links,
    "https://upkeep.example/shepherd/01PR",
  );

  expect(body).toContain("### Ask: me/app stack #7, #8");
  expect(body).toContain(
    "- [me/app#7](https://github.com/me/app/pull/7): unchanged",
  );
  expect(body).toContain(
    "- [me/app#8](https://github.com/me/app/pull/8): held [ddddddd](https://github.com/me/app/commit/ddddddd4)",
  );
  expect(body).not.toContain(":::question");
  expect(body).not.toContain("attached");
  expect(
    body
      .trimEnd()
      .endsWith(
        "Approve pushes every layer of me/app stack #7, #8 at once, reapplied on any that moved on GitHub since. Send feedback gives the next fix your notes, starting from this one. To drop it, use [its Shepherd page](https://upkeep.example/shepherd/01PR).",
      ),
  ).toBe(true);
});

test("a stack's guided review chapters each changed layer and places shared files once", () => {
  const above = {
    ...pr,
    id: "01UP",
    number: 8,
    branch: "tidy-more",
    title: "More tidying",
  };

  const bottom = layer("ask", "bbbbbbb2");
  const top = layer("ask", "ddddddd4", above);
  const stackReport = { ...bottom, layers: [bottom, top] };

  const patch = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1 @@",
    "-a",
    "+a2",
    "diff --git a/src/shared.ts b/src/shared.ts",
    "--- a/src/shared.ts",
    "+++ b/src/shared.ts",
    "@@ -1 +1 @@",
    "-s",
    "+s2",
    "diff --git a/src/b.ts b/src/b.ts",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -1 +1 @@",
    "-b",
    "+b2",
  ].join("\n");

  const oneLayer = Option.getOrThrow(
    guideOf(stackReport, patch, [
      { pr, files: ["src/a.ts", "src/shared.ts", "src/b.ts"] },
    ]),
  );

  expect(oneLayer.title).toBe("Shepherd's held fix on me/app stack #7, #8");
  expect(oneLayer.sections).toHaveLength(1);
  expect(oneLayer.sections[0]?.title).toBe("me/app#7 (tidy)");
  expect(oneLayer.sections[0]?.diffs.map(({ file }) => file)).toEqual([
    "src/a.ts",
    "src/shared.ts",
    "src/b.ts",
  ]);

  const twoLayers = Option.getOrThrow(
    guideOf(stackReport, patch, [
      { pr, files: ["src/a.ts", "src/shared.ts"] },
      { pr: above, files: ["src/shared.ts", "src/b.ts"] },
    ]),
  );

  expect(twoLayers.sections.map(({ title }) => title)).toEqual([
    "me/app#7 (tidy)",
    "me/app#8 (tidy-more)",
  ]);
  expect(twoLayers.sections[0]?.diffs).toEqual([
    { file: "src/a.ts", summary: "Changed on this layer." },
    { file: "src/shared.ts", summary: "Changed on me/app#7, me/app#8." },
  ]);
  expect(twoLayers.sections[1]?.diffs).toEqual([
    { file: "src/b.ts", summary: "Changed on this layer." },
  ]);
});

const patchFileNames = [
  "src/a.ts",
  "src/b.ts",
  "src/c.ts",
  "src/d.ts",
  "src/e.ts",
] as const;

propTest(
  "a stack guided review places every file in the patch in exactly one section",
  property(
    gen
      .array(gen.constantFrom(...patchFileNames), {
        minLength: 1,
        maxLength: 5,
      })
      .map((files) => [...new Set(files)]),
    gen.array(
      gen.array(gen.constantFrom(...patchFileNames, "src/outside.ts"), {
        minLength: 0,
        maxLength: 4,
      }),
      { minLength: 0, maxLength: 3 },
    ),
    (files, layerMasks) => {
      const first = layer("ask", "bbbbbbb2", pr);

      const layers = [
        first,
        layer("ask", "ccccccc3", {
          ...pr,
          id: "01L2",
          number: 8,
          branch: "l2",
        }),
        layer("ask", "ddddddd4", {
          ...pr,
          id: "01L3",
          number: 9,
          branch: "l3",
        }),
      ];

      const report = { ...first, layers };

      const patch = files
        .map(
          (file) =>
            `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new`,
        )
        .join("\n");

      const layerFiles: ReadonlyArray<LayerFiles> = layerMasks.flatMap(
        (owned, index) => {
          const entry = layers[index];

          return entry === undefined
            ? []
            : [{ pr: entry.pr, files: [...new Set(owned)] }];
        },
      );

      const guide = Option.getOrThrow(guideOf(report, patch, layerFiles));

      const placed = guide.sections.flatMap((section) =>
        section.diffs.map(({ file }) => file),
      );

      expect(new Set(placed).size).toBe(placed.length);
      expect([...placed].sort()).toEqual([...files].sort());
      expect(guide.unplacedFiles).toEqual([]);
      expect(guide.sections.every((section) => section.diffs.length > 0)).toBe(
        true,
      );
    },
  ),
);

const runGitTest = <A, E>(
  effect: Effect.Effect<A, E, BunServices.BunServices | Scope.Scope>,
) =>
  Effect.runPromise(
    effect.pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

const git = (cwd: string, ...args: Array<string>) =>
  run("git", args, { cwd, trusted: "" }).pipe(Effect.map((out) => out.trim()));

const writeCommit = Effect.fnUntraced(function* (
  cwd: string,
  file: string,
  text: string,
  message: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.join(cwd, file);

  yield* fs.makeDirectory(path.dirname(target), { recursive: true });
  yield* fs.writeFileString(target, text);
  yield* git(cwd, "add", file);
  yield* git(cwd, "commit", "-m", message);

  return yield* git(cwd, "rev-parse", "HEAD");
});

const stackRepo = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;

  const cwd = yield* fs.makeTempDirectoryScoped({
    prefix: "upkeep-shepherd-review-",
  });

  yield* git(cwd, "init", "-b", "main");
  yield* git(cwd, "config", "user.name", "Test");
  yield* git(cwd, "config", "user.email", "test@example.com");

  const main0 = yield* writeCommit(cwd, "base.txt", "base\n", "base");

  yield* git(cwd, "update-ref", "refs/remotes/origin/main", main0);

  yield* git(cwd, "checkout", "-b", "layer-1");

  const l1From = yield* writeCommit(cwd, "one.txt", "one\n", "layer 1");

  yield* git(cwd, "update-ref", "refs/remotes/origin/layer-1", l1From);

  yield* git(cwd, "checkout", "-b", "layer-2");

  const l2From = yield* writeCommit(cwd, "two.txt", "two\n", "layer 2");

  yield* git(cwd, "update-ref", "refs/remotes/origin/layer-2", l2From);

  return { cwd, main0, l1From, l2From };
});

test("stackReviewDiff builds one unified diff across layers and attributes files per layer", async () => {
  await runGitTest(
    Effect.gen(function* () {
      const { cwd, l1From, l2From } = yield* stackRepo();

      // Fix on layer 1, then rebase layer 2 and add a layer-2 fix too
      yield* git(cwd, "checkout", "layer-1");

      const l1Commit = yield* writeCommit(
        cwd,
        "one.txt",
        "one fixed\n",
        "fix layer 1",
      );

      yield* git(cwd, "checkout", "layer-2");
      yield* git(cwd, "rebase", "--onto", l1Commit, l1From, "layer-2");

      const l2Commit = yield* writeCommit(
        cwd,
        "two.txt",
        "two fixed\n",
        "fix layer 2",
      );

      const pr1: Domain.ShepherdPr = {
        ...pr,
        id: "01L1",
        number: 10,
        branch: "layer-1",
        base: "main",
      };

      const pr2: Domain.ShepherdPr = {
        ...pr,
        id: "01L2",
        number: 11,
        branch: "layer-2",
        base: "layer-1",
      };

      const b1 = {
        ...layer("ask", l1Commit, pr1),
        fix: { ...layer("ask", l1Commit, pr1).fix, from: l1From },
      };

      const b2 = {
        ...layer("ask", l2Commit, pr2),
        fix: { ...layer("ask", l2Commit, pr2).fix, from: l2From },
      };

      const report = { ...b1, layers: [b1, b2] };
      const built = Option.getOrThrow(yield* stackReviewDiff(report, cwd));

      const guide = Option.getOrThrow(
        guideOf(report, built.patch, built.layerFiles),
      );

      expect(built.patch).toContain("diff --git a/one.txt b/one.txt");
      expect(built.patch).toContain("diff --git a/two.txt b/two.txt");
      expect(built.patch).not.toContain("base.txt");
      expect(guide.sections.map(({ title }) => title)).toEqual([
        "me/app#10 (layer-1)",
        "me/app#11 (layer-2)",
      ]);
      expect(guide.sections[0]?.diffs.map(({ file }) => file)).toEqual([
        "one.txt",
      ]);
      expect(guide.sections[1]?.diffs.map(({ file }) => file)).toEqual([
        "two.txt",
      ]);
    }),
  );
}, 30_000);

test("stackReviewDiff leaves out unrelated trunk files after a rebase and rejects out-of-step layers", async () => {
  await runGitTest(
    Effect.gen(function* () {
      const { cwd, main0, l1From, l2From } = yield* stackRepo();

      // Trunk moves on with an unrelated file
      yield* git(cwd, "checkout", "main");

      const main1 = yield* writeCommit(cwd, "trunk.txt", "new\n", "trunk work");

      yield* git(cwd, "update-ref", "refs/remotes/origin/main", main1);

      // Rebase layer 1 onto the new trunk and add a fix, then rebase layer 2
      yield* git(cwd, "checkout", "layer-1");
      yield* git(cwd, "rebase", "--onto", main1, main0, "layer-1");

      const l1Commit = yield* writeCommit(
        cwd,
        "one.txt",
        "one rebased and fixed\n",
        "fix on new trunk",
      );

      yield* git(cwd, "checkout", "layer-2");
      yield* git(cwd, "rebase", "--onto", l1Commit, l1From, "layer-2");

      const l2Commit = yield* git(cwd, "rev-parse", "HEAD");

      const pr1: Domain.ShepherdPr = {
        ...pr,
        id: "01L1",
        number: 10,
        branch: "layer-1",
        base: "main",
      };

      const pr2: Domain.ShepherdPr = {
        ...pr,
        id: "01L2",
        number: 11,
        branch: "layer-2",
        base: "layer-1",
      };

      const b1 = {
        ...layer("ask", l1Commit, pr1),
        fix: { ...layer("ask", l1Commit, pr1).fix, from: l1From },
      };

      const b2 = {
        ...layer("ask", l2Commit, pr2),
        fix: { ...layer("ask", l2Commit, pr2).fix, from: l2From },
      };

      const built = Option.getOrThrow(
        yield* stackReviewDiff({ ...b1, layers: [b1, b2] }, cwd),
      );

      expect(built.patch).toContain("diff --git a/one.txt b/one.txt");
      expect(built.patch).not.toContain("trunk.txt");
      expect(built.layerFiles).toEqual([{ pr: pr1, files: ["one.txt"] }]);

      // Out-of-step: layer 2 doesn't contain layer 1's held commit
      const outOfStep = {
        ...b1,
        layers: [
          b1,
          {
            ...layer("ask", l2From, pr2),
            fix: { ...layer("ask", l2From, pr2).fix, from: l2From },
          },
        ],
      };

      expect(Option.isNone(yield* stackReviewDiff(outOfStep, cwd))).toBe(true);
    }),
  );
}, 30_000);
