/**
 * The right column's service on its real `layerSql` over S1's `:memory:`
 * store and the real Coordinators, Log, Work and Held, with GitHub answered
 * from recorded replies and the machines and the webhook events given: a
 * repository's commits are read once and kept until a push webhook lands;
 * in Upkeep's repository they are marked against the server's build and each
 * machine's, elsewhere they are only pushed; GitHub failing leaves what was
 * kept, or is a refusal when nothing was; and the catch-up counts what
 * happened since the point the user caught up to, which pressing Caught up
 * moves to now, and which a coordinator's own work doesn't leak out of.
 */
import { expect, test } from "bun:test";
import * as Github from "@upkeep/api/github/Service";
import type { Event } from "@upkeep/api/github/Schema";
import {
  CoordinatorId,
  DeliveryId,
  MachineId,
  RepoSlug,
} from "@upkeep/api/ids";
import * as Machines from "@upkeep/api/machines/Service";
import type { Machine } from "@upkeep/api/machines/Schema";
import { commitsPerRepo, upkeepRepo } from "@upkeep/api/sidebar";
import { filesOf } from "@upkeep/api/held/patch";
import * as Work from "@upkeep/api/work/Service";
import { DateTime, Effect, Layer, Option, Redacted, Stream } from "effect";
import { testLayer } from "../coordinators/testing.ts";
import { layerTest as configLayer } from "../github/config.ts";
import { recordedHttp, type Reply, type Seen } from "../github/testing.ts";
import { layer as userGitHubLayer } from "../github/UserGitHub.ts";
import { layerEnv as userTokenLayer } from "../github/UserToken.ts";
import { RunningVersion } from "../host/guard.ts";
import { type Cursor, parseCursor } from "./commits.ts";
import { layerSql } from "./Sql.ts";
import { Sidebar } from "./Sidebar.ts";

const unused = () => Effect.die("not used");

/** What the recorded GitHub and the server hold, which a test changes between calls. */
interface World {
  /** Newest first, as GitHub lists them, by repository. */
  commits: Record<string, ReadonlyArray<string>>;
  /** The commits each `build...tip` comparison lacks. */
  compare: Record<string, ReadonlyArray<string>>;
  /** What `commits/<ref>` answers, by the ref asked for. */
  pages?: Record<string, ReturnType<typeof commitPage>>;
  /** What `compare/<base>...<head>` answers in full, by that pair. */
  comparisons?: Record<string, ReturnType<typeof comparePage>>;
  events: ReadonlyArray<Event>;
  machines: ReadonlyArray<Machine>;
  down: boolean;
}

const server = "0.0.0.r10.gaaaaaaa";

/** The reply for the commit at `index` of a repository, a minute older than the one before it. */
const reply = (repo: string, sha: string, index: number) => {
  const date = new Date(Date.UTC(2026, 11, 18, 13, 0, 0) - index * 60_000);

  return {
    sha,
    html_url: `https://github.com/${repo}/commit/${sha}`,
    commit: {
      message: `Change ${sha}\n\nMore`,
      author: { name: "Aidan", date: date.toISOString() },
      committer: { date: date.toISOString() },
    },
    author: { login: "timmo001" },
  };
};

const answer =
  (world: World, seen: Array<Seen>) =>
  (call: Seen): Reply => {
    seen.push(call);

    if (world.down) return { status: 500, body: { message: "down" } };

    const commits = /^\/repos\/(.+)\/commits$/.exec(call.path)?.[1];

    if (commits !== undefined) {
      const query = new URLSearchParams(call.search);
      const page = Number(query.get("page") ?? 1);
      const until = query.get("until");
      const size = Number(query.get("per_page") ?? commitsPerRepo);

      return {
        status: 200,
        body: (world.commits[commits] ?? [])
          .map((sha, index) => reply(commits, sha, index))
          .filter(
            (each) => until === null || each.commit.committer.date <= until,
          )
          .slice((page - 1) * size, page * size),
      };
    }

    const page = /^\/repos\/.+\/commits\/(.+)$/.exec(call.path)?.[1];

    if (page !== undefined) {
      const found = world.pages?.[page];

      return found === undefined
        ? { status: 422, body: { message: "No commit found" } }
        : { status: 200, body: found };
    }

    if (call.path.includes("/contents/")) {
      const ref = new URLSearchParams(call.search).get("ref") ?? "";

      return {
        status: 200,
        body: {},
        text: `export const at = "${ref}";\n`,
      };
    }

    const compare = /^\/repos\/.+\/compare\/(.+)$/.exec(call.path)?.[1];

    if (compare !== undefined) {
      const compared = world.comparisons?.[compare];

      if (compared !== undefined) return { status: 200, body: compared };

      const missing = world.compare[compare];

      return missing === undefined
        ? { status: 404, body: { message: "Not Found" } }
        : {
            status: 200,
            body: {
              ahead_by: missing.length,
              commits: missing.map((sha) => ({ sha })),
            },
          };
    }

    return { status: 200, body: {} };
  };

