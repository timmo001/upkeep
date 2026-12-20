/**
 * What the `releases` step's `released` mode keeps and asks, over a scripted
 * GitHub: a Try it run (`hold`) moves no cursor and keeps no validators, a
 * list that hasn't changed is asked about with its validators and costs no
 * read of the repository, and a followed tool that can't be read (a tag
 * pattern that isn't a pattern, a repository that isn't there) is skipped
 * without stopping the rest. A release names its npm package only when the
 * manifest isn't private.
 */
import { StepCall, isBound, type StepInput } from "@upkeep/api/steps";
import { start } from "@upkeep/server/runs/testing";
import { expect, test } from "bun:test";
import { Effect, Option, Predicate, Schema } from "effect";
import { StepState } from "../../runtime/StepState.ts";
import { actReleased, checkReleased } from "./index.ts";
import {
  execute,
  notFound,
  notModified,
  scripted,
  type Asked,
} from "./scripted.ts";
import { context, decodeRepo } from "./testing.ts";

const hour = 60 * 60 * 1000;

const input = (repo: string): StepInput<"releases"> => {
  const call = StepCall.cases.releases.make({
    mode: "released",
    repo: decodeRepo(repo),
  });

  if (!isBound(call) || !Predicate.isTagged(call, "releases"))
    throw new Error("The releases step's input didn't bind");

  return call;
};

const release = (tag: string, at: number) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  published_at: new Date(at).toISOString(),
});

const Cursor = Schema.Struct({ at: Schema.Number });

const Cached = Schema.Struct({
  etag: Schema.optionalKey(Schema.String),
  lastModified: Schema.optionalKey(Schema.String),
});

const to = (asked: ReadonlyArray<Asked>, path: string) =>
  asked.filter((each) => each.path === path);

/** A repository whose only release is a day and a quarter old, read over REST because GraphQL is down. */
const widgets = (asked: Asked) => {
  if (asked.path === "/graphql")
    return { status: 502, body: { message: "Bad Gateway" } };

  if (asked.path === "/repos/acme/widgets/releases")
    return asked.etag === "w1"
      ? notModified
      : {
          body: [release("v1.0.0", start - 30 * hour)],
          headers: { etag: "w1" },
        };

  if (asked.path === "/repos/acme/widgets")
    return { body: { fork: false, archived: false } };

  return notFound;
};

test("a Try it run reads releases but moves no cursor and keeps no validators", async () => {
  const { fake } = scripted(widgets);

  const kept = await execute(
    fake,
    "releases",
    Effect.gen(function* () {
      const state = yield* StepState;

      const found = yield* checkReleased(input("acme/widgets"), context(true));

      return {
        found,
        cursor: yield* state.get("released:acme/widgets", Cursor),
        cached: yield* state.get("rest-cached:acme/widgets", Cached),
      };
    }),
  );

  expect(kept.found).toEqual([]);
  expect(Option.isNone(kept.cursor)).toBeTrue();
  expect(Option.isNone(kept.cached)).toBeTrue();
});

test("a list that hasn't changed is asked about with its validators, and the repository isn't read again", async () => {
  const { fake, seen } = scripted(widgets);

  const kept = await execute(
    fake,
    "releases",
    Effect.gen(function* () {
      const state = yield* StepState;

      yield* checkReleased(input("acme/widgets"), context(false));

      const cached = yield* state.get("rest-cached:acme/widgets", Cached);

      const again = yield* checkReleased(input("acme/widgets"), context(false));

      return { cached, again };
    }),
  );

  expect(kept.cached).toEqual(Option.some({ etag: "w1" }));
  expect(kept.again).toEqual([]);

  const lists = to(seen, "/repos/acme/widgets/releases");

  expect(lists.map((each) => each.etag)).toEqual([undefined, "w1"]);
  expect(to(seen, "/repos/acme/widgets")).toHaveLength(1);
});

test("a release still to be told keeps the validators back until its cursor has moved", async () => {
  const { fake, seen } = scripted((asked) =>
    asked.path === "/repos/acme/widgets/releases"
      ? {
          body: [release("v2.0.0", start - hour)],
          headers: { etag: "w2" },
        }
      : widgets(asked),
  );

  const kept = await execute(
    fake,
    "releases",
    Effect.gen(function* () {
      const state = yield* StepState;

      const found = yield* checkReleased(input("acme/widgets"), context(false));
      const told = yield* state.get("rest-cached:acme/widgets", Cached);

      yield* actReleased(found, context(false));

      const again = yield* checkReleased(input("acme/widgets"), context(false));

      return {
        found,
        told,
        again,
        cached: yield* state.get("rest-cached:acme/widgets", Cached),
      };
    }),
  );

  expect(kept.found.map((finding) => finding.key)).toEqual([
    "release:acme/widgets@v2.0.0",
  ]);
  expect(Option.isNone(kept.told)).toBeTrue();
  expect(kept.again).toEqual([]);
  expect(kept.cached).toEqual(Option.some({ etag: "w2" }));
  expect(to(seen, "/repos/acme/widgets/releases")).toHaveLength(2);
});

