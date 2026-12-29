import { expect, test } from "bun:test";
import { Effect } from "effect";
import * as Subagents from "./subagents";

const available = [
  { providerID: "github-copilot", id: "opus", variants: [{ id: "high" }] },
];

/** The call after the hook, with Upkeep answering `answer`. */
const after = async (
  input: Record<string, string>,
  answer: Effect.Effect<unknown, { message: string }> = Effect.succeed([
    "claude-agent/opus#high",
    "github-copilot/opus#max",
    "github-copilot/opus#high",
  ]),
) => {
  const event = { tool: "subagent", sessionID: "ses_parent", input };

  await Effect.runPromise(
    Subagents.make(() => answer, Effect.succeed(available))(event),
  );

  return event.input;
};

test("a role's subagent takes the first of its list this machine has", async () => {
  expect(await after({ agent: "researcher" })).toEqual({
    agent: "researcher",
    model: "github-copilot/opus#high",
  });
});

test.each([
  ["a model named in the call", { agent: "researcher", model: "a/b" }],
  ["a follow-up", { agent: "researcher", sessionID: "ses_child" }],
  ["an agent that isn't a role", { agent: "general" }],
])("%s is left as it was", async (_, input) => {
  expect(await after(input)).toEqual(input);
});

test("a call is left as it was when Upkeep fails or has nothing this machine has", async () => {
  const input = { agent: "quick" };

  expect(await after(input, Effect.fail({ message: "unreachable" }))).toEqual(
    input,
  );
  expect(await after(input, Effect.succeed(["claude-agent/opus"]))).toEqual(
    input,
  );
  expect(await after(input, Effect.succeed("unreadable"))).toEqual(input);
});

test("a child made by a call that named its model is told apart, and only once", () => {
  const named = Subagents.namedCalls();

  const child = {
    parentID: "ses_parent",
    agent: "researcher",
    model: { providerID: "stand-in", id: "two", variant: "high" },
  };

  named.add("ses_parent", "researcher", "stand-in/two");

  expect(named.take({ ...child, parentID: "ses_other" })).toBe(false);
  expect(named.take(child)).toBe(true);
  expect(named.take(child)).toBe(false);
});