const push = (repo: string): Event => ({
  delivery: DeliveryId.make(`d-${repo}`),
  event: "push",
  repo: RepoSlug.make(repo),
  defaultBranch: true,
  actor: "timmo001",
  bot: false,
  receivedAt: DateTime.makeUnsafe("2099-01-01T00:00:00Z"),
});

const machine = (
  id: string,
  version: string,
  extra: { readonly name?: string; readonly connected?: boolean } = {},
): Machine => ({
  id: MachineId.make(id),
  version,
  protocol: 20,
  capabilities: {
    os: "linux",
    arch: "x64",
    runners: [],
    tools: [],
    steps: [],
  },
  placement: {
    lanes: 1,
    takesRuns: true,
    takesSessions: true,
    herdrHome: false,
  },
  connected: extra.connected ?? true,
  ...(extra.name !== undefined && { name: extra.name }),
  lastSeen: DateTime.makeUnsafe("2026-12-18T14:00:00Z"),
  startedAt: DateTime.makeUnsafe("2026-12-18T13:00:00Z"),
});

const run = <A, E>(
  world: World,
  seen: Array<Seen>,
  body: Effect.Effect<A, E, Sidebar | Work.Service>,
) => {
  const machines = Layer.succeed(
    Machines.Service,
    Machines.Service.of({
      list: () => Effect.succeed(world.machines),
      get: unused,
      hello: unused,
      setPlacement: unused,
      setName: unused,
      place: unused,
      release: unused,
      forget: unused,
      reportLoad: unused,
      changes: () => Stream.empty,
    }),
  );

  const github = Layer.succeed(
    Github.Service,
    Github.Service.of({
      ingest: unused,
      events: () => Effect.succeed(world.events),
      token: unused,
      coAuthor: unused,
      attention: unused,
      refreshAttention: unused,
      attentionChanges: () => Stream.empty,
      shepherdList: unused,
      shepherdAdd: unused,
      shepherdUpdate: unused,
      shepherdStop: unused,
      shepherdRemove: unused,
      shepherdRecord: unused,
      shepherdEvents: unused,
    }),
  );

  const user = userGitHubLayer.pipe(
    Layer.provide(userTokenLayer),
    Layer.provide(recordedHttp(answer(world, seen))),
    Layer.provide(
      configLayer({ userToken: Option.some(Redacted.make("user-token")) }),
    ),
  );

  return Effect.runPromise(
    body.pipe(
      Effect.provideService(RunningVersion, server),
      Effect.provide(
        layerSql.pipe(
          Layer.provideMerge(Layer.mergeAll(machines, github, user)),
          Layer.provideMerge(testLayer),
        ),
      ),
      Effect.scoped,
    ),
  );
};

const world = (fields: Partial<World> = {}): World => ({
  commits: {},
  compare: {},
  events: [],
  machines: [],
  down: false,
  ...fields,
});

const commitCalls = (seen: ReadonlyArray<Seen>, repo: string) =>
  seen.filter((call) => call.path === `/repos/${repo}/commits`).length;

const upkeep = CoordinatorId.make("upkeep");

test("in Upkeep's repository commits are marked against the server's build and each machine's, newest first", async () => {
  const seen: Array<Seen> = [];

  const list = await run(
    world({
      commits: { [upkeepRepo]: ["c3", "c2", "c1"] },
      compare: {
        "aaaaaaa...c3": ["c3"],
        "bbbbbbb...c3": ["c3", "c2"],
      },
      machines: [machine("laptop", "0.0.0.r9.gbbbbbbb")],
    }),
    seen,
    Effect.flatMap(Sidebar, (sidebar) =>
      sidebar.commits({ coordinator: upkeep }),
    ),
  );

  expect(list.commits.map((commit) => [commit.sha, commit.standing])).toEqual([
    ["c3", "not-live"],
    ["c2", "live"],
    ["c1", "live"],
  ]);
  expect(list.notLive).toBe(1);
  expect(list.commits[1]).toMatchObject({
    build: server,
    behind: ["laptop"],
    url: `https://github.com/${upkeepRepo}/commit/c2`,
    subject: "Change c2",
  });
  expect(list.commits[2]?.behind).toBeUndefined();
});

