/**
 * What Shepherd notices on a pull request, as properties: the same read gives
 * the same keys, each check counts once as its latest, a conflict or a moved
 * stack base is one event per head, nothing an untrusted person raised is
 * given to a fix, and what a fix took up is never given again.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { BunServices } from "@effect/platform-bun";
import { layerHttpClient } from "@timmo001/effect-gh";
import { expect, test } from "bun:test";
import { Effect, Layer, Redacted } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import {
  baseEvents,
  emptyCopilotReview,
  eventsOf,
  type Full,
  type Glance,
  forFix,
  keyOf,
  latestChecks,
  makeTrust,
  markOf,
  partsOf,
  type Noticed,
  untaken,
} from "./PullRequests.ts";

const names = gen.constantFrom("Lint", "Test", "Build", "Report");

const check = gen.record({
  name: names,
  state: gen.constantFrom("FAILURE", "SUCCESS", "PENDING", "ERROR"),
  url: gen.constantFrom("a", "b", "c"),
  at: gen.option(
    gen
      .int({ min: 0, max: 20 })
      .map((hour) => `2026-12-04T${String(hour).padStart(2, "0")}:00:00Z`),
    { nil: null },
  ),
});

propTest(
  "each check is kept once, a pending one wins, and otherwise the latest",
  property(gen.array(check, { maxLength: 10 }), (checks, cx) => {
    cx.collect(checks.length === 0 ? "empty" : "checks");

    const kept = latestChecks(checks);
    const kinds = new Set(checks.map((each) => each.name));

    expect(kept.map((each) => each.name).sort()).toEqual([...kinds].sort());

    for (const one of kept) {
      const same = checks.filter((each) => each.name === one.name);
      const pending = same.some((each) => each.state === "PENDING");

      if (pending) expect(one.state).toBe("PENDING");
      else {
        const newest = Math.max(
          ...same.map((each) => Date.parse(each.at ?? "") || 0),
        );

        expect(Date.parse(one.at ?? "") || 0).toBe(newest);
      }
    }
  }),
);

test("a check run again or superseded counts once, as its latest", () => {
  expect(
    latestChecks([
      {
        name: "Report",
        state: "FAILURE",
        url: "old",
        at: "2026-12-04T14:00:00Z",
      },
      {
        name: "Report",
        state: "SUCCESS",
        url: "new",
        at: "2026-12-04T15:00:00Z",
      },
      {
        name: "Build",
        state: "SUCCESS",
        url: "done",
        at: "2026-12-04T15:00:00Z",
      },
      { name: "Build", state: "PENDING", url: "again", at: null },
    ]),
  ).toEqual([
    {
      name: "Report",
      state: "SUCCESS",
      url: "new",
      at: "2026-12-04T15:00:00Z",
    },
    { name: "Build", state: "PENDING", url: "again", at: null },
  ]);
});

test("Copilot's summary with no open issues has nothing to fix", () => {
  const review = (login: string, body: string) => ({
    author: { login },
    state: "COMMENTED",
    body,
  });

  expect(
    emptyCopilotReview(
      review(
        "copilot-pull-request-reviewer[bot]",
        "### Needs a closer look\n\nHuman review is needed.\n\n**No open issues**",
      ),
    ),
  ).toBe(true);
  expect(
    emptyCopilotReview(
      review(
        "copilot-pull-request-reviewer[bot]",
        "### Changes recommended\n\n<summary><strong>2 open issues</strong></summary>",
      ),
    ),
  ).toBe(false);
  expect(emptyCopilotReview(review("someone", "No open issues"))).toBe(false);
});

const kind = gen.constantFrom(
  "check",
  "review",
  "thread",
  "comment",
  "conflict",
  "feedback",
);

const id = gen.stringOf(gen.constantFrom(..."abcxyz019:#_.-".split("")), {
  minLength: 1,
  maxLength: 12,
});

propTest(
  "an event key says what it's about, whatever its id holds",
  property(gen.int({ min: 1, max: 9999 }), kind, id, (number, which, rest) => {
    const parts = partsOf(keyOf("a/b", number, which, rest));

    expect(parts).toEqual({ kind: which, id: rest });
  }),
);

test("a key that isn't an event's has no parts", () => {
  expect(partsOf("shepherd")).toBeUndefined();
  expect(partsOf("a/b#1:other:x")).toBeUndefined();
});

const noticed = (
  key: string,
  trusted: boolean,
  which: Noticed["kind"] = "comment",
): Noticed => ({
  key,
  kind: which,
  title: key,
  url: null,
  author: null,
  trusted,
  at: 1,
});

const keys: ReadonlyArray<string> = ["a", "b", "c", "d", "e", "f"];

const event = gen.record({
  key: gen.constantFrom(...keys),
  trusted: gen.bool(),
});

propTest(
  "a fix is given only trusted events it hasn't taken up",
  property(
    gen.array(event, { maxLength: 8 }),
    gen.array(gen.constantFrom(...keys), { maxLength: 6 }),
    (events, taken, cx) => {
      const all = events.map((each) => noticed(each.key, each.trusted));
      const given = forFix(all, taken);

      cx.collect(given.length === 0 ? "none" : "some");

      for (const each of given) {
        expect(each.trusted).toBe(true);
        expect(taken).not.toContain(each.key);
      }

      expect(
        untaken(all, taken).every((each) => !taken.includes(each.key)),
      ).toBe(true);
      expect(forFix(all, [...taken, ...given.map((each) => each.key)])).toEqual(
        [],
      );
    },
  ),
);

const glance: Glance = {
  number: 1,
  title: "Fix it",
  url: "https://github.com/a/b/pull/1",
  state: "OPEN",
  updatedAt: "2026-12-04T10:00:00Z",
  mergeable: "MERGEABLE",
  mergeState: "CLEAN",
  head: "abc",
  branch: "fix-it",
  base: "main",
  defaultBranch: "main",
  fork: false,
  headRepo: "a/b",
  maintainersCanPush: true,
  checks: "SUCCESS",
  stack: null,
};

propTest(
  "a conflict or a stacked base moving is one event per head, and a clean one none",
  property(
    gen.constantFrom("MERGEABLE", "CONFLICTING", "UNKNOWN"),
    gen.constantFrom("CLEAN", "BEHIND", "DIRTY"),
    gen.constantFrom("main", "other"),
    gen.constantFrom("abc", "def"),
    (mergeable, mergeState, base, head, cx) => {
      const events = baseEvents(
        "a/b",
        { ...glance, mergeable, mergeState, base, head },
        1,
      );

      const expected =
        mergeable === "CONFLICTING"
          ? 1
          : mergeState === "BEHIND" && base !== "main"
            ? 1
            : 0;

      cx.collect(String(expected));

      expect(events).toHaveLength(expected);

      for (const each of events) {
        expect(each.kind).toBe("conflict");
        expect(each.key).toContain(head);
        expect(each.trusted).toBe(true);
      }
    },
  ),
);

test("the mark moves with the head, checks, updates and conflicts, and not while GitHub works conflicts out", () => {
  const last = markOf(glance);
  const conflicting = markOf({ ...glance, mergeable: "CONFLICTING" }, last);

  expect(markOf({ ...glance, checks: "FAILURE" }, last)).not.toBe(last);
  expect(
    markOf({ ...glance, updatedAt: "2026-12-04T12:00:00Z" }, last),
  ).not.toBe(last);
  expect(conflicting).not.toBe(last);
  expect(markOf({ ...glance, mergeable: "UNKNOWN" }, last)).toBe(last);
  expect(markOf({ ...glance, mergeable: "UNKNOWN" }, conflicting)).toBe(
    conflicting,
  );
});

const comment = (id: string, login: string, createdAt: string) => ({
  id,
  author: { login },
  authorAssociation: "NONE",
  body: `Comment ${id}`,
  createdAt,
  url: `https://github.com/a/b/pull/1#${id}`,
});

const full: Full = {
  ...glance,
  viewer: "me",
  author: "me",
  files: ["a.ts"],
  mergeable: "CONFLICTING",
  mergeState: "DIRTY",
  checks: "FAILURE",
  checksRun: [
    { name: "Lint", state: "FAILURE", url: "lint", at: null },
    { name: "Test", state: "SUCCESS", url: "test", at: null },
  ],
  reviews: [],
  threads: [
    {
      id: "answered",
      isResolved: false,
      isOutdated: false,
      path: "a.ts",
      line: 3,
      comments: {
        nodes: [
          comment("c1", "reviewer", "2026-12-04T10:00:00Z"),
          comment("c2", "me", "2026-12-04T10:05:00Z"),
        ],
      },
    },
    {
      id: "open",
      isResolved: false,
      isOutdated: false,
      path: "b.ts",
      line: null,
      comments: { nodes: [comment("c3", "stranger", "2026-12-04T10:00:00Z")] },
    },
  ],
  comments: [
    comment("old", "reviewer", "2026-12-01T00:00:00Z"),
    comment("new", "reviewer", "2026-12-04T12:00:00Z"),
  ],
};

const since = Date.parse("2026-12-04T00:00:00Z");

test("a read finds failed checks, threads someone else spoke last in, new comments and conflicts", async () => {
  const events = await Effect.runPromise(
    eventsOf(
      "a/b",
      full,
      since,
      (_repo, _pull, said) =>
        Effect.succeed(said.by.author?.login === "reviewer"),
      1,
    ),
  );

  expect(events.map(({ key, trusted }) => [key, trusted])).toEqual([
    ["a/b#1:check:abc:Lint", true],
    ["a/b#1:thread:open:c3", false],
    ["a/b#1:comment:new", true],
    ["a/b#1:conflict:abc", true],
  ]);
});

propTest(
  "the same read gives the same keys, each once, and trust decides only who is trusted",
  property(
    gen.array(gen.constantFrom("reviewer", "stranger", "me", "copilot"), {
      maxLength: 4,
    }),
    gen.constantFrom("reviewer", "stranger"),
    (speakers, trustedLogin, cx) => {
      const spoken: Full = {
        ...full,
        comments: speakers.map((login, index) =>
          comment(`n${index}`, login, "2026-12-04T12:00:00Z"),
        ),
      };

      const read = () =>
        Effect.runPromise(
          eventsOf(
            "a/b",
            spoken,
            since,
            (_repo, _pull, said) =>
              Effect.succeed(said.by.author?.login === trustedLogin),
            1,
          ),
        );

      return Promise.all([read(), read()]).then(([first, second]) => {
        cx.collect(speakers.length === 0 ? "silent" : "spoken");

        expect(second.map((each) => each.key)).toEqual(
          first.map((each) => each.key),
        );
        expect(new Set(first.map((each) => each.key)).size).toBe(first.length);

        for (const each of first.filter((one) => one.kind === "comment"))
          expect(each.trusted).toBe(each.author === trustedLogin);
      });
    },
  ),
);

test("nothing before Shepherd took the pull request is noticed, and one the viewer spoke last in is left", async () => {
  const events = await Effect.runPromise(
    eventsOf(
      "a/b",
      { ...full, mergeable: "MERGEABLE", mergeState: "CLEAN", checksRun: [] },
      Date.parse("2026-12-05T00:00:00Z"),
      () => Effect.succeed(true),
      1,
    ),
  );

  expect(events.map((each) => each.kind)).toEqual(["thread"]);
});

interface Repository {
  /** Each login's permission, for those it isn't `read` for. */
  readonly permissions?: Readonly<Record<string, string>>;
  /** The status GitHub answers instead of anyone's permission. */
  readonly status?: number;
  readonly codeowners?: string;
}

