/**
 * Which repository a remote names, as properties: every way of writing a
 * GitHub remote (HTTPS with or without `.git`, a trailing slash or a user,
 * SSH, `git@` shorthand) names the same `owner/name`, and a remote on another
 * host, or one that isn't a URL, names none.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { repoOfRemote } from "./remote.ts";

const word = gen.stringOf(gen.constantFrom(..."abcXYZ019-_".split("")), {
  minLength: 1,
  maxLength: 10,
});

propTest(
  "every spelling of a GitHub remote names the same owner and repository",
  property(word, word, gen.bool(), (owner, name, suffix) => {
    const tail = suffix ? ".git" : "";

    const spellings = [
      `https://github.com/${owner}/${name}${tail}`,
      `https://user@github.com/${owner}/${name}${tail}`,
      `https://github.com/${owner}/${name}${tail}/`,
      `ssh://git@github.com/${owner}/${name}${tail}`,
      `ssh://git@github.com:22/${owner}/${name}${tail}`,
      `git@github.com:${owner}/${name}${tail}`,
      `github.com:${owner}/${name}${tail}`,
    ];

    for (const spelling of spellings)
      expect(repoOfRemote(spelling)).toBe(`${owner}/${name}`);
  }),
);

propTest(
  "a remote on another host, a local path or nonsense names none",
  property(word, word, (owner, name) => {
    const others = [
      `https://gitlab.com/${owner}/${name}.git`,
      `https://github.com.evil.test/${owner}/${name}.git`,
      `git@bitbucket.org:${owner}/${name}.git`,
      `file:///srv/git/${owner}/${name}.git`,
      `/srv/git/${owner}/${name}`,
      `https://github.com/${owner}`,
      "",
    ];

    for (const other of others) expect(repoOfRemote(other)).toBeUndefined();
  }),
);