test("another coordinator's commits are only pushed, with no build compared", async () => {
  const seen: Array<Seen> = [];

  const list = await run(
    world({ commits: { "timmo001/kestrel": ["k2", "k1"] } }),
    seen,
    Effect.flatMap(Sidebar, (sidebar) =>
      sidebar.commits({ coordinator: CoordinatorId.make("kestrel") }),
    ),
  );

  expect(list.commits.map((commit) => commit.standing)).toEqual([
    "pushed",
    "pushed",
  ]);
  expect(list.notLive).toBe(0);
  expect(seen.some((call) => call.path.includes("/compare/"))).toBe(false);
});

test("commits are read once and kept until a push webhook lands, and GitHub failing keeps what was read", async () => {
  const seen: Array<Seen> = [];
  const given = world({ commits: { "timmo001/kestrel": ["k1"] } });
  const kestrel = { coordinator: CoordinatorId.make("kestrel") };

  const total = await run(
    given,
    seen,
    Effect.gen(function* () {
      const sidebar = yield* Sidebar;

      yield* sidebar.commits(kestrel);
      yield* sidebar.commits(kestrel);

      expect(commitCalls(seen, "timmo001/kestrel")).toBe(1);

      given.events = [push("timmo001/kestrel")];
      given.commits = { "timmo001/kestrel": ["k2", "k1"] };

      expect((yield* sidebar.commits(kestrel)).commits).toHaveLength(2);
      expect(commitCalls(seen, "timmo001/kestrel")).toBe(2);

      given.down = true;

      return (yield* sidebar.commits(kestrel)).commits.length;
    }),
  );

  expect(total).toBe(2);
});

test("with GitHub down and nothing kept, the commits are refused as unavailable", async () => {
  const failure = await run(
    world({ down: true }),
    [],
    Effect.flatMap(Sidebar, (sidebar) =>
      sidebar.commits({ coordinator: CoordinatorId.make("kestrel") }),
    ).pipe(Effect.flip),
  );

  expect(failure._tag).toBe("GitHubUnavailable");
});

test("the catch-up counts work finished since, moves its point to now on Caught up, and is its own for each coordinator", async () => {
  const given = world({ down: true });

  const { first, after, other } = await run(
    given,
    [],
    Effect.gen(function* () {
      const sidebar = yield* Sidebar;
      const work = yield* Work.Service;

      const made = yield* work.create({
        kind: "task",
        title: "A task",
        stages: ["build"],
        coordinator: upkeep,
      });

      yield* work.update({ work: made.id, patch: { state: "done" } });

      const first = yield* sidebar.catchUp({ coordinator: upkeep });

      yield* Effect.sleep("5 millis");

      const after = yield* sidebar.markSeen({ coordinator: upkeep });
      const again = yield* sidebar.catchUp({ coordinator: upkeep });

      expect(again).toEqual(after);

      return {
        first,
        after,
        other: yield* sidebar.catchUp({
          coordinator: CoordinatorId.make("kestrel"),
        }),
      };
    }),
  );

  expect(first).toMatchObject({ seen: false, finished: 1, moved: 0 });
  expect(after).toMatchObject({
    seen: true,
    finished: 0,
    moved: 0,
    commits: 0,
    answered: 0,
  });
  expect(other).toMatchObject({ seen: false, finished: 0 });
});

test("a repository the remit only names a folder of is read through that folder, not whole", async () => {
  const seen: Array<Seen> = [];

  const list = await run(
    world({
      commits: {
        "timmo001/system-bridge": ["s1"],
        "home-assistant/core": ["h1"],
      },
    }),
    seen,
    Effect.flatMap(Sidebar, (sidebar) =>
      sidebar.commits({ coordinator: CoordinatorId.make("system-bridge") }),
    ),
  );

  expect(list.commits.map((commit) => String(commit.repo)).toSorted()).toEqual([
    "home-assistant/core",
    "timmo001/system-bridge",
  ]);

  const core = seen.find((call) =>
    call.path.startsWith("/repos/home-assistant"),
  );

  expect(new URLSearchParams(core?.search).get("path")).toBe(
    "homeassistant/components/system_bridge",
  );

  const bridge = seen.find((call) => call.path.startsWith("/repos/timmo001"));

  expect(new URLSearchParams(bridge?.search).has("path")).toBe(false);
});

