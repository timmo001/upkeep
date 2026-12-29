/**
 * The GitHub service on its real `layerSql` over S1's `:memory:` store, with
 * the real Log, Coordinators, Held, Checks, Automations (definitions written
 * to a temporary wiki) and Runs, its gate included: a delivery ingested twice
 * queues once; a queued run's firing carries the event's branch, pull
 * request and package; a finished workflow run reports a CI check with its
 * run URL and opens or clears the `ci` row; an Attention refresh against a
 * recorded search reply places a Core item with `integration: system_bridge`
 * under System Bridge, holds an asks-you item once across two refreshes, and
 * withdraws it when it stops asking; a dismissed or answered asks-you item
 * stays settled until its GitHub activity is newer, and an archived
 * repository's pull request is never held; App tokens are cached per installation
 * and use; and Shepherd's add, record, update and stop round-trip.
 */
import { generateKeyPairSync } from "node:crypto";
import { expect, test } from "bun:test";
import { type Definition, Trigger } from "@upkeep/api/automations/Schema";
import { Service as Checks } from "@upkeep/api/checks/Service";
import { Event, type AttentionChange } from "@upkeep/api/github/Schema";
import { Service as GitHub } from "@upkeep/api/github/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import type { Queue } from "@upkeep/api/runs/Schema";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { StepCall } from "@upkeep/api/steps";
import {
  DateTime,
  Effect,
  Fiber,
  Layer,
  Option,
  Predicate,
  Redacted,
  Schema,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { layerSql as checksLayer } from "../checks/Sql.ts";
import { Fixture, layer as runsLayer } from "../runs/testing.ts";
import { layerTest as configLayer } from "./config.ts";
import { layerSql } from "./Sql.ts";
import { layer as searchLayer } from "./Search.ts";
import { layer as tokensLayer } from "./Tokens.ts";
import { layer as userGitHubLayer } from "./UserGitHub.ts";
import { UserToken } from "./UserToken.ts";
import { definition, recordedHttp, type Reply, type Seen } from "./testing.ts";

const start = Date.parse("2026-12-18T09:00:00.000Z");

const sha = "0123456789abcdef0123456789abcdef01234567";
const upkeep = RepoSlug.make("timmo001/upkeep");

const decodeEvent = Schema.decodeUnknownSync(Event);

const event = (fields: Readonly<Record<string, string | number | boolean>>) =>
  decodeEvent({
    delivery: "d1",
    event: "push",
    repo: upkeep,
    actor: "someone",
    bot: false,
    receivedAt: "2026-12-18T09:00:00.000Z",
    ...fields,
  });

const ci = definition("ci", [
  Trigger.cases.GitHub.make({
    event: "workflow_run",
    actions: ["completed"],
    conclusions: ["failure"],
    defaultBranch: true,
  }),
  Trigger.cases.GitHub.make({
    event: "workflow_run",
    actions: ["completed"],
    conclusions: ["success"],
    defaultBranch: true,
    onlyIf: "open-failure",
  }),
]);

const watch = definition("watch", [
  Trigger.cases.GitHub.make({ event: "push" }),
  Trigger.cases.GitHub.make({ event: "pull_request" }),
]);

const shepherd = definition(
  "shepherd",
  [Trigger.cases.ByHand.make({})],
  [StepCall.cases.shepherd.make({ mode: "watch" })],
);

interface Options {
  readonly definitions?: ReadonlyArray<Definition>;
  /** Filled after the body with what Runs queued, oldest first. */
  readonly queued?: Array<Queue>;
  readonly reply?: (seen: Seen) => Reply;
  readonly seen?: Array<Seen>;
  /** Answers the user's own GitHub; without it the server has none. */
  readonly user?: (seen: Seen) => Reply;
  readonly config?: Parameters<typeof configLayer>[0];
}

const run = <A, E>(
  options: Options,
  body: Effect.Effect<
    A,
    E,
    GitHub | Held | Checks | Coordinators | Runs | SqlClient.SqlClient
  >,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fixture = yield* Fixture;

      yield* Effect.forEach(options.definitions ?? [], (each) =>
        fixture.put(each),
      );

      const result = yield* body;
      const open = yield* Effect.flatMap(Runs, (runs) => runs.list({}));

      options.queued?.push(
        ...open.map((each) => ({
          automation: each.automation,
          fired: each.fired,
        })),
      );

      return result;
    }).pipe(
      Effect.provide(
        layerSql.pipe(
          Layer.provide(
            options.user === undefined
              ? Layer.empty
              : // Fresh, or the search's own, which has no token, is shared with it
                Layer.fresh(userGitHubLayer).pipe(
                  Layer.provide(
                    Layer.succeed(
                      UserToken,
                      UserToken.of({
                        get: Effect.succeedSome(Redacted.make("user")),
                        reread: Effect.succeedSome(Redacted.make("user")),
                      }),
                    ),
                  ),
                  Layer.provide(recordedHttp(options.user, options.seen)),
                ),
          ),
          Layer.provideMerge(checksLayer),
          Layer.provideMerge(
            Layer.mergeAll(tokensLayer, searchLayer).pipe(
              Layer.provide(
                recordedHttp(
                  options.reply ?? (() => ({ status: 404, body: {} })),
                  options.seen,
                ),
              ),
            ),
          ),
          Layer.provideMerge(configLayer(options.config)),
          Layer.provideMerge(runsLayer({ now: start })),
        ),
      ),
    ),
  );