/** What a read of `pull` trusts, by GitHub as `repository` has it. */
const trustOf = async (pull: Full, repository: Repository) => {
  const refs: Array<string | null> = [];

  const client = HttpClient.make((request, url) => {
    const path = decodeURIComponent(url.pathname);
    const login = /\/collaborators\/([^/]+)\/permission$/.exec(path)?.[1];

    const answer = (status: number, body: string) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(body, { status })),
      );

    if (login !== undefined)
      return repository.status === undefined
        ? answer(
            200,
            JSON.stringify({
              permission: repository.permissions?.[login] ?? "read",
            }),
          )
        : answer(repository.status, '{"message":"No"}');

    if (path === "/repos/a/b/contents/CODEOWNERS") {
      const params = new URL(request.url, url).searchParams;
      refs.push(url.searchParams.get("ref") ?? params.get("ref"));

      if (repository.codeowners !== undefined)
        return answer(200, repository.codeowners);
    }

    if (path === "/orgs/a/teams/core/members")
      return answer(200, '[{"login":"Teammate"}]');

    return answer(404, '{"message":"Not Found"}');
  });

  const events = await Effect.runPromise(
    Effect.gen(function* () {
      const trust = yield* makeTrust(["added[bot]"]);

      return yield* eventsOf("a/b", pull, since, trust, 1);
    }).pipe(
      Effect.provide(
        layerHttpClient({ token: Redacted.make("token") }).pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
          Layer.provide(BunServices.layer),
        ),
      ),
    ),
  );

  return {
    refs,
    trusted: events
      .filter((event) => event.trusted)
      .map((event) => event.key.slice("a/b#1:".length)),
  };
};

