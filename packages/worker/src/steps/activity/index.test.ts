/**
 * What the `activity` step reads and keeps, over a scripted GitHub: its
 * commit and notification reads are conditional once it has a cursor, a Try it
 * run (`hold`) moves no cursor, the page a review request opens is the
 * one on github.com, not the API's, and a failed Attention refresh doesn't
 * keep the cursors back.
 */
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import type { CoordinatorId } from "@upkeep/api/ids";
import { Service as GitHubService } from "@upkeep/api/github/Service";
import { Unauthorized } from "@upkeep/api/infra/Schema";
import { StepCall, isBound, type StepInput } from "@upkeep/api/steps";
import { start } from "@upkeep/server/runs/testing";
import { expect, test } from "bun:test";
import { Effect, Exit, Option, Predicate, Schema, Stream } from "effect";
import { StepState } from "../../runtime/StepState.ts";
import {
  execute,
  notModified,
  scripted,
  type Asked,
} from "../releases/scripted.ts";
import { context } from "../releases/testing.ts";
import { act, check } from "./index.ts";

const input = (coordinator?: CoordinatorId): StepInput<"activity"> => {
  const call = StepCall.cases.activity.make(
    coordinator === undefined ? {} : { coordinator },
  );

  if (!isBound(call) || !Predicate.isTagged(call, "activity"))
    throw new Error("The activity step's input didn't bind");

  return call;
};

const hour = 60 * 60 * 1000;

const Json = Schema.Json;

/** A coordinator that owns `acme/*`, so the step reads those repositories. */
const owning = Effect.gen(function* () {
  const coordinators = yield* Coordinators;

  const owner = (yield* coordinators.list()).find(
    (each) => each.state === "active",
  );

  if (owner === undefined) throw new Error("No active coordinator");

  yield* coordinators.update({
    coordinator: owner.id,
    remit: {
      repos: [],
      ownerGlobs: ["acme/*"],
      paths: [],
      machines: [],
      topics: [],
    },
  });
});

const quiet = (asked: Asked) => {
  if (asked.path === "/user") return { body: { login: "me" } };

  if (/^\/repos\/acme\/(widgets|gadgets)\/commits$/.test(asked.path))
    return asked.etag === "c1"
      ? notModified
      : { body: [], headers: { etag: "c1" } };

  if (asked.path === "/users/me/events")
    return asked.etag === "e1"
      ? notModified
      : { body: [], headers: { etag: "e1" } };

  if (asked.path === "/notifications")
    return asked.etag === "s1"
      ? notModified
      : { body: [], headers: { etag: "s1" } };

  return { status: 404, body: {} };
};

const cursors = Effect.gen(function* () {
  const state = yield* StepState;

  return {
    events: yield* state.get("events:me", Json),
    commits: yield* state.get("commits-cached:acme/widgets", Json),
    signals: yield* state.get("signals-cached:me", Json),
  };
});

const unused = () => Effect.die("unused");

/** The server's GitHub service, refusing the refresh as a remote refusal arrives: a defect. */
const refused = GitHubService.of({
  ingest: unused,
  events: unused,
  token: unused,
  attention: unused,
  refreshAttention: () => Effect.die(new Unauthorized({ message: "Refused" })),
  attentionChanges: () => Stream.empty,
  shepherdList: unused,
  shepherdAdd: unused,
  shepherdUpdate: unused,
  shepherdStop: unused,
  shepherdRemove: unused,
  shepherdRecord: unused,
  shepherdEvents: unused,
  coAuthor: unused,
});

test("a Try it run reads without keeping a cursor or validators, and a real one keeps them", async () => {
  const { fake } = scripted(quiet);

  const kept = await execute(
    fake,
    "activity",
    Effect.gen(function* () {
      yield* owning;

      yield* check(input(), context(true));

      const held = yield* cursors;

      yield* check(input(), context(false));

      return { held, kept: yield* cursors };
    }),
  );

  expect(Option.isNone(kept.held.events)).toBeTrue();
  expect(Option.isNone(kept.held.commits)).toBeTrue();
  expect(Option.isNone(kept.held.signals)).toBeTrue();
  expect(kept.kept.events).toEqual(Option.some({ seen: [], etag: "e1" }));
  expect(kept.kept.commits).toEqual(Option.some({ etag: "c1" }));
  expect(kept.kept.signals).toEqual(Option.some({ etag: "s1" }));
});

