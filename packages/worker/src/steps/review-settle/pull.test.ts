/**
 * An approved pull request end to end over a bare origin and a stand-in for
 * GitHub's API: what's read for the card, what Approve pushes and sends, and
 * every way it stops instead. git reaches the origin for github.com through a
 * global config of the test's own.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { layerHttpClient, GitHub } from "@timmo001/effect-gh";
import { cardItem } from "@upkeep/server/held/pull";
import { pullFace } from "@upkeep/server/held/pull-face";
import { layer as heldLayer } from "@upkeep/server/held/testing";
import { Service as GitHubData } from "@upkeep/api/github/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import type { AnswerHeld, PullAsk, PullCard } from "@upkeep/api/held/Schema";
import { saidOf, seenOf } from "@upkeep/api/held/pull";
import { ShepherdPr } from "@upkeep/api/github/Schema";
import { Sent } from "@upkeep/api/inbox/Schema";
import {
  CoordinatorId,
  type HeldId,
  InboxMessageId,
  InboxThreadId,
  MachineId,
  SessionId,
} from "@upkeep/api/ids";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import {
  DateTime,
  Effect,
  FileSystem,
  Layer,
  ManagedRuntime,
  Option,
  Predicate,
  Redacted,
  Schema,
  Struct,
} from "effect";
import {
  HttpClient,
  HttpClientError,
  HttpClientResponse,
} from "effect/http";
import {
  originOf,
  removeRoot,
  repoSlug,
  seedOrigin,
  sh,
  tempRoot,
  tipOn,
  tryGit,
} from "../../checkouts/testing.ts";
import { gather } from "../../checkouts/pull.ts";
import { GitHubAccess } from "../../runtime/GitHub.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { current } from "../deps/testing.ts";
import { settlePull } from "./pull.ts";

const repo = repoSlug("acme/widgets");
const session = SessionId.make("ses_builder");
const machine = MachineId.make("station");

const body =
  "## What\r\nA change  \nfor @acme/team<!-- note -->\n\n- [ ] I tried it\n- [ ] I read it\n```\n- [ ] I tried it\n```\nlast line, no newline";

type Opened = {
  readonly number: number;
  state: string;
  title: string;
  body: string;
  base: { ref: string };
  readonly head: {
    ref: string;
    sha: string;
    repo: { full_name: string };
  };
  readonly html_url: string;
  readonly created_at: string;
};

/** What a request to open or edit a pull request may carry, and nothing else. */
const Written = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  body: Schema.optionalKey(Schema.String),
  head: Schema.optionalKey(Schema.String),
  head_repo: Schema.optionalKey(Schema.String),
  base: Schema.optionalKey(Schema.String),
  draft: Schema.optionalKey(Schema.Boolean),
});

const readWritten = Schema.decodeUnknownSync(Schema.fromJsonString(Written), {
  onExcessProperty: "error",
});

const write = (file: string, text: string) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;

      yield* fs.makeDirectory(file.slice(0, file.lastIndexOf("/")), {
        recursive: true,
      });
      yield* fs.writeFileString(file, text);
    }).pipe(Effect.provide(BunServices.layer)),
  );

