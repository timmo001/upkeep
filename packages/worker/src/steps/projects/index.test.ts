/**
 * What the `projects-candidates` step keeps and finds, over a scripted GitHub:
 * a repository a release was found for is listed only when it's public and not
 * archived, an unchanged list keeps the validators it was read with, and a
 * Try it run (`hold`) moves no cursor, neither on its check nor on its act.
 */
import { Fired } from "@upkeep/api/runs/Schema";
import { StepCall, isBound, type StepInput } from "@upkeep/api/steps";
import { start } from "@upkeep/server/runs/testing";
import { expect, test } from "bun:test";
import { Effect, Option, Predicate, Schema } from "effect";
import { StepState } from "../../runtime/StepState.ts";
import {
  execute,
  notFound,
  notModified,
  scripted,
  type Asked,
} from "../releases/scripted.ts";
import { context, decodeRepo } from "../releases/testing.ts";
import { act, check } from "./index.ts";

const hour = 60 * 60 * 1000;

const input = (): StepInput<"projects-candidates"> => {
  const call = StepCall.cases["projects-candidates"].make({ owner: "acme" });

  if (!isBound(call) || !Predicate.isTagged(call, "projects-candidates"))
    throw new Error("The projects step's input didn't bind");

  return call;
};

const Cursor = Schema.Struct({
  at: Schema.Number,
  etag: Schema.optionalKey(Schema.String),
  lastModified: Schema.optionalKey(Schema.String),
});

const repo = (
  name: string,
  over: { readonly private?: boolean; readonly archived?: boolean } = {},
) => ({
  full_name: `acme/${name}`,
  description: null,
  homepage: null,
  fork: false,
  created_at: new Date(start - 100 * hour).toISOString(),
  pushed_at: new Date(start - hour).toISOString(),
  archived: over.archived ?? false,
  private: over.private ?? false,
});

const github = (asked: Asked) => {
  if (asked.path === "/users/acme/repos")
    return asked.etag === "u1"
      ? notModified
      : { body: [repo("site")], headers: { etag: "u1" } };

  if (asked.path === "/repos/acme/secret")
    return { body: repo("secret", { private: true }) };

  if (asked.path === "/repos/acme/old")
    return { body: repo("old", { archived: true }) };

  if (asked.path === "/repos/acme/open") return { body: repo("open") };

  return notFound;
};

const fired = (name: string) =>
  Fired.cases.Upkeep.make({
    event: "release.found",
    repo: decodeRepo(`acme/${name}`),
  });

const earlier = { at: start - 2 * hour, etag: "u1" };

test("a release found in a private or archived repository isn't a candidate, a public one is", async () => {
  const keys = async (name: string) => {
    const { fake } = scripted(github);

    const found = await execute(
      fake,
      "projects-candidates",
      Effect.gen(function* () {
        yield* (yield* StepState).set("projects:acme", Cursor, {
          at: start - 2 * hour,
        });

        return yield* check(input(), context(false));
      }),
      { fired: fired(name) },
    );

    return found.map((finding) => finding.key.split(":")[1]);
  };

  expect(await keys("secret")).toEqual(["acme/site"]);
  expect(await keys("old")).toEqual(["acme/site"]);
  expect(
    (await keys("open")).toSorted((a, b) => (a ?? "").localeCompare(b ?? "")),
  ).toEqual(["acme/open", "acme/site"]);
});

test("an unchanged list keeps the validators it was read with, and nothing is written", async () => {
  const { fake, seen } = scripted(github);

  const kept = await execute(
    fake,
    "projects-candidates",
    Effect.gen(function* () {
      const state = yield* StepState;

      yield* state.set("projects:acme", Cursor, earlier);

      const found = yield* check(input(), context(false));

      return { found, cursor: yield* state.get("projects:acme", Cursor) };
    }),
  );

  expect(seen[0]?.etag).toBe("u1");
  expect(kept.found).toEqual([]);
  expect(kept.cursor).toEqual(Option.some(earlier));
});

test("a Try it run's first look seeds nothing", async () => {
  const { fake } = scripted(github);

  const cursor = await execute(
    fake,
    "projects-candidates",
    Effect.gen(function* () {
      yield* check(input(), context(true));

      return yield* (yield* StepState).get("projects:acme", Cursor);
    }),
  );

  expect(Option.isNone(cursor)).toBeTrue();
});

test("a Try it run's act leaves the cursor where it was, and a real one moves it", async () => {
  const { fake } = scripted(github);

  const kept = await execute(
    fake,
    "projects-candidates",
    Effect.gen(function* () {
      const state = yield* StepState;

      yield* state.set("projects:acme", Cursor, { at: start - 2 * hour });

      const found = yield* check(input(), context(false));

      const trial = yield* act(found, input(), context(true));
      const held = yield* state.get("projects:acme", Cursor);

      yield* act(found, input(), context(false));

      return { trial, held, moved: yield* state.get("projects:acme", Cursor) };
    }),
  );

  expect(kept.trial.outcome).toBe("held");
  expect(kept.held).toEqual(Option.some({ at: start - 2 * hour }));
  expect(Option.map(kept.moved, (cursor) => cursor.at)).toEqual(
    Option.some(start - hour),
  );
});
