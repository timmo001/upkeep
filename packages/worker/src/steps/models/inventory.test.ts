/**
 * What the model check reads from a repository's files: an OpenCode config
 * (JSONC, with each agent's model and the models its providers list), an
 * agent file's front matter, and settings files with `model` keys. A file
 * that doesn't parse is reported, never guessed at.
 */
import { RepoSlug } from "@upkeep/api/ids";
import { expect, test } from "bun:test";
import { Result } from "effect";
import { placesOf } from "./inventory.ts";

const repo = RepoSlug.make("owner/config");

const where = (path: string) => ({ repo, path });

const places = (
  kind: "opencode" | "agent" | "settings",
  path: string,
  text: string,
) => {
  const found = placesOf(kind, text, where(path));

  expect(Result.isSuccess(found)).toBe(true);

  return Result.isSuccess(found) ? found.success : [];
};

test("an OpenCode 2 config gives its models, agents and the catalogue it lists, but not what it disables", () => {
  const found = places(
    "opencode",
    "opencode.jsonc",
    `{
      // comments and trailing commas are fine
      "model": "openai/gpt-6#high",
      "small_model": "anthropic/claude-haiku-5",
      "agents": {
        "builder": { "model": "anthropic/claude-sonnet-5" },
        "reviewer": { "model": { "providerID": "openai", "model": "gpt-6", "variant": "low" } },
        "plain": {},
      },
      "providers": {
        "openai": {
          "models": { "gpt-5": { "limit": { "input": 1 } }, "gpt-4": { "disabled": true }, },
        },
      },
    }`,
  );

  expect(
    found.map((place) => [
      place.place,
      place.model,
      place.role,
      place.catalogue,
    ]),
  ).toEqual([
    [
      "owner/config:opencode.jsonc#model",
      "openai/gpt-6#high",
      undefined,
      undefined,
    ],
    [
      "owner/config:opencode.jsonc#small_model",
      "anthropic/claude-haiku-5",
      undefined,
      undefined,
    ],
    [
      "owner/config:opencode.jsonc#agents.builder",
      "anthropic/claude-sonnet-5",
      "builder",
      undefined,
    ],
    [
      "owner/config:opencode.jsonc#agents.reviewer",
      "openai/gpt-6#low",
      "reviewer",
      undefined,
    ],
    [
      "owner/config:opencode.jsonc#providers.openai.models.gpt-5",
      "openai/gpt-5",
      undefined,
      true,
    ],
  ]);
});

test("OpenCode 1's agent and provider keys aren't read as models", () => {
  expect(
    places(
      "opencode",
      "opencode.json",
      '{"agent": {"builder": {"model": "a/b"}}, "provider": {"a": {"models": {"b": {}}}}}',
    ),
  ).toEqual([]);
});

test("an agent file's model and role come from its front matter, else its name", () => {
  const stated = places(
    "agent",
    "agents/x.md",
    "---\nmodel: openai/gpt-6\nrole: reviewer\n---\nBody",
  );

  expect(stated[0]?.role).toBe("reviewer");

  const named = places("agent", "agents/quick.md", "---\nmodel: a/b\n---\n");

  expect(named[0]?.role).toBe("quick");
  expect(places("agent", "agents/none.md", "No front matter")).toEqual([]);
});

test("a settings file names every model key at any depth", () => {
  const found = places(
    "settings",
    "settings.yml",
    "a:\n  model: x/one\n  list:\n    - small_model: x/two#low\n    - model: not a model\n",
  );

  expect(found.map((place) => place.model)).toEqual(["x/one", "x/two#low"]);
});

test("a file that doesn't parse or isn't the right shape is refused, not guessed", () => {
  expect(Result.isFailure(placesOf("opencode", "{", where("o.json")))).toBe(
    true,
  );
  expect(
    Result.isFailure(placesOf("opencode", '{"agents": 3}', where("o.json"))),
  ).toBe(true);
  expect(
    Result.isFailure(placesOf("agent", "---\nmodel: [\n---\n", where("a.md"))),
  ).toBe(true);
});