const at = "2026-12-04T12:00:00Z";

const said = (
  id: string,
  login: string,
  authorAssociation: string,
  typename = "User",
) => ({
  ...comment(id, login, at),
  author: { login, __typename: typename },
  authorAssociation,
});

const review = (
  id: string,
  login: string,
  state: string,
  authorAssociation = "MEMBER",
  submittedAt = at,
  typename = "User",
) => ({
  ...said(id, login, authorAssociation, typename),
  state,
  submittedAt,
});

const thread = (
  id: string,
  ...nodes: ReadonlyArray<
    ReturnType<typeof said> & { pullRequestReview?: { id: string } }
  >
) => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: "a.ts",
  line: 1,
  comments: { nodes },
});

const quiet: Full = {
  ...full,
  author: "writer",
  mergeable: "MERGEABLE",
  mergeState: "CLEAN",
  checksRun: [],
  threads: [],
  comments: [],
};

const askedFor: Full = {
  ...quiet,
  reviews: [
    review("asks", "maintainer", "CHANGES_REQUESTED"),
    review("passing", "passer", "COMMENTED"),
  ],
  threads: [
    thread("inline", {
      ...said("t1", "maintainer", "MEMBER"),
      pullRequestReview: { id: "asks" },
    }),
    thread(
      "replied",
      {
        ...said("t2", "maintainer", "MEMBER"),
        pullRequestReview: { id: "asks" },
      },
      said("t3", "writer", "CONTRIBUTOR"),
      {
        ...said("t4", "maintainer", "MEMBER"),
        pullRequestReview: { id: "reply" },
      },
    ),
    thread("other", said("t5", "maintainer", "MEMBER")),
  ],
  comments: [
    said("chat", "maintainer", "MEMBER"),
    said("aside", "passer", "MEMBER"),
  ],
};

