/**
 * The repository a git remote URL names, as properties: every way of writing a
 * GitHub remote gives its `owner/name`, and any other host gives nothing.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { repoOfRemote } from "./repo";

const name = gen.constantFrom("printbed", "up.keep", "ha-bridge", "a_b");

propTest(
  "a GitHub remote names its repository however it's written, and another host's names none",
  property(name, name, gen.bool(), (owner, repo, suffix) => {
    const path = `${owner}/${repo}${suffix ? ".git" : ""}`;

    for (const url of [
      `https://github.com/${path}\n`,
      `ssh://git@github.com:22/${path}`,
      `git@github.com:${path}`,
    ])
      expect(repoOfRemote(url)).toBe(`${owner}/${repo}`);

    for (const url of [
      `https://gitlab.com/${path}`,
      `git@example.com:${path}`,
      `/srv/git/${path}`,
    ])
      expect(repoOfRemote(url)).toBeUndefined();
  }),
);
