/**
 * Repositories as `dot` prints them: the names, paths, slugs and aliases come
 * through; an entry that doesn't fit, or output that isn't JSON at all, loses
 * only itself. Every name here is invented.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { parse } from "./parse.ts";

test("a listed repository keeps its name, path, slug and aliases, and drops what dot says besides", () => {
  const output = JSON.stringify([
    {
      name: "[XX] Thing",
      path: "/work/xx/thing",
      github: "acme/thing",
      aliases: ["xt", "thing"],
      kind: "repository",
      exists: true,
      herdr: { open: false, workspaces: [], agents: [] },
    },
    { name: "Solo", path: "/work/solo", github: null, aliases: [] },
    { name: "Bare", path: "/work/bare" },
  ]);

  expect(parse(output)).toEqual([
    {
      name: "[XX] Thing",
      path: "/work/xx/thing",
      slug: "acme/thing",
      aliases: ["xt", "thing"],
    },
    { name: "Solo", path: "/work/solo", slug: null, aliases: [] },
    { name: "Bare", path: "/work/bare", slug: null, aliases: [] },
  ]);
});

test("output that isn't a JSON list is no repositories", () => {
  expect(parse("")).toEqual([]);
  expect(parse("dot: command not found")).toEqual([]);
  expect(parse('{"name":"Solo","path":"/work/solo"}')).toEqual([]);
});

propTest(
  "an entry without a name or a path is dropped and the rest are kept in order",
  property(
    gen.array(gen.constantFrom("a", "b", "c", "d"), { maxLength: 6 }),
    gen.array(
      gen.constantFrom(
        { name: "", path: "/p" },
        { name: "n" },
        { path: "/p" },
        { name: 1, path: "/p" },
        null,
        "text",
      ),
      { maxLength: 6 },
    ),
    (names, junk) => {
      const good = names.map((name) => ({ name, path: `/work/${name}` }));
      const entries = good.flatMap((each, index) => [each, junk[index] ?? 0]);

      expect(parse(JSON.stringify(entries))).toEqual(
        good.map((each) => ({ ...each, slug: null, aliases: [] })),
      );
    },
  ),
);
