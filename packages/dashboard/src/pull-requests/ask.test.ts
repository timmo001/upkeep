/**
 * Who "Ask coordinator" suggests, and that what it sends gets to the
 * coordinator whether it has a session, has none or has one that's over.
 */
import { expect, test } from "bun:test";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import { CoordinatorId, RepoSlug, SessionId } from "@upkeep/api/ids";
import { SessionEnded } from "@upkeep/api/sessions/Schema";
import { Effect } from "effect";
import { choicesFor, type Deps, send } from "./ask.ts";

const coordinator = (id: string, session?: SessionId): Coordinator => ({
  id: CoordinatorId.make(id),
  name: id,
  description: "",
  remit: {
    repos: [],
    ownerGlobs: [],
    paths: [],
    machines: [],
    topics: [],
  },
  state: "active",
  ...(session !== undefined && { session }),
});

const listed = Effect.succeed([coordinator("general"), coordinator("home")]);

const suggestedOf = (
  route: Parameters<typeof choicesFor>[0]["route"],
  list = listed,
) =>
  Effect.runPromise(
    choicesFor({ list: () => list, route }, RepoSlug.make("owner/repo"), null),
  );

const routedTo = (id: string) => () =>
  Effect.succeed({
    coordinator: CoordinatorId.make(id),
    by: "repo" as const,
  });

test("the coordinator the repository routes to is suggested", async () => {
  const choices = await suggestedOf(routedTo("home"));

  expect(String(choices.suggested)).toBe("home");
  expect(choices.coordinators.map((each) => each.name)).toEqual([
    "general",
    "home",
  ]);
});

test("General is suggested when routing fails or names none of them", async () => {
  const failed = await suggestedOf(() => Effect.die("no server"));
  const gone = await suggestedOf(routedTo("retired"));
  const unlisted = await suggestedOf(routedTo("home"), Effect.die("no server"));

  expect(String(failed.suggested)).toBe("general");
  expect(String(gone.suggested)).toBe("general");
  expect(String(unlisted.suggested)).toBe("general");
  expect(unlisted.coordinators).toHaveLength(1);
});

const session = SessionId.make("ses_live");

const sent = async (live: SessionId | undefined, over = false) => {
  const calls: Array<string> = [];

  const deps: Deps = {
    get: () => Effect.succeed(coordinator("home", live)),
    say: ({ text, key }) =>
      over
        ? Effect.fail(new SessionEnded({ session }))
        : Effect.sync(() => void calls.push(`say ${key} ${text}`)),
    freshSession: ({ handover }) =>
      Effect.sync(() => void calls.push(`fresh ${handover}`)),
  };

  await Effect.runPromise(
    send(deps, {
      to: CoordinatorId.make("home"),
      text: "hello",
      key: "key-1",
    }),
  );

  return calls;
};

test("a live session is said the message, with its key", async () => {
  expect(await sent(session)).toEqual(["say key-1 hello"]);
});

test("a coordinator with no session starts one with the message", async () => {
  expect(await sent(undefined)).toEqual(["fresh hello"]);
});

test("a session that has ended still gets the message, in a fresh one", async () => {
  expect(await sent(session, true)).toEqual(["fresh hello"]);
});
