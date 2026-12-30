/**
 * The shepherd step's fixes, end to end over `testing.ts`'s environment: real
 * Checkouts over `file://` origins, the real services over `:memory:` and a
 * stand-in agent. Each test is a defect a review found, so what it asserts is
 * what the defect got wrong.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real git and files, outside the code under test */
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Service as GitHubRecords } from "@upkeep/api/github/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { Service as Work } from "@upkeep/api/work/Service";
import { Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import * as Git from "../../checkouts/Git.ts";
import { outsidePush, sh, tipOn, tryGit } from "../../checkouts/testing.ts";
import { sizeSince } from "./Fix.ts";
import { seenOf } from "./Store.ts";
import {
  answer,
  botThread,
  branch,
  claimsOf,
  close,
  comment,
  decodeRepo,
  forkName,
  forkOrigin,
  night,
  on,
  open,
  recordedCount,
  openHeld,
  originOf,
  pass,
  repoName,
  toFork,
  upper,
  type Env,
} from "./testing.ts";

const withEnv = async (seed: string, body: (env: Env) => Promise<void>) => {
  const env = await open(seed);

  try {
    await body(env);
  } finally {
    await close(env);
  }
};

const record = (env: Env) =>
  env.runtime.runPromise(
    Effect.gen(function* () {
      const records = yield* GitHubRecords;

      return (yield* records.shepherdList({ repo: decodeRepo(repoName) })).find(
        (each) => each.number === 1,
      );
    }),
  );

const headMessage = (env: Env) =>
  sh(originOf(env.world), ["log", "-1", "--format=%B", `refs/heads/${branch}`]);

const parentsOfTip = (env: Env) =>
  sh(originOf(env.world), [
    "rev-list",
    "--parents",
    "-n",
    "1",
    `refs/heads/${branch}`,
  ])
    .split(" ")
    .slice(1);

const fileOnBranch = (env: Env, file: string) =>
  tryGit(originOf(env.world), [
    "cat-file",
    "-e",
    `refs/heads/${branch}:${file}`,
  ]) === 0;

const lines = (count: number) =>
  Array.from({ length: count }, (_, index) => `line ${index}\n`).join("");

test("a code owner's comment read while CODEOWNERS can't be read is left for the next pass", async () => {
  await withEnv("codeowners-down", async (env) => {
    env.world.codeowners = { status: 502, text: "" };
    comment(env);

    const down = await pass(env, "watch");

    expect(down.failure).toContain("HTTP 502");
    expect(await on(env, recordedCount)).toEqual(Exit.succeed(0));

    env.world.codeowners = { status: 200, text: "* @reviewer" };

    const [found] = (await pass(env, "watch")).found;

    expect(found?.data).toMatchObject({ trusted: true });
  });
});

test("a bot's open thread starts nothing, and is only context once someone trusted comments", async () => {
  await withEnv("bot-thread", async (env) => {
    env.world.threads.push({
      id: "from-ci",
      resolved: false,
      comments: [
        {
          id: "b1",
          login: "ci-checker",
          body: "This loop never ends",
          at: env.world.clock,
          bot: true,
        },
      ],
    });
    await pass(env, "watch");
    await pass(env, "fix");

    expect(env.probe.prompts).toEqual([]);

    comment(env, "Can you look at that?");
    await pass(env, "watch");
    await pass(env, "fix");

    const [prompt] = env.probe.prompts;

    expect(prompt?.text).toContain("for context only");
    expect(prompt?.text).toContain(
      "by ci-checker (https://github.com/acme/widgets/pull/1#b1):\n  > This loop never ends",
    );
    expect(prompt?.text).not.toContain("thread by ci-checker");
  });
});

test("the agent isn't pointed at the checkout code worked in, whose commits the fix would never read", async () => {
  await withEnv("prompt", async (env) => {
    comment(env);
    await pass(env, "watch");

    const fixed = await pass(env, "fix");

    expect(fixed.failure).toBeUndefined();

    const [prompt] = env.probe.prompts;

    expect(prompt).toBeDefined();
    expect(prompt?.text).not.toContain(env.world.root);
    expect(prompt?.text).not.toContain("/worktrees/");
    expect(headMessage(env)).toContain("Fix run_2");
  });
});

test("a fix is measured on the branch's own commits, not the base branch a merge brought in", async () => {
  await withEnv("size", async (env) => {
    outsidePush(env.world.root, repoName, "main", "a.txt", lines(80), "Base a");
    outsidePush(env.world.root, repoName, "main", "b.txt", lines(80), "Base b");

    const clone = `${env.world.root}/size-clone`;

    sh(env.world.root, ["clone", "--quiet", originOf(env.world), clone]);
    sh(clone, ["checkout", "--quiet", "-B", "own", "origin/feature"]);

    const from = sh(clone, ["rev-parse", "HEAD"]);

    sh(clone, [
      "merge",
      "--quiet",
      "--no-ff",
      "-m",
      "Merge main",
      "origin/main",
    ]);

    writeFileSync(`${clone}/own.txt`, "x\n");
    sh(clone, ["add", "-A"]);
    sh(clone, ["commit", "--quiet", "-m", "Own"]);

    const size = await Effect.runPromise(
      Effect.gen(function* () {
        const git = yield* Git.make;

        return yield* sizeSince(git, clone, from);
      }).pipe(Effect.provide(BunServices.layer)),
    );

    expect(size.lines).toBe(1);
    expect(size.files).toEqual(["own.txt"]);
  });
});

test("a fix sent back is measured whole, so a small tweak can't carry a big fix under the floors", async () => {
  await withEnv("sent-back", async (env) => {
    comment(env);
    await pass(env, "watch");

    env.probe.files = [{ name: "big.txt", content: lines(100) }];
    env.probe.row = "ship";

    const first = await pass(env, "fix");

    expect(first.failure).toBeUndefined();
    expect(first.out?.outcome).toBe("held");

    const before = tipOn(env.world.root, repoName, branch);

    expect(await answer(env, "send-back", "make it smaller")).toBe("send-back");

    env.probe.files = [{ name: "tweak.txt", content: "x\n" }];

    const second = await pass(env, "fix");

    expect(second.failure).toBeUndefined();
    expect(second.out?.outcome).toBe("held");
    expect(tipOn(env.world.root, repoName, branch)).toBe(before);
    expect(env.probe.calls).toBe(2);
  });
});

test("the author's note is outside the marks for outside text, and a comment is inside", async () => {
  await withEnv("note-marks", async (env) => {
    comment(env);
    await pass(env, "watch");

    env.probe.files = [{ name: "big.txt", content: lines(100) }];

    await pass(env, "fix");

    expect(await answer(env, "send-back", "make it smaller")).toBe("send-back");

    comment(env, "Rename it as well");
    await pass(env, "watch");

    env.probe.files = [{ name: "tweak.txt", content: "x\n" }];

    await pass(env, "fix");

    const text = env.probe.prompts[1]?.text ?? "";
    const marks = /^<outside-text>$[\s\S]*?^<\/outside-text>$/gm;
    const inside = text.match(marks)?.join("\n") ?? "";
    const outside = text.replace(marks, "");

    expect(inside).toContain("Rename it as well");
    expect(inside).not.toContain("make it smaller");
    expect(text).toContain(
      "The pull request's title:\n<outside-text>\nFeature\n</outside-text>",
    );
    expect(outside).not.toContain('"Feature"');
    expect(outside).toContain(
      "the author's own note on the fix they sent back, through Upkeep: make it smaller",
    );
    expect(outside).not.toContain("Rename it as well");
  });
});

test("a fix sent back with no note is fixed again, and the worktree it left is released", async () => {
  await withEnv("empty-note", async (env) => {
    comment(env);
    await pass(env, "watch");

    env.probe.files = [{ name: "big.txt", content: lines(100) }];

    await pass(env, "fix");

    const [first] = env.probe.prompts;

    expect(first).toBeDefined();
    expect(existsSync(first?.worktree ?? "")).toBe(true);
    expect(await answer(env, "send-back")).toBe("send-back");

    env.probe.files = [{ name: "tweak.txt", content: "x\n" }];

    const second = await pass(env, "fix");

    expect(second.failure).toBeUndefined();
    expect(second.out?.outcome).toBe("held");
    expect(env.probe.calls).toBe(2);

    const [, again] = env.probe.prompts;

    expect(again?.text).toContain("Sent back with no note");
    expect(existsSync(first?.worktree ?? "")).toBe(false);
    expect(existsSync(again?.worktree ?? "")).toBe(true);
  });
});

test("approving a held fix keeps the merge of the base branch it was made on", async () => {
  await withEnv("approve-merge", async (env) => {
    outsidePush(env.world.root, repoName, "main", "m.txt", "m", "Main moves");
    env.world.mergeable = "CONFLICTING";
    comment(env);
    await pass(env, "watch");

    env.probe.row = "ask";

    const held = await pass(env, "fix");

    expect(held.failure).toBeUndefined();
    expect(held.out?.outcome).toBe("held");
    expect(fileOnBranch(env, "m.txt")).toBe(false);
    expect(await answer(env, "approve")).toBe("approve");

    const pushed = await pass(env, "fix");

    expect(pushed.failure).toBeUndefined();
    expect(pushed.out?.outcome).toBe("done");
    expect(fileOnBranch(env, "m.txt")).toBe(true);
    expect(headMessage(env)).toContain("Upkeep-Run: run_3");
  });
});

test("approving a held code-only merge pushes it, though an earlier run stamped it", async () => {
  await withEnv("approve-foreign", async (env) => {
    outsidePush(env.world.root, repoName, "main", "m.txt", "m", "Main moves");
    env.world.mergeable = "CONFLICTING";
    await pass(env, "watch");

    env.probe.checkFails = true;

    const held = await pass(env, "fix");

    expect(held.failure).toBeUndefined();
    expect(held.out?.outcome).toBe("held");
    expect(await answer(env, "approve")).toBe("approve");

    env.probe.checkFails = false;

    const pushed = await pass(env, "fix");

    expect(pushed.failure).toBeUndefined();
    expect(pushed.out?.outcome).toBe("done");
    expect(fileOnBranch(env, "m.txt")).toBe(true);
    expect(parentsOfTip(env)).toHaveLength(2);
    expect(headMessage(env)).toContain("Upkeep-Run: run_3");
  });
});

test("a held fix with a merge isn't silently pushed without it when its branch has moved", async () => {
  await withEnv("approve-moved", async (env) => {
    outsidePush(env.world.root, repoName, "main", "m.txt", "m", "Main moves");
    env.world.mergeable = "CONFLICTING";
    comment(env);
    await pass(env, "watch");

    env.probe.row = "ask";

    await pass(env, "fix");
    expect(await answer(env, "approve")).toBe("approve");

    const moved = outsidePush(
      env.world.root,
      repoName,
      branch,
      "other.txt",
      "o",
      "Someone pushes",
    );

    const pushed = await pass(env, "fix");

    expect(pushed.failure).toBeUndefined();
    expect(pushed.out?.outcome).toBe("failed");
    expect(tipOn(env.world.root, repoName, branch)).toBe(moved);
    expect(fileOnBranch(env, "m.txt")).toBe(false);
  });
});

test("a fix is reviewed, and points the reviewer still has hold a ship-row fix instead of pushing it", async () => {
  await withEnv("review-points", async (env) => {
    comment(env);
    await pass(env, "watch");

    env.probe.row = "ship";
    env.probe.review = { open: true, notes: "- It misses the other caller" };

    const before = tipOn(env.world.root, repoName, branch);
    const held = await pass(env, "fix");

    expect(held.failure).toBeUndefined();
    expect(held.out?.outcome).toBe("held");
    expect(env.probe.prompts.map((each) => each.review)).toEqual([true]);
    expect(tipOn(env.world.root, repoName, branch)).toBe(before);

    const notes = await env.runtime.runPromise(
      Effect.gen(function* () {
        const held = yield* Held;
        const [item] = yield* openHeld;

        return item === undefined
          ? undefined
          : (yield* held.detail({ held: item.id }))?.reviewNotes;
      }),
    );

    expect(notes).toBe("- It misses the other caller");
  });
});

test("a fix whose review passed clean still ships", async () => {
  await withEnv("review-clean", async (env) => {
    comment(env);
    await pass(env, "watch");

    env.probe.row = "ship";
    env.probe.review = { open: false, notes: "Reviewed: no points." };

    const shipped = await pass(env, "fix");

    expect(shipped.failure).toBeUndefined();
    expect(shipped.out?.outcome).toBe("done");
  });
});

test("what a held fix said to do on GitHub is said once it's approved and pushed", async () => {
  await withEnv("approve-talk", async (env) => {
    botThread(env);
    await pass(env, "watch");

    env.probe.row = "ask";
    env.probe.talk = "Item 1: reply We keep the name, as the docs link to it.";

    await pass(env, "fix");

    const said = env.writes.n;

    expect(await answer(env, "approve")).toBe("approve");

    const pushed = await pass(env, "fix");

    expect(pushed.failure).toBeUndefined();
    expect(pushed.out?.outcome).toBe("done");
    expect(env.writes.n).toBeGreaterThan(said);
  });
});

test("an edit the agent didn't commit holds the fix, and nothing is pushed or said until it's approved", async () => {
  await withEnv("left-uncommitted", async (env) => {
    comment(env);
    await pass(env, "watch");

    env.probe.row = "ship";
    env.probe.talk = "Item 1: reply We keep the name, as the docs link to it.";
    env.probe.mid = "leaves";

    const before = tipOn(env.world.root, repoName, branch);
    const said = env.writes.n;
    const held = await pass(env, "fix");

    expect(held.failure).toBeUndefined();
    expect(held.out?.outcome).toBe("held");
    expect(JSON.stringify(held.out?.outputs)).toContain("- fix-1.txt");
    expect(tipOn(env.world.root, repoName, branch)).toBe(before);
    expect(env.writes.n).toBe(said);

    // The user was told of the file, so approving pushes what was committed
    expect(await answer(env, "approve")).toBe("approve");

    const pushed = await pass(env, "fix");

    expect(pushed.failure).toBeUndefined();
    expect(pushed.out?.outcome).toBe("done");
    expect(tipOn(env.world.root, repoName, branch)).not.toBe(before);
    // A person's comment gets no reply, approved or not
    expect(env.writes.n).toBe(said);
  });
});

test("a held fix isn't pushed once its worktree has edits made since it was held", async () => {
  await withEnv("edited-since", async (env) => {
    comment(env);
    await pass(env, "watch");

    env.probe.row = "ask";
    env.probe.talk = "Item 1: reply We keep the name, as the docs link to it.";

    await pass(env, "fix");

    const before = tipOn(env.world.root, repoName, branch);
    const said = env.writes.n;

    writeFileSync(
      `${env.probe.prompts[0]?.worktree}/fix-1.txt`,
      "edited since\n",
    );
    expect(await answer(env, "approve")).toBe("approve");

    const refused = await pass(env, "fix");

    expect(refused.failure).toBeUndefined();
    expect(refused.out?.outcome).toBe("failed");
    expect(tipOn(env.world.root, repoName, branch)).toBe(before);
    expect(env.writes.n).toBe(said);
  });
});

test("approving a held fix whose agent left a merge unfinished ends it, saying why", async () => {
  await withEnv("unmerged", async (env) => {
    comment(env);
    await pass(env, "watch");

    env.probe.row = "ask";
    env.probe.mid = "unmerged";

    await pass(env, "fix");

    const before = tipOn(env.world.root, repoName, branch);

    expect(await answer(env, "approve")).toBe("approve");

    const refused = await pass(env, "fix");

    expect(refused.failure).toBeUndefined();
    expect(refused.out?.outcome).toBe("failed");
    expect(refused.out?.summary).toContain("merge conflicts unresolved");
    expect(tipOn(env.world.root, repoName, branch)).toBe(before);

    const after = await pass(env, "fix");

    expect(after.failure).toBeUndefined();
    expect(after.out?.outcome).not.toBe("failed");
  });
});

test("a fix left all uncommitted offers no Approve, and Send back and Drop both work", async () => {
  await withEnv("all-uncommitted", async (env) => {
    comment(env);
    await pass(env, "watch");

    env.probe.mid = "uncommitted";
    env.probe.files = [{ name: "README.md", content: "left uncommitted\n" }];

    const before = tipOn(env.world.root, repoName, branch);

    const offered = () =>
      on(
        env,
        Effect.map(openHeld, (items) =>
          items.flatMap((item) => item.choices.map((choice) => choice.id)),
        ),
      );

    await pass(env, "fix");
    expect(await offered()).toEqual(Exit.succeed(["send-back", "drop"]));
    expect(await answer(env, "send-back", "commit it")).toBe("send-back");

    const again = await pass(env, "fix");

    expect(again.failure).toBeUndefined();
    expect(again.out?.outcome).toBe("held");
    expect(env.probe.prompts).toHaveLength(2);

    const [, second] = env.probe.prompts;

    // With the worktree gone there's nothing to rebuild: it starts again from the branch
    rmSync(second?.worktree ?? "", { recursive: true, force: true });
    expect(await answer(env, "send-back", "once more")).toBe("send-back");

    const third = await pass(env, "fix");

    expect(third.failure).toBeUndefined();
    expect(third.out?.outcome).toBe("held");

    const last = env.probe.prompts[2]?.worktree ?? "";

    expect(existsSync(last)).toBe(true);
    expect(await answer(env, "drop")).toBe("drop");

    const dropped = await pass(env, "fix");

    expect(dropped.failure).toBeUndefined();
    expect(dropped.out?.summary).toContain("Dropped");
    expect(existsSync(last)).toBe(false);
    expect(existsSync(env.probe.prompts[0]?.worktree ?? "")).toBe(false);
    expect(tipOn(env.world.root, repoName, branch)).toBe(before);
  });
});

test("a fix sent back that only leaves edits uncommitted still offers the round before", async () => {
  await withEnv("sent-back-uncommitted", async (env) => {
    comment(env);
    await pass(env, "watch");

    env.probe.row = "ask";
    await pass(env, "fix");

    const before = tipOn(env.world.root, repoName, branch);

    expect(await answer(env, "send-back", "say more")).toBe("send-back");

    env.probe.mid = "uncommitted";
    env.probe.files = [{ name: "README.md", content: "left uncommitted\n" }];
    await pass(env, "fix");
    expect(await answer(env, "approve")).toBe("approve");

    const pushed = await pass(env, "fix");

    expect(pushed.failure).toBeUndefined();
    expect(pushed.out?.outcome).toBe("done");
    expect(tipOn(env.world.root, repoName, branch)).not.toBe(before);
    expect(fileOnBranch(env, "fix-1.txt")).toBe(true);
  });
});

test("Shepherd's own reply, read back, is nothing new to fix", async () => {
  await withEnv("own-reply", async (env) => {
    botThread(env);
    await pass(env, "watch");

    env.probe.talk = "Item 1: reply We keep the name, as the docs link to it.";

    expect((await pass(env, "fix")).out?.outcome).toBe("done");
    expect(env.world.threads[0]?.comments.map((each) => each.login)).toEqual([
      "copilot-pull-request-reviewer",
      "me",
    ]);

    expect((await pass(env, "sweep")).out?.findings ?? []).toEqual([]);
    expect((await pass(env, "fix")).found).toEqual([]);
  });
});

test("a fix on a stack restacks the layer above it and leaves no local branches behind", async () => {
  await withEnv("stack", async (env) => {
    outsidePush(env.world.root, repoName, upper, "u.txt", "u", "Upper", branch);

    const main = outsidePush(
      env.world.root,
      repoName,
      "main",
      "m.txt",
      "m",
      "Main moves",
    );

    await env.runtime.runPromise(
      Effect.gen(function* () {
        const records = yield* GitHubRecords;

        yield* records.shepherdAdd({ repo: decodeRepo(repoName), number: 2 });
      }),
    );

    env.world.stacked = true;
    env.world.mergeable = "CONFLICTING";
    comment(env);
    await pass(env, "watch");

    const fixed = await pass(env, "fix");

    expect(fixed.failure).toBeUndefined();
    expect(fixed.out?.outcome).toBe("done");

    const feature = tipOn(env.world.root, repoName, branch) ?? "";
    const above = tipOn(env.world.root, repoName, upper) ?? "";

    expect(headMessage(env)).toContain("Fix run_2");

    const within = (ancestor: string, of: string) =>
      tryGit(originOf(env.world), [
        "merge-base",
        "--is-ancestor",
        ancestor,
        of,
      ]) === 0;

    expect(within(main, feature)).toBe(true);
    expect(within(feature, above)).toBe(true);
    expect(
      sh(`${env.world.root}/mirrors/${repoName}.git`, [
        "branch",
        "--list",
        "upkeep/*",
      ]),
    ).toBe("");
  });
}, 15_000);

test("a fix that stops partway still gives the branch back and leaves the record watching", async () => {
  await withEnv("fail", async (env) => {
    comment(env);
    await pass(env, "watch");

    env.probe.mid = "fail";

    const failed = await pass(env, "fix");

    expect(failed.failure).toBeDefined();
    expect(await env.runtime.runPromise(claimsOf)).toBe(0);
    expect((await record(env))?.state).toBe("watching");
  });
});

test("a pull request taken away from Shepherd mid-fix stays stopped when the fix finishes", async () => {
  await withEnv("stopped", async (env) => {
    comment(env);
    await pass(env, "watch");

    env.probe.mid = "stop";

    const fixed = await pass(env, "fix");

    expect(fixed.failure).toBeUndefined();
    expect(await env.runtime.runPromise(claimsOf)).toBe(0);

    const found = await record(env);

    expect(found?.state).toBe("stopped");
    expect(
      found === undefined ? undefined : seenOf(found).takenUp,
    ).toBeUndefined();
  });
});

test("Work is stopped from taking the branch during a fix, and can once it's done", async () => {
  await withEnv("claim", async (env) => {
    comment(env);
    await pass(env, "watch");

    env.probe.mid = "workOn";

    const fixed = await pass(env, "fix");

    expect(fixed.failure).toBeUndefined();
    expect(env.probe.workOn).toBe("ShepherdFixRunning");
    expect(await env.runtime.runPromise(claimsOf)).toBe(0);

    const taken = await on(
      env,
      Effect.gen(function* () {
        const work = yield* Work;

        return yield* work.workOn({
          work: env.work,
          repo: decodeRepo(repoName),
          branch,
        });
      }),
    );

    expect(taken._tag).toBe("Success");
  });
});

test("a trial run out of work time leaves the pull request as it was", async () => {
  await withEnv("hours", async (env) => {
    await on(env, TestClock.setTime(night));

    const before = (await record(env))?.state;

    await pass(env, "watch", { hold: true });

    expect((await record(env))?.state).toBe(before);

    await pass(env, "watch");

    expect((await record(env))?.state).toBe("off-hours");
  });
});

/** Holds a fix for the user and takes its worktree away, as if it were on a machine that's off. */
const holdAndLose = async (env: Env) => {
  comment(env);
  await pass(env, "watch");

  env.probe.row = "ask";

  const held = await pass(env, "fix");

  expect(held.failure).toBeUndefined();
  expect(held.out?.outcome).toBe("held");

  const kept = env.probe.prompts.at(-1)?.worktree ?? "";

  expect(existsSync(kept)).toBe(true);
  rmSync(kept, { recursive: true, force: true });
};

/** What the held fix's stored patch says, for a fix with none or a broken one. */
const setPatch = (env: Env, patch: string) =>
  env.runtime.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`UPDATE held_details SET detail = json_set(detail, '$.patch', ${patch})`;
    }),
  );

