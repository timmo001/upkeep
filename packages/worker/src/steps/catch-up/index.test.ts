/**
 * What the `catch-up` step finds and keeps, over a scripted GitHub and a
 * wiki with one interests page: what's assigned to him counts only in the
 * areas he follows, the repositories his first pull requests were seen in are
 * saved on the first run (so the next run can tell a new one), and a Try it
 * run (`hold`) saves nothing, in its check or its act.
 */
import { CoordinatorId, WikiPath } from "@upkeep/api/ids";
import {
  StepCall,
  isBound,
  type Finding,
  type StepInput,
} from "@upkeep/api/steps";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import { start } from "@upkeep/server/runs/testing";
import { expect, test } from "bun:test";
import { DateTime, Effect, Option, Predicate, Schema } from "effect";
import { StepState } from "../../runtime/StepState.ts";
import { execute, scripted, type Asked } from "../releases/scripted.ts";
import { context } from "../releases/testing.ts";
import { act, check } from "./index.ts";

const input = (): StepInput<"catch-up"> => {
  const call = StepCall.cases["catch-up"].make({
    coordinator: Schema.decodeUnknownSync(CoordinatorId)("general"),
  });

  if (!isBound(call) || !Predicate.isTagged(call, "catch-up"))
    throw new Error("The catch-up step's input didn't bind");

  return call;
};

const unused = Effect.die("The wiki's only read here");

const entry = {
  path: Schema.decodeUnknownSync(WikiPath)("interests.md"),
  title: "Interests",
  kind: "interests" as const,
  summary: "",
  coordinators: [],
  updatedAt: DateTime.makeUnsafe(start),
};

const wiki = Wiki.of({
  index: () => Effect.succeed([entry]),
  page: () =>
    Effect.succeed({
      entry,
      markdown: "## Voice\n- repos: acme/widgets\n",
      decisions: [],
    }),
  search: () => unused,
  brief: () => unused,
  propose: () => unused,
  saveState: () => unused,
  proposals: () => unused,
  land: () => unused,
  reject: () => unused,
  approve: () => unused,
  rely: () => unused,
  notices: () => unused,
  stamp: () => unused,
  reindex: () => unused,
});

const hit = (repo: string, number: number, pull: boolean) => ({
  number,
  title: `${repo} ${number}`,
  html_url: `https://github.com/${repo}/${pull ? "pull" : "issues"}/${number}`,
  repository_url: `https://api.github.com/repos/${repo}`,
  labels: [],
  body: "",
  user: { login: "someone", type: "User" },
  ...(pull && { pull_request: {} }),
});

/** What he is assigned, in and out of the followed repository, and the repositories his pull requests are in. */
const github = (made: () => ReadonlyArray<string>) =>
  scripted((asked: Asked) => {
    if (asked.path === "/graphql")
      return { body: { data: { search: { nodes: [] } } } };

    const q = asked.query.q ?? "";

    const items = q.includes("assignee:@me")
      ? [hit("acme/widgets", 1, false), hit("other/place", 2, false)]
      : q.includes("author:@me")
        ? made().map((repo, index) => hit(repo, 10 + index, true))
        : [];

    return { body: { items } };
  });

const urls = (found: ReadonlyArray<Finding>) =>
  found.map((finding) => finding.key.slice("catch-up:general:".length));

const Seen = Schema.Struct({ at: Schema.Number });

test("what's assigned to him counts only in the areas he follows", async () => {
  const { fake } = github(() => []);

  const found = await execute(
    fake,
    "catch-up",
    check(input(), context(false)).pipe(Effect.provideService(Wiki, wiki)),
  );

  expect(urls(found)).toEqual(["https://github.com/acme/widgets/issues/1"]);
});

test("the repositories his first pull requests were seen in are saved, so a new one is told next run", async () => {
  const { fake } = github(() => ["elsewhere/thing"]);

  const kept = await execute(
    fake,
    "catch-up",
    Effect.gen(function* () {
      const state = yield* StepState;

      const first = yield* check(input(), context(false));

      const saved = {
        seeded: yield* state.get("known-seeded", Seen),
        known: yield* state.get("known:elsewhere/thing", Seen),
      };

      const second = yield* check(input(), context(false));

      return { first, saved, second };
    }).pipe(Effect.provideService(Wiki, wiki)),
  );

  expect(Option.isSome(kept.saved.seeded)).toBeTrue();
  expect(Option.isSome(kept.saved.known)).toBeTrue();
  expect(kept.first.map((finding) => finding.kind)).not.toContain("dabble");
  expect(kept.second.map((finding) => finding.kind)).not.toContain("dabble");
});

test("a pull request in a repository he has not been seen in since the first run is a dabble", async () => {
  let made = ["elsewhere/thing"];

  const { fake } = github(() => made);

  const found = await execute(
    fake,
    "catch-up",
    Effect.gen(function* () {
      yield* check(input(), context(false));

      yield* Effect.sync(() => {
        made = ["elsewhere/thing", "new/repo"];
      });

      return yield* check(input(), context(false));
    }).pipe(Effect.provideService(Wiki, wiki)),
  );

  expect(found.filter((finding) => finding.kind === "dabble")).toHaveLength(1);
  expect(urls(found)).toContain("dabble:new/repo");
});

test("a Try it run saves nothing in its check or its act, and a real one saves both", async () => {
  const { fake } = github(() => ["elsewhere/thing"]);

  const kept = await execute(
    fake,
    "catch-up",
    Effect.gen(function* () {
      const state = yield* StepState;

      const read = () =>
        Effect.all({
          seeded: state.get("known-seeded", Seen),
          known: state.get("known:elsewhere/thing", Seen),
          edition: state.get("edition:general", Seen),
        });

      const found = yield* check(input(), context(true));

      const checked = yield* read();
      const trial = yield* act(found, input(), context(true));
      const acted = yield* read();

      yield* act(
        yield* check(input(), context(false)),
        input(),
        context(false),
      );

      return { checked, trial, acted, real: yield* read() };
    }).pipe(Effect.provideService(Wiki, wiki)),
  );

  expect(Object.values(kept.checked).every(Option.isNone)).toBeTrue();
  expect(Object.values(kept.acted).every(Option.isNone)).toBeTrue();
  expect(kept.trial.outcome).toBe("held");
  expect(Object.values(kept.real).every(Option.isSome)).toBeTrue();
});
