/**
 * What `watch` and `sweep` do when one pass's findings span several pull
 * requests, over `testing.ts`'s environment with a second pull request
 * tracked: each one's own mark is kept, each one asking for changes from a
 * stranger is noted, and notifications are cleared by each one's own branch.
 */
import { expect, test } from "bun:test";
import { Service as GitHubRecords } from "@upkeep/api/github/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import type { Finding } from "@upkeep/api/steps";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { seenOf } from "./Store.ts";
import {
  actOn,
  branch,
  close,
  comment,
  decodeRepo,
  night,
  on,
  open,
  pass,
  repoName,
  upper,
  type Env,
} from "./testing.ts";

const withEnv = async (seed: string, body: (env: Env) => Promise<void>) => {
  const env = await open(seed);

  try {
    await env.runtime.runPromise(
      Effect.gen(function* () {
        const records = yield* GitHubRecords;

        yield* records.shepherdAdd({ repo: decodeRepo(repoName), number: 2 });
      }),
    );

    await body(env);
  } finally {
    await close(env);
  }
};

const recordOf = (env: Env, number: number) =>
  env.runtime.runPromise(
    Effect.gen(function* () {
      const records = yield* GitHubRecords;

      return (yield* records.shepherdList({ repo: decodeRepo(repoName) })).find(
        (each) => each.number === number,
      );
    }),
  );

const eventFor = (
  number: number,
  mark: string,
  options: { readonly stranger?: boolean; readonly branch?: string } = {},
): Finding => ({
  key: `${repoName}#${number}:review:r${number}`,
  kind: "review",
  summary:
    options.stranger === true
      ? `${repoName}#${number}: someone asked for changes`
      : `${repoName}#${number}: a comment`,
  repo: decodeRepo(repoName),
  data: {
    number,
    author: options.stranger === true ? "stranger" : "reviewer",
    url: null,
    trusted: options.stranger !== true,
    mark,
    branch: options.branch ?? branch,
  },
});

test("each pull request in a pass is marked with its own mark", async () => {
  await withEnv("marks", async (env) => {
    const done = await actOn(env, "watch", [
      eventFor(1, "mark-one"),
      eventFor(2, "mark-two", { branch: upper }),
      eventFor(1, "mark-one"),
    ]);

    expect(done.failure).toBeUndefined();

    const first = await recordOf(env, 1);
    const second = await recordOf(env, 2);

    expect(first === undefined ? undefined : seenOf(first).mark).toBe(
      "mark-one",
    );
    expect(second === undefined ? undefined : seenOf(second).mark).toBe(
      "mark-two",
    );
  });
});

test("a review from a stranger is noted once for each pull request it's on", async () => {
  await withEnv("asked", async (env) => {
    const done = await actOn(env, "watch", [
      eventFor(1, "a", { stranger: true }),
      eventFor(2, "b", { stranger: true, branch: upper }),
    ]);

    expect(done.failure).toBeUndefined();

    const noted = await env.runtime.runPromise(
      Effect.gen(function* () {
        const log = yield* Log;

        return (yield* log.read({ limit: 50 })).entries.filter((each) =>
          each.text.includes("asking for changes"),
        );
      }),
    );

    expect(noted).toHaveLength(2);
  });
});

test("a pull request let go leaves the list and clears the notifications of its own branch only", async () => {
  await withEnv("notifications", async (env) => {
    env.world.notifications.push(
      {
        id: "t-own",
        type: "CheckSuite",
        title: `CI failed for ${branch} branch`,
        url: null,
      },
      {
        id: "t-other",
        type: "CheckSuite",
        title: `CI failed for ${upper} branch`,
        url: null,
      },
      {
        id: "t-pull",
        type: "PullRequest",
        title: "Feature",
        url: `https://api.github.com/repos/${repoName}/pulls/1`,
      },
    );

    const done = await actOn(env, "sweep", [
      {
        key: `${repoName}#1:let-go:MERGED`,
        kind: "let-go",
        summary: `${repoName}#1 is merged`,
        repo: decodeRepo(repoName),
        data: { number: 1, mark: "m", branch, ended: "merged" },
      },
    ]);

    expect(done.failure).toBeUndefined();
    expect([...env.world.done].sort()).toEqual(["t-own", "t-pull"]);
    expect(await recordOf(env, 1)).toBeUndefined();
    expect(await recordOf(env, 2)).toBeDefined();
  });
});

