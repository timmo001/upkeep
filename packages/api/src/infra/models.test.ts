/**
 * The model lists' tests: the old shape still decodes (a lone profile is a list
 * of one, an old coordinator override is its `coordinator` list), an empty
 * list is refused, and a session reads the repository's list, else its
 * coordinator's, else the global one, for every role.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Option, Schema } from "effect";
import { CoordinatorId, RepoSlug } from "../ids.ts";
import { Profile, Role } from "../sessions/Schema.ts";
import { modelsFor, positionOf } from "./models.ts";
import { Profiles } from "./Schema.ts";

const decode = Schema.decodeUnknownSync(Profiles);
const profile = (value: string) => Profile.make(value);
const repo = RepoSlug.make("home-assistant/core");
const coordinator = CoordinatorId.make("home-assistant");

/** Compares what the lists hold with plain strings. */
type Json =
  string | ReadonlyArray<Json> | { readonly [key: string]: Json | undefined };

const same = (held: Json | undefined, wanted: Json) =>
  expect(JSON.stringify(held)).toEqual(JSON.stringify(wanted));

const everyRole = (model: string | ReadonlyArray<string>) => ({
  coordinator: model,
  researcher: model,
  investigator: model,
  builder: model,
  reviewer: model,
  quick: model,
});

test("the old shape decodes as lists of one", () => {
  const held = decode({
    roles: everyRole("github-copilot/claude-opus-5.5#high"),
    coordinators: { "home-assistant": "claude-agent/opus#xhigh" },
  });

  same(held.roles.builder, ["github-copilot/claude-opus-5.5#high"]);
  same(held.coordinators[coordinator], {
    coordinator: ["claude-agent/opus#xhigh"],
  });
  same(held.repos, {});
});

test("lists encode as lists, and an empty one is refused", () => {
  const input = {
    roles: {
      ...everyRole(["a/one"]),
      builder: ["a/one", "b/two#high"],
    },
    coordinators: { upkeep: { reviewer: ["c/three"] } },
    repos: { "o/r": { quick: ["d/four", "e/five"] } },
  };

  same(Schema.encodeSync(Profiles)(decode(input)), input);

  expect(
    Option.isNone(
      Schema.decodeUnknownOption(Profiles)({
        roles: { ...everyRole("a/one"), builder: [] },
        coordinators: {},
      }),
    ),
  ).toBe(true);
});

const levels = gen.record({
  role: gen.constantFrom(...Role.literals),
  repo: gen.bool(),
  coordinator: gen.bool(),
  here: gen.bool(),
});

propTest(
  "a session reads the repository's list, else its coordinator's, else the global one",
  property(
    levels,
    ({ role, repo: byRepo, coordinator: byCoordinator, here }) => {
      const held = decode({
        roles: everyRole("global/model"),
        coordinators: byCoordinator
          ? {
              [coordinator]: { [role]: ["coordinator/one", "coordinator/two"] },
            }
          : {},
        repos: byRepo ? { [repo]: { [role]: ["repo/one"] } } : {},
      });

      const viaCoordinator = byCoordinator
        ? ["coordinator/one", "coordinator/two"]
        : ["global/model"];

      same(
        modelsFor(held, role, {
          coordinator,
          repos: here ? [repo] : [],
        }),
        here && byRepo ? ["repo/one"] : viaCoordinator,
      );
    },
  ),
);

test("a role the override leaves unset keeps the list one level up, and the first repository with a list wins", () => {
  const other = RepoSlug.make("home-assistant/frontend");

  const held = decode({
    roles: everyRole("global/model"),
    coordinators: { [coordinator]: { builder: ["coordinator/one"] } },
    repos: {
      [repo]: { reviewer: ["repo/reviewer"] },
      [other]: { reviewer: ["other/reviewer"] },
    },
  });

  const scope = { coordinator, repos: [other, repo] };

  same(modelsFor(held, "reviewer", scope), ["other/reviewer"]);
  same(modelsFor(held, "builder", scope), ["coordinator/one"]);
  same(modelsFor(held, "quick", scope), ["global/model"]);
  same(modelsFor(held, "builder", {}), ["global/model"]);
});

test("a model's position is its place in the list, and none when it isn't there", () => {
  const list = [profile("a/one"), profile("b/two#high")];

  expect(positionOf(list, profile("b/two#high"))).toBe(1);
  expect(positionOf(list, profile("b/two#low"))).toBeUndefined();
});