test("a delivery ingested twice is kept and queued once", async () => {
  const queued: Array<Queue> = [];

  const result = await run(
    { definitions: [watch], queued },
    Effect.gen(function* () {
      const github = yield* GitHub;
      const push = event({ ref: "refs/heads/main", sha });

      const first = yield* github.ingest({ events: [push] });
      const second = yield* github.ingest({ events: [push] });
      const kept = yield* github.events({ limit: 10 });

      return { first, second, kept };
    }),
  );

  expect(result.first).toEqual({ accepted: 1, duplicates: 0 });
  expect(result.second).toEqual({ accepted: 0, duplicates: 1 });
  expect(result.kept).toHaveLength(1);
  expect(queued).toHaveLength(1);
});

test("a queued run's firing carries the event's branch, pull request and package", async () => {
  const queued: Array<Queue> = [];

  await run(
    { definitions: [watch], queued },
    Effect.gen(function* () {
      const github = yield* GitHub;

      yield* github.ingest({
        events: [
          event({
            delivery: "push-1",
            ref: "refs/heads/feature",
            sha,
            package: "@upkeep/api",
            version: "1.2.3",
            actor: "timmo001",
          }),
          event({
            delivery: "pr-1",
            event: "pull_request",
            action: "opened",
            number: 42,
          }),
        ],
      });
    }),
  );

  const fired = (name: string) =>
    queued
      .map((each) => each.fired)
      .find(
        (each) => Predicate.isTagged(each, "GitHub") && each.event === name,
      );

  const push = fired("push");
  const pull = fired("pull_request");

  expect(queued.map((each) => String(each.automation))).toEqual([
    "watch",
    "watch",
  ]);

  expect(push).toMatchObject({
    delivery: "push-1",
    event: "push",
    repo: upkeep,
    sha,
    branch: "feature",
    package: "@upkeep/api",
    version: "1.2.3",
    actor: "timmo001",
  });

  expect(push?._tag).toBe("GitHub");
  expect(pull).toMatchObject({ pr: 42 });
});

test("a finished workflow run reports a CI check with its run URL, and opens and clears the ci row", async () => {
  const queued: Array<Queue> = [];
  const runUrl = "https://github.com/timmo001/upkeep/actions/runs/1";

  const result = await run(
    { definitions: [ci], queued },
    Effect.gen(function* () {
      const github = yield* GitHub;
      const checks = yield* Checks;
      const coordinator = CoordinatorId.make("upkeep");

      const seen = yield* github
        .attentionChanges({ coordinator })
        .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);

      yield* Effect.yieldNow;

      const red = (delivery: string, conclusion: string) =>
        event({
          delivery,
          event: "workflow_run",
          action: "completed",
          sha,
          conclusion,
          workflow: "CI",
          url: runUrl,
          defaultBranch: true,
          actor: "github-actions[bot]",
          bot: true,
        });

      yield* github.ingest({ events: [red("r1", "failure")] });
      const opened = yield* github.attention({ coordinator });

      // A green build while the failure is open queues the green trigger, and clears it.
      yield* github.ingest({ events: [red("g1", "success")] });
      const cleared = yield* github.attention({ coordinator });

      // The next green build queues nothing.
      yield* github.ingest({ events: [red("g2", "success")] });

      return {
        opened,
        cleared,
        changes: Array.from(yield* Fiber.join(seen)),
        checks: yield* checks.list({ limit: 10 }),
      };
    }),
  );

  expect(result.opened).toHaveLength(1);
  expect(result.opened[0]).toMatchObject({
    kind: "ci",
    repo: upkeep,
    title: "CI failing",
    state: "failure",
    url: runUrl,
    asksYou: false,
  });

  expect(result.cleared).toEqual([]);

  expect(result.changes.map((change: AttentionChange) => change._tag)).toEqual([
    "Upsert",
    "Remove",
  ]);

  // The red run, then the green that cleared it: not the second green.
  expect(queued.map((each) => each.fired._tag)).toEqual(["GitHub", "GitHub"]);

  expect(result.checks).toHaveLength(3);

  expect(
    result.checks
      .map((check) => [check.name, check.state, check.kind].join(" "))
      .sort((a, b) => a.localeCompare(b)),
  ).toEqual(["ci:CI failed suite", "ci:CI passed suite", "ci:CI passed suite"]);

  expect(
    result.checks.every(
      (check) =>
        Predicate.isTagged(check.ran, "Ci") && check.ran.url === runUrl,
    ),
  ).toBe(true);
});

test("a workflow run off the default branch opens no ci row", async () => {
  const rows = await run(
    { definitions: [ci] },
    Effect.gen(function* () {
      const github = yield* GitHub;

      yield* github.ingest({
        events: [
          event({
            event: "workflow_run",
            action: "completed",
            sha,
            conclusion: "failure",
            workflow: "CI",
            defaultBranch: false,
          }),
        ],
      });

      return yield* github.attention({
        coordinator: CoordinatorId.make("upkeep"),
      });
    }),
  );

  expect(rows).toEqual([]);
});

const searchItem = (fields: {
  readonly repo: string;
  readonly number: number;
  readonly labels?: ReadonlyArray<string>;
  readonly assigned?: boolean;
}) => ({
  number: fields.number,
  title: `Item ${fields.number}`,
  state: "open",
  html_url: `https://github.com/${fields.repo}/pull/${fields.number}`,
  updated_at: "2026-12-18T08:00:00Z",
  pull_request: {},
  user: { login: "someone" },
  assignees: fields.assigned === false ? [] : [{ login: "timmo001" }],
  labels: (fields.labels ?? []).map((name) => ({ name })),
  repository_url: `https://api.github.com/repos/${fields.repo}`,
  comments: 0,
});