const heldFixOf = async (env: Env) => {
  const found = await record(env);

  return found === undefined ? undefined : seenOf(found).held;
};

test("a held fix whose worktree is on another machine is rebuilt from its patch, and pushed once approved", async () => {
  await withEnv("approve-elsewhere", async (env) => {
    await holdAndLose(env);

    expect(await answer(env, "approve")).toBe("approve");

    const pushed = await pass(env, "fix", { machine: "worker-b" });

    expect(pushed.failure).toBeUndefined();
    expect(pushed.out?.outcome).toBe("done");
    expect(fileOnBranch(env, "fix-1.txt")).toBe(true);
    expect(await heldFixOf(env)).toBeUndefined();
  });
});

test("an approved held fix with no patch waits for the machine that has it, and is never called gone", async () => {
  await withEnv("approve-waiting", async (env) => {
    await holdAndLose(env);
    await setPatch(env, "");

    expect(await answer(env, "approve")).toBe("approve");

    const before = tipOn(env.world.root, repoName, branch);
    const waiting = await pass(env, "fix", { machine: "worker-b" });

    expect(waiting.failure).toBeUndefined();
    expect(waiting.out?.outcome).toBe("nothing");
    expect(waiting.out?.summary).toContain("Waiting on worker-a");
    expect(await heldFixOf(env)).toBeDefined();
    expect(tipOn(env.world.root, repoName, branch)).toBe(before);

    const gone = await pass(env, "fix", { machine: "worker-a" });

    expect(gone.out?.outcome).toBe("failed");
    expect(gone.out?.summary).toContain("is gone");
    expect(await heldFixOf(env)).toBeUndefined();
  });
});

