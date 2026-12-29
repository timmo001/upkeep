/**
 * What an approved fix leaves behind, end to end over `testing.ts`'s
 * environment: one line in the Inbox thread it was sent to, saying what really
 * happened, and a bot's draft marked ready only once nothing is left.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real git and files, outside the code under test */
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { Service as GitHubRecords } from "@upkeep/api/github/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { InboxMessageId, InboxThreadId } from "@upkeep/api/ids";
import { Effect } from "effect";
import { outsidePush } from "../../checkouts/testing.ts";
import {
  answer,
  branch,
  close,
  comment,
  decodeRepo,
  monday,
  on,
  open,
  openHeld,
  originOf,
  pass,
  repoName,
  type Env,
  type World,
} from "./testing.ts";

const withEnv = async (seed: string, body: (env: Env) => Promise<void>) => {
  const env = await open(seed);

  try {
    await body(env);
  } finally {
    await close(env);
  }
};

/** Holds a fix for a comment and sends it to the Inbox thread `thread_1`. */
const holdAndSend = async (env: Env) => {
  comment(env);
  await pass(env, "watch");
  env.probe.row = "ask";
  await pass(env, "fix");

  await on(
    env,
    Effect.gen(function* () {
      const held = yield* Held;
      const [item] = yield* openHeld;

      if (item !== undefined)
        yield* held.markSent({
          held: item.id,
          thread: InboxThreadId.make("thread_1"),
          message: InboxMessageId.make("card_1"),
        });
    }),
  );
};

const said = (env: Env) => env.world.inbox.map((each) => each.body);

/** The line for the fix `holdAndSend` holds, with what the person raised. */
const pushed = [
  "Pushed the approved fix to acme/widgets#1. Nothing to resolve or reply to.",
  "What people raised on acme/widgets#1:",
  "- reviewer in a comment: \u201cev1 please change this\u201d ([on GitHub](https://github.com/acme/widgets/pull/1#c1))\n  - The agent left no note on it.",
  "Nothing was posted in answer to them. Any answer is yours to write.",
].join("\n\n");

const comments =
  "Nothing was pushed to acme/widgets#1: the approved fix no longer applies to the branch. The comments are still open on GitHub.";

test("an approved fix says once, in the thread it was sent to, that it was pushed", async () => {
  await withEnv("told-pushed", async (env) => {
    await holdAndSend(env);
    await answer(env, "approve");
    await pass(env, "fix");
    await pass(env, "fix");

    expect(env.world.inbox).toEqual([
      {
        thread: "thread_1",
        body: pushed,
      },
    ]);
  });
});

test("an approved fix that no longer applies says nothing was pushed", async () => {
  await withEnv("told-gone", async (env) => {
    env.probe.files = [{ name: "x.txt", content: "fix\n" }];
    await holdAndSend(env);
    outsidePush(env.world.root, repoName, branch, "x.txt", "other\n", "Other");
    await answer(env, "approve");
    await pass(env, "fix");

    expect(said(env)).toEqual([comments]);
  });
});

test("a refused push says so once, however often it's tried, and then that it was pushed", async () => {
  await withEnv("told-refused", async (env) => {
    await holdAndSend(env);

    const hook = `${originOf(env.world)}/hooks/pre-receive`;

    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    await answer(env, "approve");
    await pass(env, "fix");
    await pass(env, "fix");

    expect(said(env)).toEqual([
      "Nothing was pushed to acme/widgets#1: the push didn't go through, and Shepherd tries again on its next pass. The comments are still open on GitHub.",
    ]);

    rmSync(hook);
    await pass(env, "fix");

    expect(said(env).slice(1)).toEqual([pushed]);
  });
});

test("an Inbox that can't be reached doesn't fail the fix, and a dropped fix gets no line", async () => {
  await withEnv("told-unreachable", async (env) => {
    await holdAndSend(env);
    env.world.inboxDown = true;
    await answer(env, "approve");

    expect((await pass(env, "fix")).out?.outcome).toBe("done");
    expect(said(env)).toEqual([]);

    env.world.inboxDown = false;
    await holdAndSend(env);
    await answer(env, "drop");
    await pass(env, "fix");

    expect(said(env)).toEqual([]);
  });
});

/** A reviewer asks for changes with one thread, and a bot makes it a draft for it. */
const requestChanges = (world: World, body = "Please") => {
  const at = monday + 1000;

  world.reviews.push({ id: "r1", login: "reviewer", body, at });
  world.threads.push({
    id: "T1",
    resolved: false,
    comments: [{ id: "tc1", login: "reviewer", body: "ev9 rename", at }],
  });
  world.draft = { by: "Bot", at: at + 5000 };
};