test("an Attention refresh places a Core item under System Bridge, holds an asks-you item once and withdraws it when it stops asking", async () => {
  const seen: Array<Seen> = [];
  let assigned = true;

  const reply = (call: Seen): Reply =>
    call.path === "/user"
      ? { status: 200, body: { login: "timmo001" } }
      : call.query.includes("review-requested")
        ? { status: 200, body: { items: [] } }
        : {
            status: 200,
            body: {
              items: [
                searchItem({
                  repo: "home-assistant/core",
                  number: 1,
                  labels: ["integration: system_bridge"],
                  assigned,
                }),
                searchItem({
                  repo: "home-assistant/core",
                  number: 2,
                  labels: ["integration: hue"],
                }),
              ],
            },
          };

  const result = await run(
    {
      seen,
      reply,
      config: { userToken: Option.some(Redacted.make("ghp_test")) },
    },
    Effect.gen(function* () {
      const github = yield* GitHub;
      const held = yield* Held;
      const systemBridge = CoordinatorId.make("system-bridge");
      const homeAssistant = CoordinatorId.make("home-assistant");

      const changes = yield* github
        .attentionChanges({ coordinator: systemBridge })
        .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);

      yield* Effect.yieldNow;

      const first = yield* github.refreshAttention({
        coordinator: systemBridge,
      });

      const second = yield* github.refreshAttention({
        coordinator: systemBridge,
      });

      const openAfterTwo = yield* held.list({
        kinds: ["asks-you"],
        coordinator: systemBridge,
      });

      const core = yield* github.refreshAttention({
        coordinator: homeAssistant,
      });

      assigned = false;

      const third = yield* github.refreshAttention({
        coordinator: systemBridge,
      });

      const openAfterThird = yield* held.list({
        kinds: ["asks-you"],
        coordinator: systemBridge,
      });

      const everything = yield* held.list({
        kinds: ["asks-you"],
        states: ["open", "withdrawn"],
      });

      return {
        first,
        second,
        openAfterTwo,
        core,
        third,
        openAfterThird,
        everything,
        changes: Array.from(yield* Fiber.join(changes)),
      };
    }),
  );

  expect(result.first).toHaveLength(1);

  expect(result.first[0]).toMatchObject({
    repo: "home-assistant/core",
    number: 1,
    kind: "pull-request",
    asksYou: true,
    coordinator: "system-bridge",
  });

  expect(result.second).toHaveLength(1);

  expect(result.openAfterTwo).toHaveLength(1);

  expect(result.openAfterTwo[0]).toMatchObject({
    kind: "asks-you",
    coordinator: "system-bridge",
    about: { repo: "home-assistant/core", number: 1 },
  });

  // The Hue item routes to Home Assistant, not System Bridge.
  expect(result.core.map((item) => item.number)).toEqual([2]);

  expect(result.third).toHaveLength(1);
  expect(result.third[0]?.asksYou).toBe(false);
  expect(result.openAfterThird).toEqual([]);
  expect(result.everything.map((item) => item.state)).toContain("withdrawn");

  // The first refresh added the row; the third changed it (it stopped asking).
  expect(result.changes.map((change: AttentionChange) => change._tag)).toEqual([
    "Upsert",
    "Upsert",
  ]);

  expect(seen.some((call) => call.query.includes("involves:timmo001"))).toBe(
    true,
  );

  expect(seen.every((call) => call.authorization === "Bearer ghp_test")).toBe(
    true,
  );
});

test("a dismissed or answered asks-you item isn't held again until GitHub shows activity on it after that", async () => {
  const updated = new Map<number, string>();

  const reply = (call: Seen): Reply =>
    call.path === "/user"
      ? { status: 200, body: { login: "timmo001" } }
      : call.query.includes("review-requested")
        ? { status: 200, body: { items: [] } }
        : {
            status: 200,
            body: {
              items: [1, 2].map((number) => ({
                ...searchItem({
                  repo: "home-assistant/core",
                  number,
                  labels: ["integration: hue"],
                }),
                ...(updated.has(number) && { updated_at: updated.get(number) }),
              })),
            },
          };

  const result = await run(
    { reply, config: { userToken: Option.some(Redacted.make("ghp_test")) } },
    Effect.gen(function* () {
      const github = yield* GitHub;
      const held = yield* Held;
      const coordinator = CoordinatorId.make("home-assistant");

      const open = () =>
        held
          .list({ kinds: ["asks-you"], coordinator })
          .pipe(
            Effect.map((items) =>
              items
                .map((item) => item.about.number ?? 0)
                .toSorted((a, b) => a - b),
            ),
          );

      yield* github.refreshAttention({ coordinator });

      const first = yield* held.list({ kinds: ["asks-you"], coordinator });
      const dismissed = first.find((item) => item.about.number === 1);
      const answered = first.find((item) => item.about.number === 2);

      if (dismissed === undefined || answered === undefined)
        return yield* Effect.die("Both items should be held");

      yield* held.withdraw({ held: dismissed.id, by: "him" });
      yield* held.answer({
        held: answered.id,
        text: "Leave it to close itself",
        from: "session",
      });

      yield* github.refreshAttention({ coordinator });
      const quiet = yield* open();

      // A comment on #1 after it was dismissed; #2 has nothing new
      updated.set(1, "2026-12-18T10:00:00Z");

      yield* github.refreshAttention({ coordinator });
      const afterActivity = yield* open();

      yield* github.refreshAttention({ coordinator });
      const again = yield* open();

      return { quiet, afterActivity, again };
    }),
  );

  expect(result.quiet).toEqual([]);
  expect(result.afterActivity).toEqual([1]);
  expect(result.again).toEqual([1]);
});