test("only the machines that are connected are behind, named as they are shown", async () => {
  const offline = machine("old", "0.0.0.r8.gcccccc", { connected: false });
  const named = machine("laptop", "0.0.0.r9.gbbbbbbb", { name: "Laptop" });

  const list = await run(
    world({
      commits: { [upkeepRepo]: ["c3", "c2"] },
      compare: {
        "aaaaaaa...c3": ["c3"],
        "bbbbbbb...c3": ["c3", "c2"],
        "ccccccc...c3": ["c3", "c2"],
      },
      machines: [named, offline],
    }),
    [],
    Effect.flatMap(Sidebar, (sidebar) =>
      sidebar.commits({ coordinator: upkeep }),
    ),
  );

  expect(list.commits[1]?.behind).toEqual(["Laptop"]);
});

const shaOf = (index: number) => `${index.toString(16).padStart(8, "0")}`;

test("older commits are read a page at a time as they are asked for, and the pages join up", async () => {
  const seen: Array<Seen> = [];
  const all = Array.from({ length: 130 }, (_, index) => shaOf(index));

  const kestrel = CoordinatorId.make("kestrel");

  const pages = await run(
    world({ commits: { "timmo001/kestrel": all } }),
    seen,
    Effect.gen(function* () {
      const sidebar = yield* Sidebar;
      const found: Array<ReadonlyArray<string>> = [];
      let before: Cursor | undefined;

      for (let page = 0; page < 5; page++) {
        const list = yield* sidebar.commits({
          coordinator: kestrel,
          limit: 50,
          ...(before !== undefined && { before }),
        });

        found.push(list.commits.map((commit) => commit.sha));

        if (list.next === undefined) break;

        before = parseCursor(list.next);
      }

      return found;
    }),
  );

  expect(pages.map((page) => page.length)).toEqual([50, 50, 30]);
  expect(pages.flat()).toEqual(all);
  expect(seen.filter((call) => call.search.includes("page=2"))).toHaveLength(1);
});

test("commits of every coordinator come with the repositories to filter by, and narrow to one", async () => {
  const given = world({
    commits: {
      "timmo001/kestrel": ["a1000001", "a1000002"],
      "timmo001/groundwork": ["b2000001"],
    },
  });

  const { everyone, one } = await run(
    given,
    [],
    Effect.gen(function* () {
      const sidebar = yield* Sidebar;

      return {
        everyone: yield* sidebar.commits({}),
        one: yield* sidebar.commits({
          repo: RepoSlug.make("timmo001/groundwork"),
        }),
      };
    }),
  );

  expect(everyone.commits).toHaveLength(3);
  expect(everyone.repos.map(String)).toContain("timmo001/kestrel");
  expect(everyone.repos.map(String)).toContain("timmo001/groundwork");
  expect(one.commits.map((commit) => commit.sha)).toEqual(["b2000001"]);
  expect(one.repos).toEqual(everyone.repos);
  expect(everyone.next).toBeUndefined();
});

const sha = (digit: string) => digit.repeat(40);

/** What `GET commits/<sha>` answers for a commit of `files`, whose parents are `parents`. */
const commitPage = (
  id: string,
  parents: ReadonlyArray<string>,
  files: ReadonlyArray<{
    readonly filename: string;
    readonly status?: string;
    readonly previous_filename?: string;
    /** `undefined` for a file GitHub gives no diff of. */
    readonly patch?: string | undefined;
    readonly changes?: number;
  }>,
) => ({
  sha: id,
  html_url: `https://github.com/timmo001/kestrel/commit/${id}`,
  commit: {
    message: "Do a thing\n\nBecause of another",
    author: { name: "Aidan", date: "2026-12-18T12:00:00Z" },
    committer: { date: "2026-12-18T12:00:00Z" },
  },
  author: { login: "timmo001", avatar_url: "https://example.invalid/a" },
  parents: parents.map((parent) => ({ sha: parent })),
  stats: { additions: 3, deletions: 1 },
  files: files.map((file) => ({
    status: "modified",
    additions: 1,
    deletions: 0,
    changes: 1,
    patch: "@@ -1 +1 @@\n-a\n+b",
    ...file,
  })),
});