test("an approved held fix whose patch doesn't apply fails with why, not as gone, and is left for its own machine", async () => {
  await withEnv("approve-broken", async (env) => {
    await holdAndLose(env);
    await setPatch(env, "this is not a patch\n");

    expect(await answer(env, "approve")).toBe("approve");

    const elsewhere = await pass(env, "fix", { machine: "worker-b" });

    expect(elsewhere.out?.outcome).toBe("failed");
    expect(elsewhere.out?.summary).toContain("can't be rebuilt here");
    expect(elsewhere.out?.summary).not.toContain("is gone");
    expect(await heldFixOf(env)).toBeDefined();

    const here = await pass(env, "fix", { machine: "worker-a" });

    expect(here.out?.outcome).toBe("failed");
    expect(here.out?.summary).toContain("can't be rebuilt here");
    expect(await heldFixOf(env)).toBeUndefined();
  });
});

test("a fix sent back from another machine starts again from its rebuilt commits", async () => {
  await withEnv("sent-back-elsewhere", async (env) => {
    await holdAndLose(env);

    expect(await answer(env, "send-back", "try again")).toBe("send-back");

    const again = await pass(env, "fix", { machine: "worker-b" });

    expect(again.failure).toBeUndefined();
    expect(again.out?.outcome).toBe("held");

    const patch = await env.runtime.runPromise(
      Effect.gen(function* () {
        const held = yield* Held;
        const [item] = yield* openHeld;

        return item === undefined
          ? undefined
          : (yield* held.detail({ held: item.id }))?.patch;
      }),
    );

    expect(patch).toContain("fix-1.txt");
    expect(patch).toContain("fix-2.txt");
  });
});