test("activity in the same second as a settle, or a little before it by GitHub's clock, brings an item back, and a repository's case never does", async () => {
  const updated = new Map<number, string>();
  let owner = "home-assistant";

  const reply = (call: Seen): Reply =>
    call.path === "/user"
      ? { status: 200, body: { login: "timmo001" } }
      : call.query.includes("review-requested")
        ? { status: 200, body: { items: [] } }
        : {
            status: 200,
            body: {
              items: [1, 2, 3, 4].map((number) => ({
                ...searchItem({
                  repo: `${owner}/core`,
                  number,
                  labels: ["integration: hue"],
                }),
                ...(updated.has(number) && { updated_at: updated.get(number) }),
              })),
            },
          };

  const result = await run(
    { reply, config: { userToken: Option.some(Redacted.make("ghp_test")) } },
    Effect.gen(function* () {
      const github = yield* GitHub;
      const held = yield* Held;
      const coordinator = CoordinatorId.make("home-assistant");

      const open = () =>
        held.list({ kinds: ["asks-you"], coordinator }).pipe(
          Effect.map((items) =>
            items.map((item) => ({
              repo: item.about.repo,
              number: item.about.number,
            })),
          ),
        );

      yield* github.refreshAttention({ coordinator });

      const first = yield* held.list({ kinds: ["asks-you"], coordinator });

      // The user dismisses 1 to 3 at 09:00:00.000; 4 stays open
      for (const item of first)
        if (item.about.number !== 4)
          yield* held.withdraw({ held: item.id, by: "him" });

      // 1 has activity in the same second, 2 thirty seconds before it by
      // GitHub's clock, and 3 has nothing new but GitHub now spells the owner
      // another way, as it does 4's
      updated.set(1, "2026-12-18T09:00:00Z");
      updated.set(2, "2026-12-18T08:59:30Z");
      owner = "Home-Assistant";

      yield* github.refreshAttention({ coordinator });

      const after = yield* open();

      return {
        after: after.map((item) => item.number ?? 0).toSorted((a, b) => a - b),
        fourHeldOnce: after.filter((item) => item.number === 4).length,
      };
    }),
  );

  expect(result.after).toEqual([1, 2, 4]);
  expect(result.fourHeldOnce).toBe(1);
});

test("a pull request in an archived repository is never held", async () => {
  // GitHub's search leaves out archived repositories only when asked to
  const reply = (call: Seen): Reply =>
    call.path === "/user"
      ? { status: 200, body: { login: "timmo001" } }
      : {
          status: 200,
          body: {
            items: call.query.includes("archived:false")
              ? []
              : [
                  searchItem({
                    repo: "acme/overlay",
                    number: 24,
                    assigned: false,
                  }),
                ],
          },
        };

  const result = await run(
    { reply, config: { userToken: Option.some(Redacted.make("ghp_test")) } },
    Effect.gen(function* () {
      const github = yield* GitHub;
      const held = yield* Held;
      const coordinator = CoordinatorId.make("home-assistant");

      const rows = yield* github.refreshAttention({ coordinator });

      return {
        rows,
        asks: yield* held.list({ kinds: ["asks-you"], coordinator }),
      };
    }),
  );

  expect(result.rows).toEqual([]);
  expect(result.asks).toEqual([]);
});

test("a failing search leaves the cache as it was", async () => {
  let failing = false;

  const result = await run(
    {
      config: { userToken: Option.some(Redacted.make("ghp_test")) },
      reply: (call) =>
        failing
          ? {
              status: 403,
              body: { message: "rate limited" },
              headers: { "retry-after": "60" },
            }
          : call.path === "/user"
            ? { status: 200, body: { login: "timmo001" } }
            : {
                status: 200,
                body: {
                  items: call.query.includes("review-requested")
                    ? []
                    : [
                        searchItem({
                          repo: "timmo001/system-bridge",
                          number: 5,
                        }),
                      ],
                },
              },
    },
    Effect.gen(function* () {
      const github = yield* GitHub;
      const coordinator = CoordinatorId.make("system-bridge");

      yield* github.refreshAttention({ coordinator });
      failing = true;

      const error = yield* github
        .refreshAttention({ coordinator })
        .pipe(Effect.flip);

      return { error, rows: yield* github.attention({ coordinator }) };
    }),
  );

  expect(result.error._tag).toBe("GitHubUnavailable");
  expect(result.error.retryAfter).toBeDefined();
  expect(result.rows).toHaveLength(1);
});

