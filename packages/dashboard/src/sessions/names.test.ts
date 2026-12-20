/**
 * Which repository an agent's row names and what the row says. Every name,
 * path and slug here is invented.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { Repository } from "@upkeep/api/repositories";
import { badgeOf, normal, repositoryOf, unprefixed } from "./names.ts";

const repository = (
  name: string,
  path: string,
  slug?: string,
  aliases: ReadonlyArray<string> = [],
): Repository => ({ name, path, slug: slug ?? null, aliases });

const apps = repository("Apps", "/work/apps", "acme/apps", ["ap"]);
const thing = repository("[XX] Thing", "/work/xx/thing", "acme/thing", ["xt"]);
const group = repository("[XX] Group", "/work/xx", undefined, ["xx"]);

const repositories = [apps, thing, group];

const subject = (
  title: string,
  directory?: string,
  slugs: ReadonlyArray<string> = [],
) => ({ title, directory, slugs });

test("a directory inside a repository names it, and the deepest repository wins", () => {
  expect(repositoryOf(repositories, subject("x", "/work/apps/src"))?.name).toBe(
    "Apps",
  );

  expect(repositoryOf(repositories, subject("x", "/work/xx/thing"))?.name).toBe(
    "[XX] Thing",
  );

  expect(repositoryOf(repositories, subject("x", "/work/xx/other"))?.name).toBe(
    "[XX] Group",
  );

  expect(
    repositoryOf(repositories, subject("x", "/work/apps-wt-a"))?.name,
  ).toBe("Apps");
});

test("a subfolder of a worktree, or a sibling `<name>-wt-<branch>` worktree, names its repository", () => {
  const named = (directory: string) =>
    repositoryOf(repositories, subject("x", directory))?.name;

  expect(named("/work/apps-wt-fix-list/src/deep")).toBe("Apps");
  expect(named("/work/apps-wt-fix-list")).toBe("Apps");
  expect(named("/work/apps-wtf")).toBe(undefined);

  expect(
    named("/cache/upkeep/worktrees/acme-thing/upkeep-thing-1a2b3c4d/src/x"),
  ).toBe("[XX] Thing");

  expect(
    named("/home/me/.herdr/worktrees/apps/upkeep-agent-worker-1a2b/packages/a"),
  ).toBe("Apps");
});

test("Upkeep's own worktree names its repository by the folder it's in", () => {
  expect(
    repositoryOf(
      repositories,
      subject("x", "/cache/upkeep/worktrees/acme-thing/upkeep-thing-1a2b3c4d"),
    )?.name,
  ).toBe("[XX] Thing");

  expect(
    repositoryOf(
      repositories,
      subject("x", "/home/me/.herdr/worktrees/apps/upkeep-agent-worker-1a2b"),
    )?.name,
  ).toBe("Apps");

  expect(
    repositoryOf(
      repositories,
      subject("x", "/home/me/.herdr/worktrees/apps/mine"),
    ),
  ).toBe(undefined);
});

test("without a directory match, the title's prefix names it by name, alias or the slug's short name", () => {
  const named = (title: string) =>
    repositoryOf(repositories, subject(title, "/elsewhere"))?.name;

  expect(named("apps: fix the list")).toBe("Apps");
  expect(named("xt: a change")).toBe("[XX] Thing");
  expect(named("[XX] Thing: a change")).toBe("[XX] Thing");
  expect(named("thing: a change")).toBe("[XX] Thing");
  expect(named("Fix: a change")).toBe(undefined);
});

test("a prefix two repositories share names neither", () => {
  const twins = [
    repository("One", "/a", "x/dup"),
    repository("Two", "/b", "y/dup"),
  ];

  expect(repositoryOf(twins, subject("dup: a change", "/elsewhere"))).toBe(
    undefined,
  );
});

test("work touching exactly one repository names it, last", () => {
  expect(
    repositoryOf(
      repositories,
      subject("a change", "/elsewhere", ["acme/thing"]),
    )?.name,
  ).toBe("[XX] Thing");

  expect(
    repositoryOf(
      repositories,
      subject("a change", "/elsewhere", ["acme/thing", "acme/apps"]),
    ),
  ).toBe(undefined);

  expect(
    repositoryOf(
      repositories,
      subject("a change", "/elsewhere", ["acme/gone"]),
    ),
  ).toBe(undefined);

  expect(
    repositoryOf(
      repositories,
      subject("apps: a change", "/work/xx/thing", ["acme/apps"]),
    )?.name,
  ).toBe("[XX] Thing");
});

test("no repositories names none", () => {
  expect(repositoryOf([], subject("apps: a change", "/work/apps"))).toBe(
    undefined,
  );
});

test("the badge is the repository's name unless it is the group's own", () => {
  expect(badgeOf(apps, "Apps")).toBe(undefined);
  expect(badgeOf(apps, "apps")).toBe(undefined);
  expect(badgeOf(thing, "Things")).toBe("[XX] Thing");
  expect(badgeOf(thing, "XX Thing")).toBe(undefined);
  expect(badgeOf(undefined, "Apps")).toBe(undefined);
});

test("a title loses a prefix naming the repository, and any other prefix stays", () => {
  expect(unprefixed("apps: fix the list", apps)).toBe("fix the list");
  expect(unprefixed("xt: fix the list", thing)).toBe("fix the list");
  expect(unprefixed("[XX] Thing: fix the list", thing)).toBe("fix the list");
  expect(unprefixed("apps: fix the list", thing)).toBe("apps: fix the list");
  expect(unprefixed("Fix: the list", thing)).toBe("Fix: the list");
  expect(unprefixed("apps: fix the list", undefined)).toBe(
    "apps: fix the list",
  );
  expect(unprefixed("apps:", apps)).toBe("apps:");
});

const words = gen
  .array(gen.constantFrom("a", "B", "7", "-", " ", ":", "é"), { maxLength: 12 })
  .map((parts) => parts.join(""));

propTest(
  "unprefixing never empties a title, and a badge is never the group's own name",
  property(
    words.filter((text) => text.trim() !== ""),
    gen.constantFrom(...repositories),
    gen.constantFrom("Apps", "[XX] Thing", "Things", "a"),
    (title, repo, group) => {
      expect(unprefixed(title, repo).trim()).not.toBe("");

      const badge = badgeOf(repo, group);

      if (badge !== undefined) expect(normal(badge)).not.toBe(normal(group));
    },
  ),
);
