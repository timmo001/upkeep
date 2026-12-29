/**
 * Who Shepherd's commits name, end to end over `testing.ts`'s environment: the
 * App's bot as co-author on what a run or its agent wrote and pushed by
 * itself, the user alone on what they approved, and nothing added to a commit
 * anyone else wrote.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real git and files, outside the code under test */
import { writeFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { Service as GitHubRecords } from "@upkeep/api/github/Service";
import { RunId } from "@upkeep/api/ids";
import { Effect, Option } from "effect";
import {
  bot,
  outsidePush,
  sh,
  tipOn,
  tryGit,
} from "../../checkouts/testing.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import {
  answer,
  branch,
  close,
  comment,
  decodeRepo,
  open,
  originOf,
  pass,
  repoName,
  upper,
  type Env,
} from "./testing.ts";

const credit = `Co-authored-by: ${bot}`;

const withEnv = async (seed: string, body: (env: Env) => Promise<void>) => {
  const env = await open(seed);

  try {
    await body(env);
  } finally {
    await close(env);
  }
};

const tip = (env: Env, ref = branch) =>
  tipOn(env.world.root, repoName, ref) ?? "";

/** Each commit of `range` on the origin, by subject, with its whole message. */
const commits = (env: Env, ...range: ReadonlyArray<string>) =>
  new Map(
    sh(originOf(env.world), ["log", "--format=%s%x1f%B%x1e", ...range])
      .split("\x1e")
      .filter((record) => record.trim() !== "")
      .map((record) => {
        const [subject = "", message = ""] = record.trim().split("\x1f");

        return [subject, message.trim()] as const;
      }),
  );

const credited = (message: string | undefined) =>
  message?.split("\n").filter((line) => line === credit).length;

/** A commit the agent makes with git itself, under its own name so the test can't mistake it for a seeded one. */
const ownCommit = (cwd: string, file: string, message: string) => {
  writeFileSync(`${cwd}/${file}`, "own\n");
  sh(cwd, ["add", "-A"]);
  sh(cwd, [
    "commit",
    "--quiet",
    "--author=Runner <runner@example.test>",
    "-m",
    message,
  ]);
};

test("an automatic fix names the bot on Shepherd's merge and its agent's commits, and leaves the rest", async () => {
  await withEnv("credit-fix", async (env) => {
    const main = outsidePush(
      env.world.root,
      repoName,
      "main",
      "m.txt",
      "m",
      "Main moves",
    );

    const before = tip(env);

    env.world.mergeable = "CONFLICTING";
    env.probe.after = (cwd) => ownCommit(cwd, "own.txt", "Agent's own");
    comment(env);
    await pass(env, "watch");

    const fixed = await pass(env, "fix");

    expect(fixed.failure).toBeUndefined();
    expect(fixed.out?.outcome).toBe("done");

    const made = commits(env, tip(env), `^${before}`, `^${main}`);

    expect([...made.keys()].toSorted()).toEqual([
      "Agent's own",
      "Fix run_2",
      "Merge main into feature",
    ]);
    expect([...made.values()].map(credited)).toEqual([1, 1, 1]);
    expect(made.get("Agent's own")).toContain("Upkeep-Run: run_2");
    // What was there is the very commit it was
    expect(
      tryGit(originOf(env.world), [
        "merge-base",
        "--is-ancestor",
        before,
        tip(env),
      ]),
    ).toBe(0);
    expect(
      sh(originOf(env.world), ["log", "-1", "--format=%B", before]),
    ).not.toContain(credit);
  });
});

test("an approved held fix names only the user, though a commit of it already had the bot", async () => {
  await withEnv("credit-approved", async (env) => {
    const before = tip(env);

    comment(env);
    await pass(env, "watch");

    env.probe.row = "ask";
    env.probe.after = (cwd) =>
      ownCommit(
        cwd,
        "own.txt",
        `Agent's own\n\nCo-authored-by: Ann <ann@example.test>\n${credit}`,
      );

    const held = await pass(env, "fix");

    expect(held.out?.outcome).toBe("held");
    expect(await answer(env, "approve")).toBe("approve");

    const pushed = await pass(env, "fix");

    expect(pushed.failure).toBeUndefined();
    expect(pushed.out?.outcome).toBe("done");

    const made = commits(env, tip(env), `^${before}`);

    expect([...made.values()].map(credited)).toEqual([0, 0]);
    expect(made.get("Agent's own")).toContain(
      "Co-authored-by: Ann <ann@example.test>",
    );
  });
});

test("a restacked stack adds the bot to the fix alone: the user's commits don't gain it, earlier automatic ones keep it", async () => {
  await withEnv("credit-stack", async (env) => {
    outsidePush(env.world.root, repoName, upper, "u.txt", "u", "Upper", branch);
    outsidePush(
      env.world.root,
      repoName,
      upper,
      "e.txt",
      "e",
      `Earlier fix\n\n${credit}\nUpkeep-Run: run_0`,
    );

    const main = outsidePush(
      env.world.root,
      repoName,
      "main",
      "m.txt",
      "m",
      "Main moves",
    );

    const theirs = commits(env, tip(env), `^${main}`);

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

    const made = commits(env, tip(env, upper), `^${main}`);

    expect(credited(made.get("Fix run_2"))).toBe(1);
    expect(credited(made.get("Upper"))).toBe(0);
    expect(credited(made.get("Earlier fix"))).toBe(1);
    expect(theirs.size).toBeGreaterThan(0);

    for (const subject of theirs.keys())
      expect(credited(made.get(subject))).toBe(0);
  });
});

test("a merge of the base branch whose conflict the agent resolves names the bot", async () => {
  await withEnv("credit-conflict", async (env) => {
    const main = outsidePush(
      env.world.root,
      repoName,
      "main",
      "README.md",
      "main\n",
      "Main moves",
    );

    outsidePush(
      env.world.root,
      repoName,
      branch,
      "README.md",
      "feature\n",
      "Feature moves",
    );

    const before = tip(env);

    env.world.mergeable = "CONFLICTING";
    env.probe.before = (cwd) => {
      expect(
        tryGit(cwd, ["merge", "--no-commit", "refs/remotes/origin/main"]),
      ).toBe(1);
    };

    env.probe.files = [{ name: "README.md", content: "both\n" }];
    comment(env);
    await pass(env, "watch");

    const fixed = await pass(env, "fix");

    expect(fixed.failure).toBeUndefined();
    expect(fixed.out?.outcome).toBe("done");

    const made = commits(env, tip(env), `^${before}`, `^${main}`);

    expect([...made.keys()]).toEqual(["Fix run_2"]);
    expect(credited(made.get("Fix run_2"))).toBe(1);
    expect(
      sh(originOf(env.world), ["log", "-1", "--format=%P", tip(env)]),
    ).toBe(`${before} ${main}`);
  });
});

test("a fix is pushed without the co-author when the App's name can't be read, and the run's log says so", async () => {
  await withEnv("credit-unnamed", async (env) => {
    const before = tip(env);

    env.world.coAuthor = Option.none();
    comment(env);
    await pass(env, "watch");

    const fixed = await pass(env, "fix");

    expect(fixed.failure).toBeUndefined();
    expect(fixed.out?.outcome).toBe("done");
    expect(commits(env, tip(env), `^${before}`).get("Fix run_2")).not.toContain(
      "Co-authored-by",
    );
    expect(
      await env.runtime.runPromise(
        Effect.flatMap(RunLog, (log) => log.text(RunId.make("run_2"))),
      ),
    ).toContain("Couldn't read the GitHub App's name");
  });
});