test("Shepherd's add, record, update and stop round-trip, and a stopped pull request keeps its events", async () => {
  const queued: Array<Queue> = [];

  const result = await run(
    { definitions: [watch, shepherd], queued },
    Effect.gen(function* () {
      const github = yield* GitHub;

      const added = yield* github.shepherdAdd({ repo: upkeep, number: 7 });

      const note = {
        key: "review-1",
        repo: upkeep,
        number: 7,
        kind: "noticed",
        text: "A review came in",
        author: "someone",
        trusted: true,
      } as const;

      const first = yield* github.shepherdRecord(note);
      const again = yield* github.shepherdRecord(note);

      yield* github.shepherdRecord({
        ...note,
        key: "fix-1",
        kind: "fixed",
        text: "Fixed the lint",
      });

      const updated = yield* github.shepherdUpdate({
        repo: upkeep,
        number: 7,
        setting: "strict",
        hours: "any",
        seen: { reviews: 1 },
      });

      const stopped = yield* github.shepherdStop({ repo: upkeep, number: 7 });

      const events = yield* github.shepherdEvents({
        repo: upkeep,
        number: 7,
        limit: 10,
      });

      const listed = yield* github.shepherdList({ states: ["stopped"] });

      const handedBack = yield* github.shepherdAdd({
        repo: upkeep,
        number: 7,
        setting: "light",
      });

      const missing = yield* github
        .shepherdUpdate({ repo: upkeep, number: 8 })
        .pipe(Effect.flip);

      const unknownRecord = yield* github
        .shepherdRecord({ ...note, number: 9 })
        .pipe(Effect.flip);

      return {
        added,
        first,
        again,
        updated,
        stopped,
        events,
        listed,
        handedBack,
        missing,
        unknownRecord,
      };
    }),
  );

  expect(result.added).toMatchObject({
    repo: upkeep,
    number: 7,
    state: "watching",
  });
  expect(result.again).toEqual(result.first);
  expect(result.updated).toMatchObject({
    setting: "strict",
    hours: "any",
    seen: { reviews: 1 },
    state: "watching",
  });
  expect(result.stopped.state).toBe("stopped");
  expect(result.stopped.stopped).toBe("Taken away from Shepherd");
  expect(result.events.map((each) => each.key)).toEqual(["fix-1", "review-1"]);
  expect(result.listed).toHaveLength(1);

  expect(result.handedBack).toMatchObject({
    state: "watching",
    setting: "light",
    hours: "any",
    seen: { reviews: 1 },
  });

  expect(result.handedBack.stopped).toBeUndefined();
  expect(result.missing._tag).toBe("NotShepherded");
  expect(result.unknownRecord._tag).toBe("NotShepherded");

  // Handing it over queues every automation with a shepherd step by hand, each time.
  expect(queued.map((each) => String(each.automation))).toEqual([
    "shepherd",
    "shepherd",
  ]);

  expect(queued[0]?.fired._tag).toBe("ByHand");

  expect(queued[0]?.fired).toMatchObject({
    by: "cli",
    bindings: { repo: upkeep, pr: 7 },
  });
});

test("answering one of Shepherd's held fixes queues Shepherd for that pull request at once, and another review's answer queues nothing", async () => {
  const queued: Array<Queue> = [];

  await run(
    {
      definitions: [
        shepherd,
        definition("review-settle", [Trigger.cases.ByHand.make({})]),
      ],
      queued,
    },
    Effect.gen(function* () {
      // Building the service starts its follow-ups
      yield* GitHub;

      const held = yield* Held;

      const review = (number: number, handler?: "shepherd") => ({
        kind: "review" as const,
        coordinator: CoordinatorId.make("upkeep"),
        title: `Fix for ${number}`,
        summary: "A fix",
        choices: [{ id: "approve", label: "Approve" }],
        about: { repo: upkeep, number },
        detail: {
          repo: upkeep,
          branch: "fix",
          base: sha,
          commits: [],
          patch: "",
          ...(handler !== undefined && { handler }),
        },
      });

      const theirs = yield* held.hold(review(7, "shepherd"));
      const another = yield* held.hold(review(8));

      for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;

      yield* held.answer({ held: another.id, choice: "approve", from: "cli" });
      yield* held.answer({ held: theirs.id, choice: "approve", from: "cli" });

      for (let turn = 0; turn < 50; turn += 1) yield* Effect.yieldNow;
    }),
  );

  // Only the held fix that names Shepherd queues it; the other review is
  // settled by its own `review-settle`
  expect(queued.map((each) => String(each.automation)).toSorted()).toEqual([
    "review-settle",
    "shepherd",
  ]);

  expect(
    queued.find((each) => String(each.automation) === "shepherd")?.fired,
  ).toMatchObject({
    by: "dashboard",
    bindings: { repo: upkeep, pr: 7 },
  });
});

test("an imported pull request keeps its time, writes nothing to the Log and starts no runs", async () => {
  const queued: Array<Queue> = [];
  const addedAt = DateTime.makeUnsafe("2026-11-02T08:30:00.000Z");

  const result = await run(
    { definitions: [watch, shepherd], queued },
    Effect.gen(function* () {
      const github = yield* GitHub;
      const sql = yield* SqlClient.SqlClient;

      const count = sql<{
        readonly n: number;
      }>`SELECT COUNT(*) AS n FROM log_entries`.pipe(
        Effect.map((rows) => rows[0]?.n ?? 0),
        Effect.orDie,
      );

      const before = yield* count;

      const added = yield* github.shepherdAdd({
        repo: upkeep,
        number: 7,
        at: addedAt,
      });

      return { added, logged: (yield* count) - before };
    }),
  );

  expect(result.added).toMatchObject({
    repo: upkeep,
    number: 7,
    state: "watching",
  });
  expect(DateTime.formatIso(result.added.addedAt)).toBe(
    "2026-11-02T08:30:00.000Z",
  );
  expect(result.logged).toBe(0);
  expect(queued).toEqual([]);
});