const packageNamed = async (manifest: string) => {
  const { fake } = scripted((asked) => {
    if (asked.path === "/repos/acme/widgets/releases")
      return { body: [release("v2.0.0", start - hour)] };

    if (asked.path === "/repos/acme/widgets/contents/package.json")
      return { text: manifest };

    return widgets(asked);
  });

  const found = await execute(
    fake,
    "releases",
    checkReleased(input("acme/widgets"), context(false)),
  );

  return found.map((finding) =>
    Predicate.hasProperty(finding.data, "package")
      ? finding.data.package
      : undefined,
  );
};

test("a release names the npm package its manifest publishes, or the repository when the manifest is private", async () => {
  expect(await packageNamed('{ "name": "widgets" }')).toEqual(["widgets"]);
  expect(await packageNamed('{ "name": "widgets", "private": true }')).toEqual([
    "acme/widgets",
  ]);
});

const tooling = (reviewed: string) =>
  [
    "tools:",
    "  - repo: acme/tool",
    `    reviewed: ${reviewed}`,
    "  - repo: acme/patterned",
    "    reviewed: v1",
    '    tags: "("',
    "  - repo: acme/gone",
    "    reviewed: v1",
    "",
  ].join("\n");

const withTools = (reviewed: string) => (asked: Asked) => {
  if (asked.path === "/repos/acme/widgets/contents/tooling.yml")
    return { text: tooling(reviewed) };

  if (asked.path === "/repos/acme/tool/releases")
    return asked.etag === "t1"
      ? notModified
      : {
          body: [release("v1.1.0", start - hour)],
          headers: { etag: "t1" },
        };

  if (asked.path.startsWith("/repos/acme/gone/")) return notFound;

  return widgets(asked);
};

const ToolCached = Schema.Struct({
  etag: Schema.optionalKey(Schema.String),
  reviewed: Schema.String,
});

test("a followed tool that can't be read is skipped, and the others are still told", async () => {
  const { fake, seen } = scripted(withTools("v1.0.0"));

  const found = await execute(
    fake,
    "releases",
    checkReleased(input("acme/widgets"), context(false)),
  );

  expect(found.map((finding) => finding.key)).toEqual([
    "release:acme/tool@v1.1.0:for:acme/widgets",
  ]);
  expect(
    seen.some((each) => each.path.startsWith("/repos/acme/patterned/")),
  ).toBe(false);
  expect(to(seen, "/repos/acme/gone/releases")).toHaveLength(1);
});

test("a tool up to date is asked about with its validators next time, but not in a Try it run", async () => {
  const { fake, seen } = scripted(withTools("v1.1.0"));

  const kept = await execute(
    fake,
    "releases",
    Effect.gen(function* () {
      const state = yield* StepState;
      const key = "tool-cached:acme/widgets:acme/tool";

      yield* checkReleased(input("acme/widgets"), context(true));

      const held = yield* state.get(key, ToolCached);

      const first = yield* checkReleased(input("acme/widgets"), context(false));

      const second = yield* checkReleased(
        input("acme/widgets"),
        context(false),
      );

      return { held, first, second, cached: yield* state.get(key, ToolCached) };
    }),
  );

  expect(Option.isNone(kept.held)).toBeTrue();
  expect(kept.first).toEqual([]);
  expect(kept.second).toEqual([]);
  expect(kept.cached).toEqual(Option.some({ etag: "t1", reviewed: "v1.1.0" }));
  expect(
    to(seen, "/repos/acme/tool/releases").map((each) => each.etag),
  ).toEqual([undefined, undefined, "t1"]);
});

test("a tool whose reviewed release changed is read afresh, whatever was kept for it", async () => {
  const { fake, seen } = scripted(withTools("v1.0.0"));

  const found = await execute(
    fake,
    "releases",
    Effect.gen(function* () {
      const state = yield* StepState;

      yield* state.set("tool-cached:acme/widgets:acme/tool", ToolCached, {
        etag: "t1",
        reviewed: "v0.9.0",
      });

      return yield* checkReleased(input("acme/widgets"), context(false));
    }),
  );

  expect(found.map((finding) => finding.key)).toContain(
    "release:acme/tool@v1.1.0:for:acme/widgets",
  );
  expect(to(seen, "/repos/acme/tool/releases")[0]?.etag).toBeUndefined();
});
