/**
 * The searches a collection runs, as a property: a repository the settings
 * leave out is never searched, since all it finds is dropped once read, and
 * every other repository still is.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { defaultPullRequestSettings } from "@upkeep/api/pull-requests";
import { searchesOf } from "./collect.ts";

const repos = [
  "timmo001/upkeep",
  "timmo001/system-bridge",
  "home-assistant/core",
  "home-assistant/core-other",
  "home-assistant/frontend",
];

const sites = [
  "github.com/home-assistant/core",
  "github.com/home-assistant",
  "github.com/timmo001/upkeep/pull/1",
  "*.home-assistant.io",
];

propTest(
  "a repository the settings exclude isn't searched, and every other one is",
  property(
    gen.uniqueArray(gen.constantFrom(...repos), { maxLength: repos.length }),
    gen.uniqueArray(gen.constantFrom(...sites), { maxLength: sites.length }),
    (scope, exclude) => {
      const queries = searchesOf({
        settings: { ...defaultPullRequestSettings, exclude },
        repos: scope,
        owned: new Set(),
        now: Date.parse("2026-12-21T12:00:00.000Z"),
      }).map((each) => each.q);

      const searched = new Set(
        queries.flatMap((q) =>
          [...q.matchAll(/\brepo:(\S+)/g)].flatMap((match) =>
            match[1] === undefined ? [] : [match[1]],
          ),
        ),
      );

      for (const repo of scope) {
        const excluded = exclude.some(
          (site) =>
            site === `github.com/${repo}` ||
            `github.com/${repo}`.startsWith(`${site}/`),
        );

        expect(searched.has(repo)).toBe(!excluded);
      }
    },
  ),
);