/** GitHub as far as a pull request goes, reading branches from the bare origin. */
const newGitHub = (root: string) => {
  const pulls: Array<Opened> = [];
  const sent: Array<typeof Written.Type> = [];
  const cut = { before: false, after: false, lost: false };

  const client = HttpClient.make((request) =>
    Effect.suspend(() => {
      const url = new URL(request.url);
      const path = url.pathname.replace(`/repos/${repo}/`, "");

      const reply = (value: Schema.Json, status = 200) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json(value, { status })),
        );

      if (cut.lost)
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request }),
          }),
        );

      const given = () => {
        if (!Predicate.isTagged(request.body, "Uint8Array"))
          throw new Error("nothing sent");

        return readWritten(new TextDecoder().decode(request.body.body));
      };

      if (path.startsWith("git/ref/heads/")) {
        const sha = tipOn(
          root,
          repo,
          decodeURIComponent(path.slice("git/ref/heads/".length)),
        );

        return sha === undefined
          ? reply({ message: "Not Found" }, 404)
          : reply({ object: { sha } });
      }

      if (path === "pulls" && request.method === "GET") {
        const branch = url.searchParams.get("head")?.split(":")[1];

        return reply(
          pulls.filter((pull) => pull.head.ref === branch).toReversed(),
        );
      }

      if (path === "pulls") {
        if (cut.before) return Effect.die("cut off before it opened");

        const input = given();
        sent.push(input);
        const ref = (input.head ?? "").split(":")[1] ?? "";
        const number = pulls.length + 1;

        const pull: Opened = {
          number,
          state: "open",
          title: input.title ?? "",
          body: input.body ?? "",
          base: { ref: input.base ?? "" },
          head: {
            ref,
            sha: tipOn(root, repo, ref) ?? "",
            repo: { full_name: repo },
          },
          html_url: `https://github.com/${repo}/pull/${number}`,
          created_at: new Date().toISOString(),
        };

        pulls.push(pull);

        return cut.after
          ? Effect.die("cut off after it opened")
          : reply(pull, 201);
      }

      const found = pulls[Number(path.split("/")[1]) - 1];

      if (found === undefined) return reply({ message: "Not Found" }, 404);

      if (request.method === "PATCH") {
        const input = given();
        sent.push(input);

        if (input.title !== undefined) found.title = input.title;

        if (input.body !== undefined) found.body = input.body;

        if (input.base !== undefined) found.base = { ref: input.base };
      }

      return reply(found);
    }),
  );

  return { client, pulls, sent, cut };
};

const open = async () => {
  const root = tempRoot();
  const folder = `${root}/work`;

  seedOrigin(root, repo);
  await write(
    `${root}/gitconfig`,
    `[url "file://${root}/origins/"]\n\tinsteadOf = https://github.com/\n[user]\n\tname = Ann\n\temail = ann@example.test\n`,
  );
  process.env.GIT_CONFIG_GLOBAL = `${root}/gitconfig`;
  sh(root, ["clone", "--quiet", originOf(root, repo), folder]);
  sh(folder, ["checkout", "--quiet", "-b", "feature"]);

  const commit = async (name: string) => {
    await write(`${folder}/${name}`, `${name}\n`);
    sh(folder, ["add", name]);
    sh(folder, ["commit", "--quiet", "-m", name]);

    return sh(folder, ["rev-parse", "HEAD"]).trim();
  };

  const first = await commit("change.txt");

  await write(`${root}/text/body.md`, body);

  const github = newGitHub(root);
  const told: Array<string> = [];
  const said: Array<string> = [];
  const logged: Parameters<typeof heldLayer>[0] = [];
  const shepherded: Array<number> = [];

  const access = Layer.effect(
    GitHubAccess,
    Effect.gen(function* () {
      const client = yield* GitHub;

      return GitHubAccess.of({
        client: () => Effect.succeed(client),
        asUser: () => Effect.succeed(client),
        token: () => Effect.succeed(Option.none()),
      });
    }),
  ).pipe(
    Layer.provide(
      layerHttpClient({ token: Redacted.make("token") }).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, github.client)),
        Layer.provide(BunServices.layer),
      ),
    ),
  );

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      heldLayer(logged, { publicUrl: "https://upkeep.example" }),
      access,
      runLogLayer,
      Layer.succeed(CurrentRun, current(false)),
      BunServices.layer,
      Layer.mock(Sessions)({
        wake: (input) =>
          Effect.sync(() => {
            told.push(input.message);
          }),
      }),
      Layer.mock(Inbox)({
        send: (input) =>
          Effect.sync(() => {
            said.push(input.body);

            return Sent.make({
              thread: InboxThreadId.make("thr_1"),
              message: InboxMessageId.make("msg_1"),
            });
          }),
      }),
      Layer.mock(GitHubData)({
        shepherdAdd: ({ repo, number }) =>
          Effect.map(DateTime.now, (at) => {
            shepherded.push(number);

            return ShepherdPr.make({
              repo,
              number,
              state: "watching",
              addedAt: at,
              updatedAt: at,
            });
          }),
      }),
    ),
  );

  const bodyFile = `${root}/text/body.md`;

  const bare = {
    repo,
    base: "main",
    branch: "feature",
    folder,
    title: "Add a change",
  };

  const ask = { ...bare, bodyFile, boxes: [5, 6] };

  /** Hands it in as the server does, from what the worker read. */
  const hand = (given: PullAsk = ask, blanks?: PullCard["blanks"]) =>
    runtime.runPromise(
      Effect.gen(function* () {
        const { card, commits, diff } = yield* gather(given);
        const held = yield* Held;

        return yield* held.hold(
          cardItem({
            input: {
              kind: "review",
              coordinator: CoordinatorId.make("general"),
              title: "",
              summary: "",
              choices: [],
              about: { thread: "Add a change" },
            },
            ask: Struct.assign({ folder }, given),
            session: {
              id: session,
              machine,
              owner: { coordinator: CoordinatorId.make("general") },
            },
            card: Struct.assign(card, blanks ? { blanks } : {}),
            commits,
            diff,
          }),
        );
      }),
    );

  const answer = (id: HeldId, more: Partial<AnswerHeld> = {}) =>
    runtime.runPromise(
      Effect.gen(function* () {
        const held = yield* Held;
        const card = (yield* held.detail({ held: id }))?.pull;

        return yield* held.answer({
          held: id,
          choice: "approve",
          from: "dashboard",
          ...(card !== undefined && { seen: seenOf(card), ticked: [] }),
          ...more,
        });
      }),
    );

  const settle = (id: HeldId, choice = "approve") =>
    runtime.runPromise(
      Effect.gen(function* () {
        const held = yield* Held;
        const item = yield* held.get({ held: id });
        const detail = yield* held.detail({ held: item.id });

        if (detail?.pull === undefined) throw new Error("no card");

        return yield* settlePull({ item, choice }, detail.pull);
      }),
    );

  const card = (id: HeldId) =>
    runtime.runPromise(
      Effect.flatMap(Held, (held) => held.detail({ held: id })),
    );

  const waiting = () =>
    runtime.runPromise(
      Effect.flatMap(Held, (held) => held.list({ states: ["open"] })),
    );

  return {
    root,
    folder,
    first,
    commit,
    github,
    told,
    said,
    logged,
    shepherded,
    runtime,
    hand,
    ask,
    bare,
    answer,
    settle,
    card,
    waiting,
  };
};