test("where GitHub says who can write, a member asking for changes adds nothing", async () => {
  const none = await trustOf(askedFor, { codeowners: "* @maintainer" });

  expect(none).toEqual({ refs: [], trusted: [] });

  const writes = await trustOf(askedFor, {
    permissions: { maintainer: "write" },
  });

  expect(writes.trusted).toEqual([
    "review:asks",
    "thread:inline:t1",
    "thread:replied:t4",
    "thread:other:t5",
    "comment:chat",
  ]);
});

test("where GitHub refuses to say, a member's review asking for changes counts with its threads, until it's approved or dismissed", async () => {
  const refused = { status: 403 };
  const asked = ["review:asks", "thread:inline:t1", "thread:replied:t4"];

  expect((await trustOf(askedFor, refused)).trusted).toEqual(asked);

  // A rate limit or an outage isn't an answer, so the read fails
  const failed = await trustOf(askedFor, { status: 500 }).then(
    () => false,
    () => true,
  );

  expect(failed).toBe(true);
  expect((await trustOf(askedFor, { status: 404 })).trusted).toEqual([]);

  const then = (state: string) =>
    trustOf(
      {
        ...askedFor,
        reviews: [
          ...askedFor.reviews,
          review(
            "later",
            "maintainer",
            state,
            "MEMBER",
            "2026-12-04T13:00:00Z",
          ),
        ],
      },
      refused,
    );

  expect((await then("COMMENTED")).trusted).toEqual(asked);
  expect((await then("APPROVED")).trusted).toEqual([]);

  const dismissed = await trustOf(
    {
      ...askedFor,
      reviews: [review("asks", "maintainer", "DISMISSED")],
    },
    refused,
  );

  expect(dismissed.trusted).toEqual([]);
});

test("where GitHub refuses to say, the base branch's code owners count, but no bot, author or newcomer", async () => {
  const spoken: Full = {
    ...quiet,
    reviews: [review("r", "owner", "COMMENTED", "CONTRIBUTOR")],
    threads: [thread("t", said("t1", "owner", "NONE"))],
    comments: [
      said("direct", "owner", "NONE"),
      said("team", "teammate", "MEMBER"),
      said("elsewhere", "docs", "MEMBER"),
      said("secret", "hidden", "MEMBER"),
      said("bot", "checker", "CONTRIBUTOR", "Bot"),
      said("app", "app[bot]", "MEMBER"),
      said("copilot", "copilot", "NONE", "Bot"),
      said("added", "added[bot]", "NONE", "Bot"),
      said("author", "writer", "MEMBER"),
      said("first", "newcomer", "FIRST_TIME_CONTRIBUTOR"),
    ],
  };

  const { refs, trusted } = await trustOf(spoken, {
    status: 403,
    codeowners: [
      "* @owner @a/core @a/secret @checker @app[bot] @writer @newcomer",
      "docs/ @docs",
    ].join("\n"),
  });

  expect(refs).toEqual(["main"]);
  expect(trusted).toEqual([
    "review:r",
    "thread:t:t1",
    "comment:direct",
    "comment:team",
    "comment:copilot",
    "comment:added",
  ]);
});