test("Shepherd takes on the user's own fork and refuses one it couldn't push to", async () => {
  const head = (owner: string) => ({
    nameWithOwner: `${owner}/upkeep`,
    isArchived: false,
    owner: { login: owner },
    viewerPermission: "WRITE",
  });

  // By pull request number: the user's fork, someone else's (which GitHub would let them push to), a deleted one and none at all
  const pulls = new Map<number, unknown>([
    [1, { isCrossRepository: true, headRepository: head("me") }],
    [2, { isCrossRepository: true, headRepository: head("them") }],
    [3, { isCrossRepository: true, headRepository: null }],
    [4, null],
  ]);

  const asked = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({ variables: Schema.Struct({ number: Schema.Int }) }),
    ),
  );

  const seen: Array<Seen> = [];

  const result = await run(
    {
      definitions: [shepherd],
      user: (call) => ({
        status: 200,
        body: {
          data: {
            viewer: { login: "Me" },
            repository: {
              pullRequest: pulls.get(asked(call.body).variables.number),
            },
          },
        },
      }),
      seen,
    },
    Effect.gen(function* () {
      const github = yield* GitHub;

      const add = (number: number) =>
        github.shepherdAdd({ repo: upkeep, number }).pipe(
          Effect.map((pr) => pr.state),
          Effect.catchTag("ShepherdRefused", (error) =>
            Effect.succeed(error.message),
          ),
        );

      const answers = [yield* add(1), yield* add(2), yield* add(3)];

      answers.push(yield* add(4));

      // An import was already looked after, so nothing is asked for it
      yield* github.shepherdAdd({
        repo: upkeep,
        number: 2,
        at: DateTime.makeUnsafe("2026-11-02T08:30:00.000Z"),
      });

      return { answers, listed: yield* github.shepherdList({}) };
    }),
  );

  expect(result.answers).toEqual([
    "watching",
    expect.stringContaining("them/upkeep, which isn't your fork"),
    expect.stringContaining("its fork has been deleted"),
    expect.stringContaining("#4 wasn't found"),
  ]);
  expect(
    result.listed.map((each) => each.number).toSorted((a, b) => a - b),
  ).toEqual([1, 2]);
  expect(seen).toHaveLength(4);
});

test("concurrent Shepherd updates each keep their own fields", async () => {
  const result = await run(
    { definitions: [shepherd] },
    Effect.gen(function* () {
      const github = yield* GitHub;

      yield* github.shepherdAdd({ repo: upkeep, number: 7 });

      yield* Effect.all(
        [
          github.shepherdUpdate({ repo: upkeep, number: 7, setting: "strict" }),
          github.shepherdUpdate({ repo: upkeep, number: 7, hours: "any" }),
          github.shepherdUpdate({
            repo: upkeep,
            number: 7,
            seen: { reviews: 3 },
          }),
        ],
        { concurrency: "unbounded" },
      );

      return yield* github.shepherdList({});
    }),
  );

  expect(result).toHaveLength(1);

  expect(result[0]).toMatchObject({
    setting: "strict",
    hours: "any",
    seen: { reviews: 3 },
  });
});

test("a mark made while a refresh is throttled stays pending for the next sweep", async () => {
  const seen: Array<Seen> = [];
  const mine = "repo:timmo001/system-bridge";

  const searches = () =>
    seen.filter((call) => call.query.includes(mine)).length;

  const settle = Effect.forEach(
    Array.from({ length: 300 }, (_, index) => index),
    () => Effect.yieldNow,
    { discard: true },
  );

  const minute = Effect.andThen(TestClock.adjust(60 * 1000), settle);

  const result = await run(
    {
      seen,
      config: { userToken: Option.some(Redacted.make("ghp_test")) },
      reply: (call) =>
        call.path === "/user"
          ? { status: 200, body: { login: "timmo001" } }
          : { status: 200, body: { items: [] } },
    },
    Effect.gen(function* () {
      const github = yield* GitHub;

      yield* settle;

      // 09:01 onwards, a couple of coordinators a sweep, until system-bridge's turn.
      for (let sweeps = 0; sweeps < 4 && searches() === 0; sweeps += 1)
        yield* minute;

      const first = searches();

      // A minute later a mark arrives, but the 5 minute retry guard holds the refresh.
      yield* minute;

      yield* github.ingest({
        events: [
          event({
            delivery: "mark-1",
            event: "issues",
            repo: "timmo001/system-bridge",
          }),
        ],
      });

      yield* minute;
      const throttled = searches();

      // 3 and 4 minutes after its turn it stays throttled too.
      yield* minute;
      yield* minute;
      const stillThrottled = searches();

      // 5 minutes after, the guard has passed, so the kept mark refreshes it.
      yield* minute;

      return { first, throttled, stillThrottled, after: searches() };
    }),
  );

  expect(result.first).toBeGreaterThan(0);
  expect(result.throttled).toBe(result.first);
  expect(result.stillThrottled).toBe(result.first);
  expect(result.after).toBeGreaterThan(result.first);
});