let world: Awaited<ReturnType<typeof open>>;
let config: string | undefined;

beforeEach(async () => {
  config = process.env.GIT_CONFIG_GLOBAL;
  world = await open();
});

afterEach(async () => {
  await world.runtime.dispose();

  if (config === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = config;
  removeRoot(world.root);
});

test("Approve pushes the card's commit and sends its text with only the ticks changed", async () => {
  const item = await world.hand({ ...world.ask, shepherd: true });
  const { pull } = (await world.card(item.id)) ?? {};

  expect(pull?.commit).toBe(world.first);
  expect(pull?.body).toBe(body);
  expect(pull?.boxes).toEqual([
    { line: 5, label: "I tried it" },
    { line: 6, label: "I read it" },
  ]);
  expect(pull?.hidden).toEqual({
    comments: [3],
    template: false,
    invisible: [],
    mentions: [{ line: 3, name: "acme/team" }],
  });
  expect(pull?.files).toEqual([{ path: "change.txt", added: 1, removed: 0 }]);
  expect(item.choices[0]?.detail).toContain(
    `Push ${world.first.slice(0, 8)} to the new branch acme/widgets:feature, open a pull request on acme/widgets into main, and hand it to Shepherd`,
  );

  // None of these is what the card showed
  await write(`${world.root}/text/body.md`, "something else");
  await world.commit("later.txt");
  await write(`${world.folder}/dirty.txt`, "dirty");

  await world.answer(item.id, { ticked: [6], device: "Phone" });
  await world.settle(item.id);

  expect(tipOn(world.root, repo, "feature")).toBe(world.first);
  expect(world.github.sent[0]?.body).toBe(
    body.replace("- [ ] I read it", "- [x] I read it"),
  );
  expect(world.github.sent[0]?.title).toBe("Add a change");
  expect(world.shepherded).toEqual([1]);
  expect(world.told[0]).toContain("Left unticked: I tried it");
  expect(world.said).toEqual([world.told[0] ?? ""]);
  // The Log names the sign-in that approved it
  expect(world.logged.map((entry) => entry.text)).toContain(
    "Opened acme/widgets#1, approved with the sign-in “Phone”: https://github.com/acme/widgets/pull/1",
  );
  expect((await world.card(item.id))?.pull?.outcome).toHaveProperty(
    "_tag",
    "Done",
  );
  expect((await world.card(item.id))?.pull?.outcome).toMatchObject({
    number: 1,
  });

  await world.settle(item.id);
  expect(world.github.pulls).toHaveLength(1);
});

test("what the agent explained reaches the card, read as the card draws it", async () => {
  const item = await world.hand({
    ...world.ask,
    explained: {
      title: "Add a change",
      intent: "Adds one file.",
      checks: "Typecheck passed; the browser suites weren't run.",
      message: "Approve opens the pull request.",
      chapters: [{ title: "The file", overview: "One line.", files: [] }],
    },
  });

  expect(saidOf((await world.card(item.id)) ?? {})).toBe(
    "Adds one file.\n\nTypecheck passed; the browser suites weren't run.\n\n**The file**\n\nOne line.",
  );
});

const linked = (name: string, branch: string) => ({
  name,
  repo,
  headRepo: repo,
  branch,
});

const two = async () => ({
  code: await world.hand(
    { ...world.bare, body: "- [ ] Docs\nDocs: {{upkeep:docs}}", boxes: [1] },
    [linked("docs", "docs")],
  ),
  docs: await world.hand(
    {
      ...world.bare,
      branch: "docs",
      title: "Document it",
      body: "For {{upkeep:code}}",
    },
    [linked("code", "feature")],
  ),
});

test("two pull requests that name each other get each other's numbers", async () => {
  const { code, docs } = await two();

  await world.answer(code.id);
  await world.settle(code.id);

  expect(world.github.pulls[0]?.body).toBe("- [ ] Docs\nDocs: ");
  expect(world.said[0]).toContain(
    `The blank docs is empty until Upkeep opens the pull request from ${repo}:docs`,
  );

  // Ticked on GitHub meanwhile: it stays ticked
  const [first] = world.github.pulls;

  if (first !== undefined) first.body = "- [x] Docs\nDocs: ";

  await world.answer(docs.id);
  await world.settle(docs.id);

  expect(world.github.pulls.map((pull) => pull.body)).toEqual([
    `- [x] Docs\nDocs: ${repo}#2`,
    `For ${repo}#1`,
  ]);
  expect(world.said).toContain(`Filled in the blank docs in ${repo}#1.`);
  expect((await world.card(code.id))?.pull?.blanks).toMatchObject([
    { number: 2, filled: true },
  ]);

  // Once: another run writes nothing more
  const written = world.github.sent.length;
  await world.settle(code.id);
  await world.settle(docs.id);
  expect(world.github.sent).toHaveLength(written);
});

test("a blank stays empty when the other is dropped, or the text was edited", async () => {
  const { code, docs } = await two();

  await world.answer(code.id);
  await world.settle(code.id);
  await world.answer(docs.id, { choice: "drop" });
  await world.settle(docs.id, "drop");

  expect(world.said.at(-1)).toBe(
    `The blank docs in ${repo}#1 stays empty: its pull request was dropped.`,
  );

  const [first] = world.github.pulls;

  if (first !== undefined) first.body = "Rewritten";

  const again = await world.hand({
    ...world.bare,
    branch: "docs",
    title: "Document it again",
    body: "",
  });

  await world.answer(again.id);
  await world.settle(again.id);

  expect(world.github.pulls[0]?.body).toBe("Rewritten");
  expect(world.said.at(-1)).toContain("stays empty: the text was edited");
});

test("sent back or dropped, nothing is pushed and the thread hears it", async () => {
  const item = await world.hand();

  await world.answer(item.id, {
    choice: "revise-resume",
    text: "Not yet",
    notes: [{ line: 2, text: "Say why" }],
  });
  await world.settle(item.id, "revise-resume");

  expect(world.told[0]).toContain("Not yet\n\n- The text, line 2: Say why");

  const next = await world.hand();

  await world.answer(next.id, { choice: "drop" });
  await world.settle(next.id, "drop");

  expect(world.said).toEqual([
    expect.stringContaining("Sent back"),
    expect.stringContaining("Dropped"),
  ]);
  expect(world.github.pulls).toHaveLength(0);
  expect(tipOn(world.root, repo, "feature")).toBeUndefined();
});

test("only the user's own answer counts, and the first one stands", async () => {
  const item = await world.hand();
  const by = { session, name: "Coordinator" };

  for (const agent of [
    { from: "session", recordedBy: by },
    { from: "session", decidedBy: by },
    { from: "dashboard", decidedBy: by },
    { from: "inbox", recordedBy: by },
  ] as const)
    await expect(world.answer(item.id, agent)).rejects.toThrow(
      "Only the user's own answer counts",
    );

  // Never from the Inbox, a shell's answer neither: the refusal links the card
  for (const from of ["inbox", "cli"] as const)
    await expect(world.answer(item.id, { from })).rejects.toThrow(
      `answered on the dashboard or the phone app, never from the Inbox or a shell: https://upkeep.example/?sheet=review&held=${item.id}`,
    );

  await expect(world.answer(item.id, { ticked: [2] })).rejects.toThrow("box");

  const both = await Promise.allSettled([
    world.answer(item.id),
    world.answer(item.id),
  ]);

  expect(both.map((each) => each.status).toSorted()).toEqual([
    "fulfilled",
    "rejected",
  ]);

  await Promise.all([world.settle(item.id), world.settle(item.id)]);
  expect(world.github.pulls).toHaveLength(1);
});

test("a run cut off after the push, or after it opened, finishes once", async () => {
  const item = await world.hand();
  await world.answer(item.id);

  world.github.cut.before = true;
  await expect(world.settle(item.id)).rejects.toThrow();
  expect(world.github.pulls).toHaveLength(0);
  expect((await world.card(item.id))?.pull?.steps?.pushed).toBeDefined();
  world.github.cut.before = false;
  world.github.cut.after = true;
  await expect(world.settle(item.id)).rejects.toThrow();

  // Closed by the time it's looked at again: still the one this approval opened
  world.github.cut.after = false;
  const [opened] = world.github.pulls;

  if (opened !== undefined) opened.state = "closed";
  await world.settle(item.id);

  expect(world.github.pulls).toHaveLength(1);
  expect((await world.card(item.id))?.pull?.outcome).toHaveProperty(
    "_tag",
    "Done",
  );
});

/** Someone else's commit on the head branch, from a clone of their own. */
const theirs = async (from: string) => {
  const clone = `${world.root}/theirs`;

  sh(world.root, ["clone", "--quiet", originOf(world.root, repo), clone]);
  sh(clone, ["checkout", "--quiet", "-B", "feature", from]);
  await write(`${clone}/theirs.txt`, "theirs\n");
  sh(clone, ["add", "theirs.txt"]);
  sh(clone, ["commit", "--quiet", "-m", "theirs"]);
  sh(clone, ["push", "--quiet", "--force", "origin", "feature"]);

  return tipOn(world.root, repo, "feature");
};

for (const [name, from] of [
  ["moved forward by someone else", "origin/feature"],
  ["replaced by unrelated work", "origin/main"],
] as const)
  test(`a head branch ${name} is never overwritten: it asks again`, async () => {
    sh(world.folder, ["push", "--quiet", "origin", "feature"]);
    await world.commit("second.txt");
    const item = await world.hand();
    const there = await theirs(from);

    await world.answer(item.id);
    await world.settle(item.id);

    expect(tipOn(world.root, repo, "feature")).toBe(there);
    expect(world.github.pulls).toHaveLength(0);

    const [again] = await world.waiting();

    if (again === undefined) throw new Error("not asked again");

    expect(again.summary).toContain(`is now at ${there}`);
    const asked = await world.card(again.id);
    expect(asked?.pull?.replaces).toBe(item.id);
    expect(asked?.pull?.others?.commits.map((each) => each.subject)).toContain(
      "theirs",
    );
    expect((await world.card(item.id))?.pull?.outcome).toHaveProperty(
      "_tag",
      "Again",
    );
    expect((await world.card(item.id))?.pull?.outcome).toMatchObject({
      held: again.id,
    });
  });

test("a head branch that's gone since the card asks again, and then makes it", async () => {
  sh(world.folder, ["push", "--quiet", "origin", "feature"]);
  const item = await world.hand();
  sh(originOf(world.root, repo).replace("file://", ""), [
    "update-ref",
    "-d",
    "refs/heads/feature",
  ]);

  await world.answer(item.id);
  await world.settle(item.id);
  expect(
    tryGit(world.folder, ["ls-remote", "origin", "feature"]),
  ).toBeDefined();
  expect(tipOn(world.root, repo, "feature")).toBeUndefined();

  const [again] = await world.waiting();

  if (again === undefined) throw new Error("not asked again");

  await world.answer(again.id);
  await world.settle(again.id);
  expect(tipOn(world.root, repo, "feature")).toBe(world.first);
  expect(world.github.pulls).toHaveLength(1);
});

test("a base that moved under the change asks again with what it would show now", async () => {
  await world.commit("second.txt");
  const item = await world.hand();

  // Part of the change lands before Approve
  sh(world.folder, ["push", "--quiet", "origin", `${world.first}:main`]);

  await world.answer(item.id);
  await world.settle(item.id);

  expect(tipOn(world.root, repo, "feature")).toBeUndefined();
  expect(world.github.pulls).toHaveLength(0);

  const [again] = await world.waiting();

  if (again === undefined) throw new Error("not asked again");

  expect(again.summary).toContain("main has moved");
  expect(
    (await world.card(again.id))?.pull?.files?.map((file) => file.path),
  ).toEqual(["second.txt"]);

  await world.answer(again.id);
  await world.settle(again.id);
  expect(world.github.pulls).toHaveLength(1);
});

test("a GitHub that can't be reached asks again and says so", async () => {
  const item = await world.hand();
  world.github.cut.lost = true;

  await world.answer(item.id);
  await world.settle(item.id);

  const [again] = await world.waiting();

  if (again === undefined) throw new Error("not asked again");

  expect(again.summary).toContain("GitHub: couldn't connect");
  expect(world.said[0]).toContain("GitHub: couldn't connect");
});

test("an edit is written only while GitHub still has what the card showed", async () => {
  const first = await world.hand();
  await world.answer(first.id);
  await world.settle(first.id);

  const item = await world.hand({
    repo,
    number: 1,
    title: "Better",
    body: "New text\n",
  });

  const [opened] = world.github.pulls;

  if (opened !== undefined) opened.body = "Someone else's words";

  await world.answer(item.id);
  await world.settle(item.id);
  expect(world.github.pulls[0]?.title).toBe("Add a change");

  const [again] = await world.waiting();

  if (again === undefined) throw new Error("not asked again");

  expect((await world.card(again.id))?.pull?.before?.body).toBe(
    "Someone else's words",
  );

  await world.answer(again.id);
  await world.settle(again.id);
  expect(world.github.pulls[0]).toMatchObject({
    title: "Better",
    body: "New text\n",
  });
});

test("an edit that only ticks boxes is taken, and writes only the ticks", async () => {
  const first = await world.hand();
  await world.answer(first.id);
  await world.settle(first.id);

  const item = await world.hand({ repo, number: 1, boxes: [5, 6] });

  expect(item.summary).toBe("Tick 2 boxes on acme/widgets#1");

  await world.answer(item.id, { ticked: [6] });
  await world.settle(item.id);

  expect(world.github.pulls[0]?.body).toBe(
    body.replace("- [ ] I read it", "- [x] I read it"),
  );
  expect(world.github.sent.at(-1)).toEqual({
    body: body.replace("- [ ] I read it", "- [x] I read it"),
  });
  const card = (await world.card(item.id))?.pull;

  if (card === undefined) throw new Error("no card");

  expect(pullFace({ ...card, title: "Better" }).choices[0]?.detail).toBe(
    "Change the title of acme/widgets#1 and tick 2 boxes",
  );
});

test("a dirty folder, a box that isn't there and a picture are refused", async () => {
  await expect(world.hand({ ...world.ask, boxes: [1] })).rejects.toThrow(
    "isn't a box",
  );
  await expect(
    world.hand({ ...world.bare, body: "![a](./a.png)" }),
  ).rejects.toThrow("attachments");
  await expect(
    world.hand({ ...world.ask, title: "First line\nSecond line" }),
  ).rejects.toThrow("title has a line break");

  await write(`${world.folder}/dirty.txt`, "dirty");
  await expect(world.hand()).rejects.toThrow("uncommitted");
});