test("a run for one coordinator leaves another's events for a later run", async () => {
  const event = (id: string, repo: string) => ({
    id,
    type: "ReleaseEvent",
    actor: { login: "me" },
    repo: { name: repo },
    created_at: new Date(start - hour).toISOString(),
  });

  const { fake } = scripted((asked) =>
    asked.path === "/users/me/events"
      ? { body: [event("1", "acme/widgets"), event("2", "other/thing")] }
      : quiet(asked),
  );

  const found = await execute(
    fake,
    "activity",
    Effect.gen(function* () {
      const coordinators = yield* Coordinators;

      yield* owning;

      const [one, other] = (yield* coordinators.list()).filter(
        (each) => each.state === "active",
      );

      if (one === undefined || other === undefined)
        throw new Error("Two active coordinators are needed");

      yield* coordinators.update({
        coordinator: other.id,
        remit: {
          repos: [],
          ownerGlobs: ["other/*"],
          paths: [],
          machines: [],
          topics: [],
        },
      });

      const first = yield* check(input(one.id), context(false));

      // With something found, it's `act` that moves the cursor. It moves even
      // when the refresh of Attention after it fails
      yield* act(first, input(one.id), context(false)).pipe(
        Effect.provideService(GitHubService, refused),
        Effect.exit,
      );

      return [first, yield* check(input(), context(false))];
    }),
  );

  expect(found.map((each) => each.map((finding) => finding.key))).toEqual([
    ["activity:acme/widgets:event:1"],
    ["activity:other/thing:event:2"],
  ]);
});

test("a release is logged once, though a push before it has a higher id", async () => {
  const event = (id: string, type: string, ago: number) => ({
    id,
    type,
    actor: { login: "me" },
    repo: { name: "acme/widgets" },
    created_at: new Date(start - ago * hour).toISOString(),
  });

  const { fake } = scripted((asked) =>
    asked.path === "/users/me/events"
      ? {
          body: [
            event("31058892613", "PushEvent", 2),
            event("24583315583", "ReleaseEvent", 1),
          ],
        }
      : quiet(asked),
  );

  const found = await execute(
    fake,
    "activity",
    Effect.gen(function* () {
      const state = yield* StepState;

      yield* owning;
      yield* state.set("events:me", Json, { id: "31058892613", etag: "e1" });

      const first = yield* check(input(), context(false));

      yield* state.set("events:me", Json, { seen: ["24583315583"] });

      return [first, yield* check(input(), context(false))];
    }),
  );

  expect(found.map((each) => each.map((finding) => finding.key))).toEqual([
    ["activity:acme/widgets:event:24583315583"],
    [],
  ]);
});

test("the commits and notifications of a followed repository are asked about with their validators once there's a cursor", async () => {
  const { fake, seen } = scripted(quiet);

  const found = await execute(
    fake,
    "activity",
    Effect.gen(function* () {
      const state = yield* StepState;

      yield* owning;

      yield* state.set("commits:acme/widgets", Json, {
        date: new Date(start - 5 * hour).toISOString(),
        shas: [],
      });
      yield* state.set("signals:me", Json, {
        at: new Date(start - 5 * hour).toISOString(),
      });

      yield* check(input(), context(false));

      return yield* check(input(), context(false));
    }),
  );

  expect(found).toEqual([]);

  const etags = (path: string) =>
    seen.filter((each) => each.path === path).map((each) => each.etag);

  expect(etags("/repos/acme/widgets/commits")).toEqual([undefined, "c1"]);
  expect(etags("/notifications")).toEqual([undefined, "s1"]);
  expect(etags("/users/me/events")).toEqual([undefined, "e1"]);
});

test("a review request opens the pull request on github.com", async () => {
  const { fake } = scripted((asked) =>
    asked.path === "/notifications"
      ? {
          body: [
            {
              id: "1",
              reason: "review_requested",
              updated_at: new Date(start - hour).toISOString(),
              subject: {
                title: "Add a thing",
                url: "https://api.github.com/repos/acme/widgets/pulls/7",
                type: "PullRequest",
              },
              repository: { full_name: "acme/widgets" },
            },
          ],
        }
      : quiet(asked),
  );

  const found = await execute(fake, "activity", check(input(), context(false)));

  expect(found).toHaveLength(1);
  expect(found[0]?.kind).toBe("review-request");
  expect(found[0]?.data).toMatchObject({
    url: "https://github.com/acme/widgets/pull/7",
  });
});

test("a refresh of Attention that fails still moves the cursors, so the next run doesn't log the same items again", async () => {
  const { fake } = scripted((asked) =>
    asked.path === "/notifications"
      ? {
          body: [
            {
              id: "1",
              reason: "review_requested",
              updated_at: new Date(start - hour).toISOString(),
              subject: {
                title: "Add a thing",
                url: "https://api.github.com/repos/acme/widgets/pulls/7",
                type: "PullRequest",
              },
              repository: { full_name: "acme/widgets" },
            },
          ],
        }
      : quiet(asked),
  );

  const result = await execute(
    fake,
    "activity",
    Effect.gen(function* () {
      const found = yield* check(input(), context(false));

      const acted = yield* act(found, input(), context(false)).pipe(
        Effect.provideService(GitHubService, refused),
        Effect.exit,
      );

      return {
        found: found.length,
        acted: Exit.isFailure(acted),
        again: (yield* check(input(), context(false))).length,
      };
    }),
  );

  expect(result).toEqual({ found: 1, acted: true, again: 0 });
});