const logged = (env: Env) =>
  env.runtime.runPromise(
    Effect.gen(function* () {
      const log = yield* Log;

      return (yield* log.read({ limit: 50 })).entries
        .map((each) => each.text)
        .filter(
          (text) =>
            text.includes("stopped looking after") &&
            text.endsWith("it merged"),
        );
    }),
  );

test("a sweep removes the merged pull requests, stopped or not, and says so in the Log", async () => {
  await withEnv("merged", async (env) => {
    await env.runtime.runPromise(
      Effect.gen(function* () {
        const records = yield* GitHubRecords;

        yield* records.shepherdStop({ repo: decodeRepo(repoName), number: 2 });
      }),
    );

    env.world.state = "MERGED";

    const done = await pass(env, "sweep");

    expect(done.failure).toBeUndefined();
    expect(await recordOf(env, 1)).toBeUndefined();
    expect(await recordOf(env, 2)).toBeUndefined();
    expect((await logged(env)).toSorted()).toEqual([
      `Shepherd stopped looking after ${repoName}#1 because it merged`,
      `Shepherd stopped looking after ${repoName}#2 because it merged`,
    ]);
  });
});

test("a sweep finds a review on a commit it has already read, and once", async () => {
  const env = await open("review");

  try {
    const found = async () =>
      (await pass(env, "sweep")).out?.findings.map((each) => each.key) ?? [];

    expect(await found()).toEqual([]);

    env.world.reviews.push({
      id: "r1",
      login: "reviewer",
      body: "Please change this",
      at: env.world.clock,
    });

    expect(await found()).toEqual([`${repoName}#1:review:r1`]);

    env.world.mergeable = "UNKNOWN";

    expect((await pass(env, "sweep")).found).toEqual([]);

    env.world.mergeable = "CONFLICTING";

    expect((await found()).map((key) => key.split(":")[1])).toEqual([
      "conflict",
    ]);

    env.world.mergeable = "UNKNOWN";

    expect((await pass(env, "sweep")).found).toEqual([]);
  } finally {
    await close(env);
  }
});

test("a pull request stopped by hand stays listed with its reason while it's open", async () => {
  await withEnv("stopped", async (env) => {
    await env.runtime.runPromise(
      Effect.gen(function* () {
        const records = yield* GitHubRecords;

        yield* records.shepherdStop({ repo: decodeRepo(repoName), number: 1 });
      }),
    );

    const done = await pass(env, "sweep");

    expect(done.failure).toBeUndefined();

    const kept = await recordOf(env, 1);

    expect([kept?.state, kept?.stopped]).toEqual([
      "stopped",
      "Taken away from Shepherd",
    ]);

    // It isn't read again within a day, so a merge in between waits for the next check
    env.world.state = "MERGED";

    expect((await pass(env, "sweep")).failure).toBeUndefined();
    expect((await recordOf(env, 1))?.state).toBe("stopped");
  });
});

test("out of work time a sweep reads only the pull requests set to any hours", async () => {
  await withEnv("night", async (env) => {
    await env.runtime.runPromise(
      Effect.gen(function* () {
        const records = yield* GitHubRecords;
        const repo = decodeRepo(repoName);

        yield* records.shepherdAdd({ repo, number: 1, hours: "any" });
        yield* records.shepherdAdd({ repo, number: 3, hours: "any" });
        yield* records.shepherdStop({ repo, number: 3 });
      }),
    );

    comment(env);
    await on(env, TestClock.setTime(night));

    const swept = await pass(env, "sweep");

    expect(swept.failure).toBeUndefined();
    expect(new Set(env.world.asked)).toEqual(new Set([1]));
    expect(swept.out?.findings.map((each) => each.kind)).toContain("comment");
    expect((await recordOf(env, 2))?.state).toBe("off-hours");
    expect((await recordOf(env, 3))?.state).toBe("stopped");
  });
});