const forkTip = (env: Env) => tipOn(env.world.root, forkName, branch) ?? "";

const onFork = (env: Env, args: ReadonlyArray<string>) =>
  sh(forkOrigin(env.world), args);

test("a fix on the user's fork merges the base in and goes to the fork, stamping only its own commits", async () => {
  await withEnv("fork-fix", async (env) => {
    toFork(env.world);
    outsidePush(env.world.root, repoName, "main", "m.txt", "m", "Main moves");
    env.world.mergeable = "CONFLICTING";
    comment(env);
    await pass(env, "watch");

    const theirs = forkTip(env);
    const fixed = await pass(env, "fix");

    expect(fixed.failure).toBeUndefined();
    expect(fixed.out?.outputs).toContainEqual(
      expect.objectContaining({ repo: forkName, sha: forkTip(env) }),
    );
    expect(onFork(env, ["show", `${forkTip(env)}:m.txt`])).toBe("m");
    expect(onFork(env, ["log", "-1", "--format=%B", forkTip(env)])).toContain(
      "Upkeep-Run: run_2",
    );
    // The user's commit is still there as they made it
    expect(
      tryGit(forkOrigin(env.world), [
        "merge-base",
        "--is-ancestor",
        theirs,
        forkTip(env),
      ]),
    ).toBe(0);
    expect(tipOn(env.world.root, repoName, branch)).toBeUndefined();
  });
});

