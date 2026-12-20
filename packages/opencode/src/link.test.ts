/**
 * The plugin's pure mapping: an OpenCode session event to the `sessions.link`
 * input (the parent from OpenCode's own parent session, the work and
 * coordinator from the metadata Upkeep set), the CLI's `LinkFailed` JSON to a
 * failed tool call that names the reason, and the brief to the text a
 * coordinator's session is given. The link against a real server is the
 * `agents` system suite's.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction -- the tests spell the plugin's plain-data events as the host sends them */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { Option } from "effect";
import {
  briefMessage,
  coordinatorSession,
  failureMessage,
  linkInput,
  startedByUpkeep,
} from "./link";

const where = { machine: "station", runner: "headless" } as const;

test("a session Upkeep started links with its work, coordinator and role from the metadata", () => {
  expect(
    linkInput(
      {
        sessionID: "ses_1",
        directory: "/work/upkeep",
        title: "Fix the gate",
        metadata: {
          upkeep: {
            key: "k1",
            role: "builder",
            work: "wrk_1",
            coordinator: "upkeep",
            why: "Build the gate fix",
          },
        },
      },
      where,
    ),
  ).toEqual({
    session: "ses_1",
    work: "wrk_1",
    coordinator: "upkeep",
    role: "builder",
    why: "Build the gate fix",
    machine: "station",
    runner: "headless",
    directory: "/work/upkeep",
    title: "Fix the gate",
  });
});

test("OpenCode's parent session is the link's parent, and a child takes nothing else from the metadata it inherited", () => {
  const link = linkInput(
    {
      sessionID: "ses_2",
      parentID: "ses_parent",
      directory: "/work",
      title: "Look at the gate",
      metadata: {
        upkeep: {
          key: "k1",
          role: "coordinator",
          title: "The parent's title",
          parent: "ses_named",
          coordinator: "upkeep",
          work: "wrk_1",
          runner: "herdr",
        },
      },
    },
    where,
  );

  expect(link).toEqual({
    session: "ses_2",
    parent: "ses_parent",
    machine: "station",
    runner: "headless",
    directory: "/work",
    title: "Look at the gate",
  });
});

test("the parent Upkeep named is used when OpenCode has none", () => {
  expect(
    linkInput(
      {
        sessionID: "ses_3",
        directory: "/work",
        metadata: { upkeep: { parent: "ses_named" } },
      },
      where,
    ).parent,
  ).toBe("ses_named");
});

test("a subagent takes its agent's name: as its role when it's one of Upkeep's, always as its reason", () => {
  const child = { sessionID: "ses_c", directory: "/work", parentID: "ses_p" };

  expect(linkInput({ ...child, agent: "quick" }, where)).toMatchObject({
    role: "quick",
    why: "quick subagent",
  });

  const explore = linkInput({ ...child, agent: "explore" }, where);

  expect(explore.role).toBeUndefined();
  expect(explore.why).toBe("explore subagent");

  // The primary agent of a session nobody's parent isn't a subagent, and the coordinator role isn't borrowed
  expect(
    linkInput({ sessionID: "ses_d", directory: "/work", agent: "build" }, where)
      .why,
  ).toBeUndefined();

  expect(
    linkInput({ ...child, agent: "coordinator" }, where).role,
  ).toBeUndefined();
});

test("a session Upkeep didn't start links with no work or coordinator, and never guesses one", () => {
  expect(
    linkInput(
      { sessionID: "ses_4", directory: "/home/me", metadata: { other: 1 } },
      { machine: "desktop", runner: "herdr" },
    ),
  ).toEqual({
    session: "ses_4",
    machine: "desktop",
    runner: "herdr",
    directory: "/home/me",
  });
});

test("an unknown role in the metadata is dropped, not passed on", () => {
  const link = linkInput(
    {
      sessionID: "ses_5",
      directory: "/work",
      metadata: { upkeep: { role: "wizard", work: "wrk_1" } },
    },
    where,
  );

  expect(link.role).toBeUndefined();
  expect(link.work).toBeUndefined();
});

