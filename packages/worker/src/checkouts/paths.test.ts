/**
 * Where mirrors and worktrees live, as properties: every path stays under
 * its root whatever a repository or a caller names, no name makes a `..` or a
 * `/` of its own, and the id is what tells two worktrees of one repository
 * apart.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { clean, folder, isWithin, mirror, worktree } from "./paths.ts";

const unit = gen.constantFrom(..."abcXYZ019-_.".split(""));
const part = gen.stringOf(unit, { minLength: 1, maxLength: 5 });
const repo = gen.tuple(part, part).map(([owner, name]) => `${owner}/${name}`);

const hex = gen.stringOf(gen.constantFrom(..."0123456789abcdef".split("")), {
  minLength: 8,
  maxLength: 8,
});

const roots = gen.constantFrom("/cache/upkeep", "/cache/upkeep/", "/w");
const names = gen.string({ maxLength: 12 });

propTest(
  "every path stays under its root, whatever the repository or name",
  property(roots, repo, names, hex, (root, slug, name, id, cx) => {
    cx.collect(name.includes("/") || name.includes("..") ? "tricky" : "plain");

    const paths = [mirror(root, slug), worktree(root, slug, name, id)];

    for (const each of paths) {
      expect(isWithin(root, each)).toBe(true);
      expect(each.split("/")).not.toContain("..");
      expect(each.split("/")).not.toContain(".");
    }

    expect(worktree(root, slug, name, id).split("/").length).toBe(
      root.replace(/\/+$/, "").split("/").length + 2,
    );
  }),
);

propTest(
  "a name never makes a path of its own",
  property(names, (name) => {
    expect(clean(name)).toMatch(/^[a-z0-9_-]+$/);
  }),
);

propTest(
  "the repository is cased once, so GitHub's case-insensitive names share a mirror",
  property(roots, repo, (root, slug) => {
    expect(mirror(root, slug)).toBe(mirror(root, slug.toUpperCase()));
    expect(mirror(root, slug)).toBe(mirror(root, slug.toLowerCase()));
  }),
);

propTest(
  "distinct repositories never share a mirror",
  property(roots, repo, repo, (root, one, other) => {
    expect(mirror(root, one) === mirror(root, other)).toBe(
      one.toLowerCase() === other.toLowerCase(),
    );
  }),
);

propTest(
  "worktrees of one repository differ by id and by what a name cleans to",
  property(
    roots,
    repo,
    names,
    names,
    hex,
    hex,
    (root, slug, one, other, idOne, idOther) => {
      const same =
        worktree(root, slug, one, idOne) ===
        worktree(root, slug, other, idOther);

      expect(same).toBe(clean(one) === clean(other) && idOne === idOther);
    },
  ),
);

propTest(
  "worktrees of different repositories share a path only when their folders do",
  property(roots, repo, repo, names, hex, (root, one, other, name, id) => {
    if (worktree(root, one, name, id) === worktree(root, other, name, id))
      expect(folder(root, one)).toBe(folder(root, other));
  }),
);