test("approving a held fork fix puts it on what the user pushed since, leaving their commits as they were", async () => {
  await withEnv("fork-approve", async (env) => {
    toFork(env.world);
    comment(env);
    await pass(env, "watch");
    env.probe.row = "ask";

    const held = await pass(env, "fix");

    expect(held.out?.outcome).toBe("held");
    expect(await answer(env, "approve")).toBe("approve");

    // Carrying a trailer, as a commit of an earlier Upkeep fix the user kept would
    const moved = outsidePush(
      env.world.root,
      forkName,
      branch,
      "u.txt",
      "u",
      "User\n\nUpkeep-Run: run_9",
    );

    const pushed = await pass(env, "fix");

    expect(pushed.failure).toBeUndefined();
    expect(pushed.out?.outcome).toBe("done");
    expect(onFork(env, ["rev-parse", `${forkTip(env)}^`])).toBe(moved);
    expect(onFork(env, ["show", `${forkTip(env)}:fix-1.txt`])).toBe("fix");
  });
});

test("a held fork fix is rebuilt on a machine whose mirror never had the fork's commits", async () => {
  await withEnv("fork-elsewhere", async (env) => {
    toFork(env.world);
    await holdAndLose(env);
    rmSync(`${env.world.root}/mirrors`, { recursive: true, force: true });
    expect(await answer(env, "approve")).toBe("approve");

    const pushed = await pass(env, "fix", { machine: "worker-b" });

    expect(pushed.failure).toBeUndefined();
    expect(pushed.out?.outcome).toBe("done");
    expect(onFork(env, ["show", `${forkTip(env)}:fix-1.txt`])).toBe("fix");
  });
});