test("only a session Upkeep started as a coordinator's is one", () => {
  const coordinator = {
    sessionID: "ses_6",
    directory: "/work",
    metadata: { upkeep: { role: "coordinator", coordinator: "kestrel" } },
  };

  expect(Option.getOrUndefined(coordinatorSession(coordinator))).toBe(
    "kestrel",
  );

  expect(
    coordinatorSession({
      ...coordinator,
      metadata: { upkeep: { role: "builder", coordinator: "kestrel" } },
    })._tag,
  ).toBe("None");

  expect(coordinatorSession({ sessionID: "ses_7", directory: "/" })._tag).toBe(
    "None",
  );
});

test("a LinkFailed from the CLI becomes a failed call that names the reason", () => {
  const stderr = JSON.stringify({
    error: {
      _tag: "LinkFailed",
      session: "ses_1",
      reason: "parent-unknown",
      message: "No session ses_parent to link under",
    },
  });

  const message = failureMessage(`${stderr}\n`);

  expect(message).toContain("LinkFailed: No session ses_parent to link under");
  expect(message).toContain('reason="parent-unknown"');
});

test("a failure that isn't the CLI's JSON is passed on as it is", () => {
  expect(failureMessage("upkeep: command not found\n")).toBe(
    "upkeep: command not found",
  );
  expect(failureMessage("")).toBe("The call failed");
  expect(failureMessage('{"error":{"nothing":1}}')).toBe("Failed\nnothing=1");
});

test("the brief becomes text with its prompt, the others and the open work", () => {
  const text = briefMessage({
    coordinator: { id: "upkeep", name: "Upkeep", description: "The repo" },
    others: [
      { id: "general", name: "General", description: "Everything else" },
    ],
    openWork: ["wrk_1"],
    othersOnRepos: [],
    unreadMessages: [{ from: "general", text: "Hi" }],
    wiki: ["repos/timmo001/upkeep"],
    prompt: "You are one of Upkeep's coordinators.",
  });

  expect(text).toContain("Upkeep (upkeep), rebuilt after compaction");
  expect(text).toContain("You are one of Upkeep's coordinators.");
  expect(text).toContain("- General (general): Everything else");
  expect(text).toContain("- wrk_1");
  expect(text).toContain("repos/timmo001/upkeep");
});

test("a brief of another shape is kept whole rather than lost", () => {
  expect(briefMessage({ surprise: true })).toContain('"surprise": true');
});

interface Marked {
  readonly key: boolean;
  readonly run: boolean;
  readonly ask: boolean;
  readonly role: "coordinator" | "builder" | "none";
  readonly named: boolean;
  readonly parent: boolean;
}

const marked = gen.record({
  key: gen.bool(),
  run: gen.bool(),
  ask: gen.bool(),
  role: gen.constantFrom("coordinator", "builder", "none"),
  named: gen.bool(),
  parent: gen.bool(),
});

const metadataOf = (given: Marked) => ({
  upkeep: {
    ...(given.key && { key: "k1" }),
    ...(given.run && { run: "run_1" }),
    ...(given.ask && { ask: "ask_1" }),
    ...(given.role !== "none" && { role: given.role }),
    ...(given.parent && { parent: "ses_named" }),
    ...(given.named && {
      work: "wrk_1",
      coordinator: "upkeep",
      why: "The parent's reason",
      title: "The parent's title",
    }),
  },
});

propTest(
  "a session with a parent is never one Upkeep started, whatever metadata it inherited, and links as a child with its own title",
  property(marked, (given) => {
    const created = {
      sessionID: "ses_child",
      parentID: "ses_parent",
      directory: "/work",
      title: "The child's own title",
      metadata: metadataOf(given),
    };

    expect(startedByUpkeep(created)).toBe(false);
    expect(coordinatorSession(created)._tag).toBe("None");

    expect(linkInput(created, where)).toEqual({
      session: "ses_child",
      parent: "ses_parent",
      machine: "station",
      runner: "headless",
      directory: "/work",
      title: "The child's own title",
    });
  }),
);

propTest(
  "a session without a parent is Upkeep's own exactly when it carries a run, a key or an ask",
  property(marked, (given) => {
    expect(
      startedByUpkeep({
        sessionID: "ses_1",
        directory: "/work",
        metadata: metadataOf(given),
      }),
    ).toBe(given.key || given.run || given.ask);
  }),
);