test("a sweep with everyone due refreshes two, later sweeps reach the rest, and a refusal ends one", async () => {
  let refusing = true;

  const settle = Effect.forEach(
    Array.from({ length: 300 }, (_, index) => index),
    () => Effect.yieldNow,
    { discard: true },
  );

  const minute = Effect.andThen(TestClock.adjust(60 * 1000), settle);

  const result = await run(
    {
      config: { userToken: Option.some(Redacted.make("ghp_test")) },
      reply: (call) =>
        call.path === "/user"
          ? { status: 200, body: { login: "timmo001" } }
          : refusing
            ? {
                status: 403,
                body: { message: "rate limited" },
                headers: { "retry-after": "60" },
              }
            : { status: 200, body: { items: [] } },
    },
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const refreshed = sql<{
        readonly coordinator: string;
      }>`SELECT coordinator FROM attention_refreshed ORDER BY coordinator`;

      yield* settle;
      yield* minute;

      const failures = yield* sql<{
        readonly coordinator: string;
      }>`SELECT coordinator FROM log_entries WHERE text LIKE 'GitHub Attention refresh for %'`;

      refusing = false;
      yield* minute;
      const second = yield* refreshed;

      const counts = [second.length];

      for (let sweeps = 0; sweeps < 8; sweeps += 1) {
        yield* minute;
        counts.push((yield* refreshed).length);
      }

      const coordinators = yield* (yield* Coordinators).list();
      const all = yield* refreshed;

      const times = sql<{
        readonly coordinator: string;
        readonly at: string;
      }>`SELECT coordinator, at FROM attention_refreshed ORDER BY coordinator`;

      // Past every last attempt, then a mark whose refresh GitHub refuses
      for (let sweeps = 0; sweeps < 5; sweeps += 1) yield* minute;

      const before = yield* times;

      refusing = true;
      yield* (yield* GitHub).ingest({
        events: [
          event({
            delivery: "mark-refused",
            event: "issues",
            repo: "timmo001/system-bridge",
          }),
        ],
      });
      yield* minute;
      refusing = false;

      for (let sweeps = 0; sweeps < 4; sweeps += 1) yield* minute;

      const waiting = yield* times;

      yield* minute;

      const retried = yield* times;

      return {
        failures,
        counts,
        coordinators,
        all,
        before,
        waiting,
        retried,
      };
    }),
  );

  const searchable = result.coordinators
    .filter(
      ({ state, remit }) =>
        state !== "retired" &&
        remit.repos.length + remit.paths.length + remit.ownerGlobs.length > 0,
    )
    .map(({ id }): string => id)
    .toSorted();

  expect(result.failures).toHaveLength(1);
  expect(result.counts[0]).toBe(2);

  for (const [sweep, count] of result.counts.entries())
    expect(count - (result.counts[sweep - 1] ?? 0)).toBeLessThanOrEqual(2);

  expect(result.all.map((row) => row.coordinator)).toEqual(searchable);
  expect(result.waiting).toEqual(result.before);
  expect(
    result.retried.filter(({ at }, index) => at !== result.before[index]?.at),
  ).toHaveLength(1);
});

test("the App's bot is read from GitHub once, as the co-author automatic commits carry", async () => {
  const seen: Array<Seen> = [];
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

  const reply = (call: Seen): Reply => {
    if (call.path === "/app")
      return { status: 200, body: { slug: "acme-app" } };

    if (call.path === "/app/installations")
      return { status: 200, body: [{ id: 7 }] };

    if (call.path === "/app/installations/7/access_tokens")
      return {
        status: 201,
        body: {
          token: "ghs_1",
          expires_at: DateTime.formatIso(
            DateTime.makeUnsafe(start + 60 * 60 * 1000),
          ),
        },
      };

    if (decodeURIComponent(call.path) === "/users/acme-app[bot]")
      return { status: 200, body: { id: 7, login: "acme-app[bot]" } };

    return { status: 404, body: { message: "Not Found" } };
  };

  const result = await run(
    {
      seen,
      reply,
      config: {
        app: Option.some({
          id: "1234",
          privateKey: Redacted.make(
            privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          ),
        }),
      },
    },
    Effect.gen(function* () {
      const github = yield* GitHub;

      return [yield* github.coAuthor(), yield* github.coAuthor()];
    }),
  );

  const name = "acme-app[bot] <7+acme-app[bot]@users.noreply.github.com>";

  expect(result).toEqual([name, name]);
  expect(seen.filter((call) => call.path === "/app")).toHaveLength(1);
});

test("an installation token is made for the use's permissions and cached per installation and use", async () => {
  const seen: Array<Seen> = [];
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

  const reply = (call: Seen): Reply => {
    if (call.path === "/repos/timmo001/upkeep/installation")
      return { status: 200, body: { id: 7 } };

    if (call.path === "/repos/timmo001/nope/installation")
      return { status: 404, body: { message: "Not Found" } };

    if (call.path === "/app/installations/7/access_tokens")
      return {
        status: 201,
        body: {
          token: `ghs_${seen.length}`,
          expires_at: DateTime.formatIso(
            DateTime.makeUnsafe(start + 60 * 60 * 1000),
          ),
        },
      };

    return {
      status: 500,
      body: { message: "down" },
      headers: { "retry-after": "30" },
    };
  };

  const result = await run(
    {
      seen,
      reply,
      config: {
        app: Option.some({
          id: "1234",
          privateKey: Redacted.make(
            privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          ),
        }),
      },
    },
    Effect.gen(function* () {
      const github = yield* GitHub;

      const first = yield* github.token({ repo: upkeep, use: "read" });
      const cached = yield* github.token({ repo: upkeep, use: "read" });
      const push = yield* github.token({ repo: upkeep, use: "push" });
      yield* github.token({ repo: upkeep, use: "labels" });
      yield* github.token({ repo: upkeep, use: "ci" });

      yield* TestClock.adjust(56 * 60 * 1000);
      const renewed = yield* github.token({ repo: upkeep, use: "read" });

      const none = yield* github
        .token({ repo: RepoSlug.make("timmo001/nope"), use: "read" })
        .pipe(Effect.flip);

      return { first, cached, push, renewed, none };
    }),
  );

  const minted = seen.filter((call) => call.path.endsWith("/access_tokens"));

  expect(Redacted.value(result.cached.token)).toBe(
    Redacted.value(result.first.token),
  );

  // `Api.usage` asks GraphQL for issues and pull requests together, which on
  // a private repository needs both scopes
  expect(minted).toHaveLength(5);
  expect(JSON.parse(minted[0]?.body ?? "{}")).toEqual({
    permissions: {
      contents: "read",
      metadata: "read",
      pull_requests: "read",
      issues: "read",
    },
  });
  expect(JSON.parse(minted[1]?.body ?? "{}")).toEqual({
    permissions: { contents: "write", workflows: "write" },
  });
  expect(JSON.parse(minted[2]?.body ?? "{}")).toEqual({
    permissions: { issues: "write", pull_requests: "read" },
  });
  // The ci step reads the repository's workflow runs, jobs and logs
  expect(JSON.parse(minted[3]?.body ?? "{}")).toEqual({
    permissions: { actions: "read", contents: "read", metadata: "read" },
  });

  expect(Redacted.value(result.renewed.token)).not.toBe(
    Redacted.value(result.first.token),
  );

  // The App's JWT signs the installation lookup: three dot-separated parts.
  expect(
    seen[0]?.authorization?.replace("Bearer ", "").split("."),
  ).toHaveLength(3);
  expect(result.none._tag).toBe("NoInstallation");
});

