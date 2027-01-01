/**
 * Which mark wins for a repository and a coordinator: its logo, else the icon
 * set for it, else for a repository one suggested by its name, else neither,
 * and whose colour it has. Every name is invented; the icons are the real ones.
 */
import { describe, expect, test } from "bun:test";
import { type Coordinator } from "@upkeep/api/coordinators/Schema";
import { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import type { Marks } from "@upkeep/api/infra/Schema";
import type { Logo, Mark } from "@upkeep/api/marks";
import * as Icons from "./icons.ts";
import { marksOf, namesake } from "./resolve.ts";

const coordinator = (
  id: string,
  name: string,
  repos: ReadonlyArray<string> = [],
): Coordinator => ({
  id: CoordinatorId.make(id),
  name,
  description: "",
  remit: {
    repos: repos.map((repo) => RepoSlug.make(repo)),
    ownerGlobs: [],
    paths: [],
    machines: [],
    topics: [],
  },
  state: "active",
});

const logo: Logo = { light: "data:light", dark: "data:dark" };

const shown = (marks: ReadonlyArray<Mark>) =>
  Object.fromEntries(
    marks.map((mark) => [
      mark.key,
      mark.logo === undefined ? (mark.icon?.name ?? "letters") : "logo",
    ]),
  );

const of = (input: {
  readonly marks?: Marks;
  readonly repositories?: ReadonlyArray<string>;
  readonly coordinators?: ReadonlyArray<Coordinator>;
  readonly logos?: ReadonlyArray<string>;
}) =>
  marksOf(
    {
      marks: input.marks,
      repositories: input.repositories ?? [],
      coordinators: input.coordinators ?? [],
      logos: new Map((input.logos ?? []).map((key) => [key, logo])),
    },
    Icons,
  );

describe("which mark wins", () => {
  // name, has a logo, set icon, the repository's mark, the coordinator's
  const table = [
    ["acme/tea-kettle", true, "anvil", "logo", "logo"],
    ["acme/tea-kettle", true, undefined, "logo", "logo"],
    ["acme/tea-kettle", false, "anvil", "anvil", "anvil"],
    // Only a repository is suggested an icon
    ["acme/tea-kettle", false, undefined, "kettle", "letters"],
    // An icon that doesn't exist is as if none were set
    ["acme/tea-kettle", false, "not-an-icon", "kettle", "letters"],
    ["acme/qqzx", false, undefined, "letters", "letters"],
  ] as const;

  for (const [slug, hasLogo, icon, repository, own] of table) {
    test(`${slug}, logo ${hasLogo}, set ${icon}`, () => {
      const id = CoordinatorId.make("kitchen");
      const set = icon === undefined ? {} : { icon };

      expect(
        shown(
          of({
            repositories: [slug],
            logos: hasLogo ? [slug] : [],
            marks: { [slug]: set },
          }),
        )[slug],
      ).toBe(repository);

      expect(
        shown(
          of({
            coordinators: [coordinator(id, "Kitchen")],
            logos: hasLogo ? [id] : [],
            marks: { [id]: set },
          }),
        )[id],
      ).toBe(own);
    });
  }
});

test("a suggestion takes the last word first, and no icon another has", () => {
  expect(
    shown(
      of({
        repositories: [
          "acme/anvil-kettle",
          "acme/rocket-kettle",
          "acme/second-kettle",
          "acme/anvil-rocket",
        ],
        marks: { "acme/elsewhere": { icon: "anvil" } },
      }),
    ),
  ).toEqual({
    "acme/anvil-kettle": "kettle",
    "acme/rocket-kettle": "rocket",
    "acme/second-kettle": "letters",
    "acme/anvil-rocket": "letters",
  });
});

test("a repository has its coordinator's colour unless one is set, else slate", () => {
  const marks = of({
    repositories: ["acme/kettle", "acme/anvil", "acme/rocket"],
    coordinators: [
      coordinator("kitchen", "Kitchen", ["acme/kettle", "acme/anvil"]),
    ],
    marks: {
      kitchen: { colour: "teal" },
      "Acme/Anvil": { colour: "lime" },
    },
  });

  expect(
    marks.map(({ key, colour }) => [key, colour.name, colour.lamp]),
  ).toEqual([
    ["acme/kettle", "teal", [0, 255, 190]],
    ["acme/anvil", "lime", [150, 255, 0]],
    ["acme/rocket", "slate", null],
    ["kitchen", "teal", [0, 255, 190]],
  ]);
});

test("a coordinator's repository is the one with its name, not the first in its remit", () => {
  const coordinators = [
    coordinator("tea-kettle", "Tea Kettle", ["acme/anvil", "other/teakettle"]),
  ];

  const [first] = coordinators;

  expect(
    first &&
      namesake(
        first,
        ["acme/anvil", "acme/tea-kettle", "other/teakettle"],
        coordinators,
      ),
  ).toBe("other/teakettle");
});