const detailOf = (repo: string, ref: string) =>
  Effect.flatMap(Sidebar, (sidebar) =>
    sidebar.commit({ repo: RepoSlug.make(repo), sha: ref }),
  );

test("a commit's page is read from GitHub once and kept, with its diff, parents and semantic diffs", async () => {
  const seen: Array<Seen> = [];
  const id = sha("c");

  const [first, again, short] = await run(
    world({
      pages: {
        [id]: commitPage(id, [sha("p")], [{ filename: "src/a.ts" }]),
        ccccccc: commitPage(id, [sha("p")], [{ filename: "src/a.ts" }]),
      },
    }),
    seen,
    Effect.all([
      detailOf("timmo001/kestrel", "ccccccc"),
      detailOf("timmo001/kestrel", id),
      detailOf("timmo001/kestrel", "ccccccc"),
    ]),
  );

  expect(first).toMatchObject({
    sha: id,
    message: "Do a thing\n\nBecause of another",
    author: "timmo001",
    parents: [sha("p")],
    standing: "pushed",
    files: 1,
    more: false,
  });
  expect(first.patch).toContain("diff --git a/src/a.ts b/src/a.ts\n");
  expect(first.patch).toContain("+++ b/src/a.ts\n@@ -1 +1 @@");
  expect(first.semantic.map((each) => each.path)).toEqual(["src/a.ts"]);
  expect(first.semantic[0]?.oldText).toContain(sha("p"));
  expect(again).toEqual(first);
  expect(short).toEqual(first);
  expect(seen.filter((call) => call.path.includes("/commits/"))).toHaveLength(
    1,
  );
});

test("a commit GitHub doesn't have is not found, and asked for again next time", async () => {
  const seen: Array<Seen> = [];

  const failures = await run(
    world(),
    seen,
    Effect.all([
      detailOf("timmo001/kestrel", sha("d")).pipe(Effect.flip),
      detailOf("timmo001/kestrel", sha("d")).pipe(Effect.flip),
    ]),
  );

  expect(failures.map((failure) => failure._tag)).toEqual([
    "CommitNotFound",
    "CommitNotFound",
  ]);
  expect(seen).toHaveLength(2);
});

test("in Upkeep's repository a commit says whether the build has it and which machines are behind, asked about once", async () => {
  const seen: Array<Seen> = [];
  const id = sha("e");

  const { live, waiting } = await run(
    world({
      pages: {
        [id]: commitPage(id, [], []),
        [sha("f")]: commitPage(sha("f"), [id], []),
      },
      compare: {
        [`aaaaaaa...${id}`]: [],
        [`bbbbbbb...${id}`]: [id],
        [`aaaaaaa...${sha("f")}`]: [sha("f")],
        [`bbbbbbb...${sha("f")}`]: [sha("f")],
      },
      machines: [machine("laptop", "0.0.0.r9.gbbbbbbb")],
    }),
    seen,
    Effect.gen(function* () {
      const live = yield* detailOf(upkeepRepo, id);
      const waiting = yield* detailOf(upkeepRepo, sha("f"));

      yield* detailOf(upkeepRepo, id);

      return { live, waiting };
    }),
  );

  expect(live).toMatchObject({
    standing: "live",
    build: server,
    behind: ["laptop"],
  });
  expect(waiting.standing).toBe("not-live");
  expect(seen.filter((call) => call.path.includes("/compare/"))).toHaveLength(
    4,
  );
});