test("a server without a GitHub App has no installation for any repository, so workers use their own login", async () => {
  const seen: Array<Seen> = [];

  const error = await run(
    { seen },
    Effect.gen(function* () {
      const github = yield* GitHub;

      return yield* github
        .token({ repo: upkeep, use: "read" })
        .pipe(Effect.flip);
    }),
  );

  expect(error._tag).toBe("NoInstallation");
  expect(seen).toEqual([]);
});

test("GitHub refusing a token is GitHubUnavailable with when to retry", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

  const error = await run(
    {
      reply: () => ({
        status: 503,
        body: { message: "down" },
        headers: { "retry-after": "30" },
      }),
      config: {
        app: Option.some({
          id: "1234",
          privateKey: Redacted.make(
            privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          ),
        }),
      },
    },
    Effect.gen(function* () {
      const github = yield* GitHub;

      return yield* github
        .token({ repo: upkeep, use: "comment" })
        .pipe(Effect.flip);
    }),
  );

  expect(error._tag).toBe("GitHubUnavailable");

  if (Predicate.isTagged(error, "GitHubUnavailable"))
    expect(
      error.retryAfter === undefined
        ? 0
        : DateTime.toEpochMillis(error.retryAfter),
    ).toBe(start + 30_000);
});

test("an installation that doesn't grant what a use asks for is said so, apart from GitHub being down", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

  const error = await run(
    {
      reply: (call) =>
        call.path === "/repos/timmo001/upkeep/installation"
          ? { status: 200, body: { id: 7 } }
          : {
              status: 422,
              body: {
                message:
                  "The permissions requested are not granted to this installation.",
              },
            },
      config: {
        app: Option.some({
          id: "1234",
          privateKey: Redacted.make(
            privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
          ),
        }),
      },
    },
    Effect.gen(function* () {
      const github = yield* GitHub;

      return yield* github.token({ repo: upkeep, use: "ci" }).pipe(Effect.flip);
    }),
  );

  expect(error._tag).toBe("GitHubUnavailable");

  if (Predicate.isTagged(error, "GitHubUnavailable")) {
    expect(error.message).toContain(
      "installation doesn't grant all the permissions a ci token asks for (actions: read, contents: read, metadata: read)",
    );
    expect(error.message).toContain("approve what's missing");
    expect(error.retryAfter).toBeUndefined();
  }
});

const sweep = definition(
  "shepherd-sweep",
  [Trigger.cases.Schedule.make({ cron: "0 * * * *" })],
  [StepCall.cases.shepherd.make({ mode: "sweep" })],
  CoordinatorId.make("general"),
);

test("out of work time Shepherd's sweep is scheduled only while a pull request is set to any hours", async () => {
  const settle = Effect.forEach(
    Array.from({ length: 300 }, (_, index) => index),
    () => Effect.yieldNow,
    { discard: true },
  );

  const at = (time: string) =>
    Effect.andThen(TestClock.setTime(Date.parse(time)), settle);

  const result = await run(
    { definitions: [sweep] },
    Effect.gen(function* () {
      const github = yield* GitHub;
      const runs = yield* Runs;

      // Waiting sweeps fold into one run, so each merged firing counts too
      const count = Effect.map(runs.list({}), (open) =>
        open.reduce((total, run) => total + 1 + run.merged, 0),
      );

      /** How many firings were queued, by the hour, up to a time. */
      const firedBy = Effect.fnUntraced(function* (time: string) {
        const before = yield* count;

        yield* at(time);

        return (yield* count) - before;
      });

      // A Saturday: one kept to work time, one with no hours, one stopped
      yield* at("2026-12-19T01:00:00.000Z");
      yield* github.shepherdAdd({ repo: upkeep, number: 1, hours: "work" });
      yield* github.shepherdAdd({ repo: upkeep, number: 2 });
      yield* github.shepherdAdd({ repo: upkeep, number: 3, hours: "any" });
      yield* github.shepherdStop({ repo: upkeep, number: 3 });
      const without = yield* firedBy("2026-12-19T04:00:00.000Z");

      yield* github.shepherdAdd({ repo: upkeep, number: 4, hours: "any" });
      const withOne = yield* firedBy("2026-12-19T07:00:00.000Z");

      // In work time it's queued whatever the hours
      yield* github.shepherdStop({ repo: upkeep, number: 4 });
      yield* at("2026-12-21T10:00:00.000Z");
      const monday = yield* firedBy("2026-12-21T12:00:00.000Z");

      return { without, withOne, monday };
    }),
  );

  expect(result).toEqual({ without: 0, withOne: 3, monday: 2 });
}, 30_000);
