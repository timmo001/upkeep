/**
 * What the `notifications` step reads and keeps, over a scripted GitHub: it
 * asks for the 50 a page GitHub sends and follows the next page when the first
 * is full (it once asked for 100, so a full page of 50 looked like the whole
 * list), and a Try it run (`hold`) moves no cursor.
 */
import { StepCall, isBound, type StepInput } from "@upkeep/api/steps";
import { start } from "@upkeep/server/runs/testing";
import { expect, test } from "bun:test";
import { Effect, Option, Predicate, Schema } from "effect";
import { StepState } from "../../runtime/StepState.ts";
import { execute, scripted, type Asked } from "../releases/scripted.ts";
import { context } from "../releases/testing.ts";
import { check } from "./index.ts";

const input = (): StepInput<"notifications"> => {
  const call = StepCall.cases.notifications.make({});

  if (!isBound(call) || !Predicate.isTagged(call, "notifications"))
    throw new Error("The notifications step's input didn't bind");

  return call;
};

const Cursor = Schema.Struct({
  etag: Schema.optionalKey(Schema.String),
  lastModified: Schema.optionalKey(Schema.String),
});

const thread = (id: number) => ({
  id: String(id),
  unread: true,
  reason: "subscribed",
  updated_at: new Date(start).toISOString(),
  last_read_at: null,
  subject: { title: `Issue ${id}`, url: null, type: "Issue" },
  repository: { full_name: "acme/widgets" },
});

const list = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => thread(from + index));

/** 55 notifications, sent 50 to a page whatever page size is asked for. */
const github = (asked: Asked) => {
  if (asked.path !== "/notifications") return { status: 404, body: {} };

  return asked.query.page === "2"
    ? { body: list(50, 5), headers: { etag: "n2" } }
    : {
        body: list(0, 50),
        headers: {
          etag: "n1",
          link: '<https://api.github.com/notifications?page=2&per_page=50>; rel="next"',
        },
      };
};

test("a full page of 50 is followed to the next, and 50 is what's asked for", async () => {
  const { fake, seen } = scripted(github);

  const found = await execute(
    fake,
    "notifications",
    check(input(), context(false)),
  );

  expect(found).toEqual([]);
  expect(seen.some((each) => each.query.page === "2")).toBeTrue();
  expect(seen.every((each) => each.query.per_page === "50")).toBeTrue();
});

test("a Try it run reads the notifications without moving the cursor", async () => {
  const { fake } = scripted(github);

  const cursors = await execute(
    fake,
    "notifications",
    Effect.gen(function* () {
      const state = yield* StepState;

      yield* check(input(), context(true));

      const held = yield* state.get("since", Cursor);

      yield* check(input(), context(false));

      return { held, kept: yield* state.get("since", Cursor) };
    }),
  );

  expect(Option.isNone(cursors.held)).toBeTrue();
  expect(cursors.kept).toEqual(Option.some({ etag: "n1" }));
});