test("files with no diff from GitHub, or past the cap, say why in their place", async () => {
  const id = sha("1");
  const huge = `@@ -1 +1 @@\n+${"x".repeat(3 * 1024 * 1024)}`;

  const found = await run(
    world({
      pages: {
        [id]: commitPage(
          id,
          [sha("0")],
          [
            { filename: "logo.png", changes: 0, patch: undefined },
            { filename: "big.lock", changes: 9000, patch: undefined },
            { filename: "huge.txt", patch: huge },
            { filename: "notes.md", patch: "@@ -1 +1 @@\n-a\n+b" },
            {
              filename: "b.txt",
              previous_filename: "a.txt",
              status: "renamed",
              changes: 0,
              patch: undefined,
            },
            {
              filename: "d.lock",
              previous_filename: "c.lock",
              status: "renamed",
              changes: 9000,
              patch: undefined,
            },
            {
              filename: "f.txt",
              previous_filename: "e.txt",
              status: "renamed",
              patch: huge,
            },
          ],
        ),
      },
    }),
    [],
    detailOf("timmo001/kestrel", id),
  );

  const parts = filesOf(found.patch);

  expect(parts.map((part) => [part.path, part.note])).toEqual([
    ["logo.png", "it's binary or empty, with no lines to show"],
    ["big.lock", "1 line added and 0 removed, too big for GitHub to show"],
    ["huge.txt", "1 line added and 0 removed, over the 2 MiB shown here"],
    ["notes.md", undefined],
    ["a.txt \u2192 b.txt", undefined],
    [
      "c.lock \u2192 d.lock",
      "1 line added and 0 removed, too big for GitHub to show",
    ],
    [
      "e.txt \u2192 f.txt",
      "1 line added and 0 removed, over the 2 MiB shown here",
    ],
  ]);
  expect(found.patch.length).toBeLessThan(2000);
});

const comparePage = (id: string, commits: ReadonlyArray<string>) => ({
  html_url: `https://github.com/timmo001/kestrel/compare/${id}`,
  total_commits: commits.length,
  merge_base_commit: { sha: sha("9") },
  commits: commits.map((each, index) => reply("timmo001/kestrel", each, index)),
  files: commitPage(id, [], [{ filename: "src/a.ts" }]).files,
});

const compareOf = (base: string, head: string) =>
  Effect.flatMap(Sidebar, (sidebar) =>
    sidebar.compare({
      repo: RepoSlug.make("timmo001/kestrel"),
      base,
      head,
    }),
  );

test("a comparison is read once between two shas, newest commit first, its semantic diffs from where the two parted", async () => {
  const seen: Array<Seen> = [];
  const pair = `${sha("a")}...${sha("b")}`;

  const [first, again] = await run(
    world({ comparisons: { [pair]: comparePage(pair, ["k1", "k2"]) } }),
    seen,
    Effect.all([compareOf(sha("a"), sha("b")), compareOf(sha("a"), sha("b"))]),
  );

  expect(first).toMatchObject({ total: 2, files: 1, more: false });
  expect(first.commits.map((commit) => commit.sha)).toEqual(["k2", "k1"]);
  expect(first.patch).toContain("diff --git a/src/a.ts b/src/a.ts\n");
  expect(first.semantic[0]?.oldText).toContain(sha("9"));
  expect(again).toEqual(first);
  expect(seen.filter((call) => call.path.includes("/compare/"))).toHaveLength(
    1,
  );
});

test("a comparison GitHub can't make is not found", async () => {
  const failure = await run(
    world(),
    [],
    compareOf("main", "gone").pipe(Effect.flip),
  );

  expect(failure._tag).toBe("CompareNotFound");
});

test("commits since a point are only those made after it, compared from what each repository was then by the commits read, also after a force-push", async () => {
  const seen: Array<Seen> = [];
  // `reply` dates the commit at each index a minute before the one above it
  const since = Date.UTC(2026, 11, 18, 12, 58, 0);

  const given = world({
    commits: { "timmo001/kestrel": ["k4", "k3", "k2", "k1"] },
  });

  const query = { coordinator: CoordinatorId.make("kestrel"), since };

  const [list, rewritten] = await run(
    given,
    seen,
    Effect.gen(function* () {
      const sidebar = yield* Sidebar;
      const first = yield* sidebar.commits(query);

      expect(commitCalls(seen, "timmo001/kestrel")).toBe(1);

      given.events = [push("timmo001/kestrel")];
      given.commits = { "timmo001/kestrel": ["j4", "j3", "j2", "k1"] };

      return [first, yield* sidebar.commits(query)] as const;
    }),
  );

  expect(list.commits.map((commit) => commit.sha)).toEqual(["k4", "k3"]);
  expect(
    list.ranges?.map((range) => [range.base, range.head, range.commits]),
  ).toEqual([["k2", "k4", 2]]);
  expect(list.next).toBeUndefined();
  expect(rewritten.ranges?.map((range) => [range.base, range.head])).toEqual([
    ["j2", "j4"],
  ]);
  expect(commitCalls(seen, "timmo001/kestrel")).toBe(2);
});
