/**
 * Shepherd never replies to people, end to end over `testing.ts`'s
 * environment: a reply goes only in a thread that's a bot's and the user's
 * alone when it's posted, and what a person raised is told to the user in the
 * Inbox instead.
 */
import { expect, test } from "bun:test";
import { Service as GitHubRecords } from "@upkeep/api/github/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Effect, Exit, Schema } from "effect";
import {
  answer,
  close,
  comment,
  decodeRepo,
  monday,
  on,
  open,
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

const person = "reviewer";
const bot = "copilot-pull-request-reviewer";

/** A thread on the pull request, one comment from each login in turn. */
const thread = (world: World, ...logins: ReadonlyArray<string>) => {
  world.threads.push({
    id: "T1",
    resolved: false,
    comments: [],
  });

  for (const login of logins) says(world, login);
};

const says = (world: World, login: string) => {
  const comments = world.threads[0]?.comments;

  comments?.push({
    id: `tc${comments.length + 1}`,
    login,
    body: `ev${comments.length + 1} please rename this`,
    at: monday + 1000 + comments.length,
    ...(login === bot && { bot: true }),
  });
};

/** What has been posted as the user: in threads and in the conversation. */
const posted = (world: World) =>
  [...world.threads.flatMap((each) => each.comments), ...world.comments].filter(
    (each) => each.login === "me",
  );

const resolved = (world: World) => world.threads[0]?.resolved;

/** A person's item fixed, with a reply the agent shouldn't have written. */
const fixed =
  "Item 1: tell Renamed it, as #7 asked.\nItem 1: reply Done.\nItem 1: resolve";

const botTalk = "Item 1: reply It's renamed in f.txt.\nItem 1: resolve";

const link = `https://github.com/${repoName}/pull/1#tc1`;

const shipped = async (env: Env) => {
  await pass(env, "watch");

  return pass(env, "fix");
};

const held = async (env: Env) => {
  env.probe.row = "ask";
  await shipped(env);
};

const approve = async (env: Env) => {
  await answer(env, "approve");

  return pass(env, "fix");
};

test("a person's thread is resolved, not replied to, and the user is told in the pull request's thread", async () => {
  await withEnv("replies-person", async (env) => {
    thread(env.world, person);
    env.probe.talk = fixed;

    expect((await shipped(env)).out?.outcome).toBe("done");

    expect(posted(env.world)).toEqual([]);
    expect(resolved(env.world)).toBe(true);
    expect(env.world.inbox).toHaveLength(1);

    const [message] = env.world.inbox;

    expect(message?.subject).toBe(`Shepherd on ${repoName}#1`);
    expect(message?.body).toContain(`[on GitHub](${link})`);
    expect(message?.body).toContain("reviewer on `a.txt`");
    expect(message?.body).toContain(`Renamed it, as ${repoName}#7 asked.`);
    expect(message?.body).toContain("The thread is resolved.");
    expect(message?.body).toContain("Nothing was posted");
    expect(message?.body).not.toContain("draft");
  });
});

test("a person's thread fixed by an approved held fix is told in the thread it was sent to, with no reply", async () => {
  await withEnv("replies-approved", async (env) => {
    thread(env.world, person);
    env.probe.talk = fixed;
    await held(env);

    expect((await approve(env)).out?.outcome).toBe("done");

    expect(posted(env.world)).toEqual([]);
    expect(resolved(env.world)).toBe(true);
    expect(env.world.inbox).toHaveLength(1);
    expect(env.world.inbox[0]?.body).toContain(`[on GitHub](${link})`);
  });
});

test("a bot's thread with no one else in it gets the reply, and the Inbox nothing", async () => {
  await withEnv("replies-bot", async (env) => {
    thread(env.world, bot);
    env.probe.talk = botTalk;
    await shipped(env);

    expect(posted(env.world).map((each) => each.body)).toEqual([
      "It's renamed in f.txt.",
    ]);
    expect(resolved(env.world)).toBe(true);
    expect(env.world.inbox).toEqual([]);
  });
});

test("a person who joins a bot's thread while the fix is held stops the reply and the resolve, and the user is told", async () => {
  await withEnv("replies-joined", async (env) => {
    thread(env.world, bot);
    env.probe.talk = botTalk;
    env.world.draft = { by: "Bot", at: monday + 6000 };
    await held(env);
    says(env.world, person);
    await approve(env);

    expect(posted(env.world)).toEqual([]);
    expect(resolved(env.world)).toBe(false);
    expect(env.world.draft).not.toBeNull();

    const body = env.world.inbox[0]?.body;

    expect(body).toContain("Left 1 thread open.");
    expect(body).toContain("Didn't post 1 reply.");
    expect(body).toContain("A reply was drafted and not posted");
    expect(body).toContain("ev2 please rename this");
    expect(body).toContain(`pull/1#tc2)`);
    expect(body).toContain("The thread is still open");
  });
});

test("a person who speaks again after the agent read their thread keeps it open", async () => {
  await withEnv("replies-again", async (env) => {
    thread(env.world, person);
    env.probe.talk = fixed;
    await held(env);
    says(env.world, person);
    await approve(env);

    expect(resolved(env.world)).toBe(false);
    expect(env.world.inbox[0]?.body).toContain("ev2 please rename this");
    expect(env.world.inbox[0]?.body).toContain(
      "this was said after the agent read it",
    );
  });
});

test("a person who joins a bot's thread while the agent works keeps it open", async () => {
  await withEnv("replies-meanwhile", async (env) => {
    thread(env.world, bot);
    env.probe.talk = botTalk;
    env.probe.mid = "join";
    await shipped(env);

    expect(posted(env.world)).toEqual([]);
    expect(resolved(env.world)).toBe(false);
    expect(env.world.inbox).toHaveLength(1);
    expect(env.world.inbox[0]?.body).toContain("wait, not like that");
    expect(env.world.inbox[0]?.body).toContain("The thread is still open");
  });
});

for (const each of [
  {
    name: "that can't be read",
    change: (world: World) => world.refuses.add("read"),
  },
  {
    name: "with more comments than are read",
    change: (world: World) => {
      const [first] = world.threads;

      if (first !== undefined) first.more = true;
    },
  },
])
  test(`a bot's thread ${each.name} gets no reply`, async () => {
    await withEnv(`replies-${each.name}`, async (env) => {
      thread(env.world, bot);
      each.change(env.world);
      env.probe.talk = botTalk;

      expect((await shipped(env)).out?.outcome).toBe("done");
      expect(posted(env.world)).toEqual([]);
    });
  });

test("a plain comment is never answered, a person's or a bot's", async () => {
  await withEnv("replies-comments", async (env) => {
    comment(env);
    env.world.comments.push({
      id: "bot1",
      login: bot,
      body: "ev2 rename this too",
      at: env.world.clock + 1000,
      bot: true,
    });
    env.probe.talk = "Item 1: reply Kept.\nItem 2: reply Kept too.";

    expect((await shipped(env)).out?.outcome).toBe("done");
    expect(posted(env.world)).toEqual([]);
    expect(env.world.inbox).toHaveLength(1);
    expect(env.world.inbox[0]?.body).toContain("Kept.");
    expect(env.world.inbox[0]?.body).not.toContain("Kept too.");
  });
});

test("a person's request turned down leaves a bot's draft a draft, and says so", async () => {
  await withEnv("replies-draft", async (env) => {
    thread(env.world, person);
    env.world.reviews.push({
      id: "r1",
      login: person,
      body: "",
      at: monday + 1000,
    });
    env.world.draft = { by: "Bot", at: monday + 6000 };
    env.probe.talk = "Item 1: tell The name matches the docs, so it stays.";
    await shipped(env);

    expect(env.world.draft).not.toBeNull();
    expect(resolved(env.world)).toBe(false);
    expect(env.world.inbox[0]?.body).toContain("The thread is still open.");
    expect(env.world.inbox[0]?.body).toContain(
      "It stays a draft until you've answered",
    );
  });
});

test("an Inbox that can't be reached leaves the link in the Log, and the fix is done", async () => {
  await withEnv("replies-unreachable", async (env) => {
    thread(env.world, person);
    env.probe.talk = fixed;
    env.world.inboxDown = true;

    expect((await shipped(env)).out?.outcome).toBe("done");

    const exit = await on(
      env,
      Effect.gen(function* () {
        const log = yield* Log;

        return (yield* log.read({ limit: 50 })).entries.filter(
          (each) => each.notable && each.text.includes(link),
        );
      }),
    );

    expect(Exit.isSuccess(exit) ? exit.value : []).toHaveLength(1);
  });
});

/** As a run that stopped after telling the user, before it took the events up. */
const forgetTakenUp = (env: Env) =>
  on(
    env,
    Effect.gen(function* () {
      const records = yield* GitHubRecords;
      const repo = decodeRepo(repoName);

      const [record] = yield* records.shepherdList({ repo });

      const seen = Schema.decodeUnknownSync(
        Schema.Record(Schema.String, Schema.Json),
      )(record?.seen);

      yield* records.shepherdUpdate({
        repo,
        number: 1,
        seen: Object.assign({}, seen, { takenUp: [] }),
      });
    }),
  );

test("a fix run again after telling the user doesn't tell them twice", async () => {
  await withEnv("replies-retried", async (env) => {
    comment(env);
    env.probe.talk = "Item 1: tell Renamed it.\nItem 1: resolve";
    await shipped(env);
    await forgetTakenUp(env);
    await pass(env, "watch");
    await pass(env, "fix");

    expect(env.probe.calls).toBe(2);
    expect(env.world.inbox).toHaveLength(1);
  });
});