test("Work can't take a fork's branch mid-fix, under the base repository or the fork", async () => {
  for (const repo of [repoName, forkName])
    await withEnv(`fork-claimed-${repo}`, async (env) => {
      toFork(env.world);
      comment(env);
      await pass(env, "watch");
      env.probe.mid = "workOn";
      env.probe.workOnRepo = repo;

      const fixed = await pass(env, "fix");

      expect(fixed.failure).toBeUndefined();
      expect(env.probe.workOn).toBe("ShepherdFixRunning");
    });
});

test("work holding a fork's branch keeps Shepherd off it", async () => {
  await withEnv("fork-held", async (env) => {
    toFork(env.world);
    comment(env);
    await pass(env, "watch");

    const theirs = forkTip(env);

    await on(
      env,
      Effect.flatMap(Work, (work) =>
        work.workOn({ work: env.work, repo: decodeRepo(forkName), branch }),
      ),
    );

    const fixed = await pass(env, "fix");

    expect(fixed.failure).toBeUndefined();
    expect(env.probe.calls).toBe(0);
    expect(forkTip(env)).toBe(theirs);
  });
});

test("a fork that isn't the user's, or has gone, is stopped with why and nothing is pushed", async () => {
  for (const [fork, why] of [
    [{ owner: "them", deleted: false }, "isn't your fork"],
    [{ owner: "me", deleted: true }, "deleted"],
  ] as const)
    await withEnv(`fork-refused-${why}`, async (env) => {
      toFork(env.world);
      comment(env);
      await pass(env, "watch");
      // `maintainerCanModify` is true throughout: GitHub would let this push
      env.world.fork = fork;

      const theirs = forkTip(env);
      const fixed = await pass(env, "fix");

      expect(fixed.failure).toBeUndefined();
      expect(env.probe.calls).toBe(0);
      expect(forkTip(env)).toBe(theirs);
      expect(tipOn(env.world.root, repoName, branch)).toBeUndefined();
      expect(await record(env)).toMatchObject({
        state: "stopped",
        stopped: expect.stringContaining(why),
      });
    });
});
