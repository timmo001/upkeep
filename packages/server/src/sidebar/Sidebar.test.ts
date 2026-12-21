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
import { upkeepRepo } from "@upkeep/api/sidebar";
import * as Work from "@upkeep/api/work/Service";
import { DateTime, Effect, Layer, Option, Redacted, Stream } from "effect";
import { testLayer } from "../coordinators/testing.ts";
import { layerTest as configLayer } from "../github/config.ts";
import { recordedHttp, type Reply, type Seen } from "../github/testing.ts";
import { layer as userGitHubLayer } from "../github/UserGitHub.ts";
import { layerEnv as userTokenLayer } from "../github/UserToken.ts";
import { RunningVersion } from "../host/guard.ts";
import { layerSql } from "./Sql.ts";
import { Sidebar } from "./Sidebar.ts";

const unused = () => Effect.die("not used");

/** What the recorded GitHub and the server hold, which a test changes between calls. */
interface World {
  /** Newest first, as GitHub lists them, by repository. */
  commits: Record<string, ReadonlyArray<string>>;
  /** The commits each `build...tip` comparison lacks. */
  compare: Record<string, ReadonlyArray<string>>;
  events: ReadonlyArray<Event>;
  machines: ReadonlyArray<Machine>;
  down: boolean;
}

const server = "0.0.0.r10.gaaaaaaa";

const reply = (repo: string, sha: string, minute: number) => ({
  sha,
  html_url: `https://github.com/${repo}/commit/${sha}`,
  commit: {
    message: `Change ${sha}\n\nMore`,
    author: { name: "Aidan", date: `2026-12-18T12:${minute}:00Z` },
    committer: { date: `2026-12-18T12:${minute}:00Z` },
  },
  author: { login: "timmo001" },
});

const answer =
  (world: World, seen: Array<Seen>) =>
  (call: Seen): Reply => {
    seen.push(call);

    if (world.down) return { status: 500, body: { message: "down" } };

    const commits = /^\/repos\/(.+)\/commits$/.exec(call.path)?.[1];

    if (commits !== undefined)
      return {
        status: 200,
        body: (world.commits[commits] ?? []).map((sha, index) =>
          reply(commits, sha, 50 - index),
        ),
      };

    const compare = /^\/repos\/.+\/compare\/(.+)$/.exec(call.path)?.[1];

    if (compare !== undefined) {
      const missing = world.compare[compare];

      return missing === undefined
        ? { status: 404, body: { message: "Not Found" } }
        : { status: 200, body: { commits: missing.map((sha) => ({ sha })) } };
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
      forget: unused,
    }),
  );

  const github = Layer.succeed(
    Github.Service,
    Github.Service.of({
      ingest: unused,
      events: () => Effect.succeed(world.events),
      token: unused,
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