/** What the Log's record of the fix ends with, pushed or with nothing to push. */
const fixedText = async (env: Env) =>
  env.runtime.runPromise(
    Effect.gen(function* () {
      const records = yield* GitHubRecords;

      return (yield* records.shepherdEvents({
        repo: decodeRepo(repoName),
        number: 1,
        limit: 500,
      })).find((event) => event.kind === "fixed" || event.kind === "skipped")
        ?.text;
    }),
  );

/** Item 1 is the review and item 2 its thread. */
const both = "Item 1: resolve\nItem 2: resolve";

const drafts: ReadonlyArray<{
  readonly name: string;
  readonly body?: string;
  readonly talk?: string;
  readonly change?: (world: World) => void;
  readonly ends: string;
}> = [
  { name: "everything dealt with", ends: "Marked it ready for review." },
  {
    name: "a review with no words of its own has its thread answered",
    body: "",
    talk: "Item 2: resolve",
    ends: "Marked it ready for review.",
  },
  {
    name: "a review's own words are unanswered",
    talk: "Item 2: resolve",
    ends: "It stays a draft: 1 request is still unanswered.",
  },
  {
    name: "a person made it a draft",
    change: (world) => {
      world.draft = { by: "User", at: monday + 6000 };
    },
    ends: "It stays a draft: a person made it a draft.",
  },
  {
    name: "a bot made it a draft for something else",
    change: (world) => {
      world.draft = { by: "Bot", at: monday + 3_600_000 };
    },
    ends: "It stays a draft: a bot made it a draft for something other than a review.",
  },
  {
    name: "a thread is unanswered",
    talk: "Item 1: resolve",
    ends: "It stays a draft: 1 request is still unanswered.",
  },
  {
    name: "a resolve failed",
    change: (world) => {
      world.refuses.add("resolve");
    },
    ends: "It stays a draft: a reply or resolve didn't go through.",
  },
  {
    name: "it conflicts",
    change: (world) => {
      world.mergeable = "CONFLICTING";
    },
    ends: "It stays a draft: it conflicts with its base.",
  },
  {
    name: "GitHub refuses",
    change: (world) => {
      world.refuses.add("ready");
    },
    ends: "GitHub refused to mark it ready for review, so it stays a draft.",
  },
];

// A fix that writes what the branch already has leaves nothing to push
for (const changes of [true, false])
  for (const each of drafts)
    test(`a bot's draft, ${each.name}${changes ? "" : ", with nothing to push"}`, async () => {
      await withEnv(`draft-${each.name}-${changes}`, async (env) => {
        requestChanges(env.world, each.body);
        each.change?.(env.world);
        env.probe.talk = each.talk ?? both;

        if (!changes) env.probe.files = [{ name: "f.txt", content: "f" }];

        await pass(env, "watch");

        const fixed = await pass(env, "fix");

        const text = await fixedText(env);

        expect(fixed.out?.outcome).toBe("done");
        expect(text).toStartWith(
          changes ? "Pushed a fix" : "Nothing to change",
        );
        expect(text).toEndWith(each.ends);
        expect(env.world.draft === null).toBe(
          each.ends === "Marked it ready for review.",
        );
      });
    });

/** The open held fix's Approve detail, and whether its message promises the draft. */
const promised = (env: Env) =>
  on(
    env,
    Effect.gen(function* () {
      const held = yield* Held;
      const [item] = yield* openHeld;

      const detail =
        item === undefined ? null : yield* held.detail({ held: item.id });

      return {
        approve: item?.choices[0]?.detail,
        says: detail?.explained?.message.includes(
          "Approve also marks it ready for review.",
        ),
      };
    }),
  );

const promises: ReadonlyArray<{
  readonly name: string;
  readonly talk: string;
  readonly draft: boolean;
  readonly says: boolean;
}> = [
  {
    name: "a bot's draft it will mark",
    talk: both,
    draft: true,
    says: true,
  },
  {
    name: "a thread it leaves unanswered",
    talk: "Item 1: resolve",
    draft: true,
    says: false,
  },
  {
    name: "a review it leaves unanswered",
    talk: "Item 2: resolve",
    draft: true,
    says: false,
  },
  {
    name: "a pull request that isn't a draft",
    talk: both,
    draft: false,
    says: false,
  },
];

for (const each of promises)
  test(`a held fix promises ready only when Approve will do it: ${each.name}`, async () => {
    await withEnv(`promise-${each.name}`, async (env) => {
      requestChanges(env.world);

      if (!each.draft) env.world.draft = null;

      env.probe.talk = each.talk;
      env.probe.row = "ask";
      await pass(env, "watch");
      await pass(env, "fix");

      expect(await promised(env)).toMatchObject({
        value: {
          approve: each.says
            ? "Push the fix and mark it ready for review"
            : "Push the fix",
          says: each.says,
        },
      });

      await answer(env, "approve");
      await pass(env, "fix");

      expect(env.world.draft === null).toBe(each.says || !each.draft);
    });
  });
