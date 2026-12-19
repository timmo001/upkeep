/**
 * Placing a triage issue, as properties: the repository is always one that is
 * followed and whose name is the program's or begins it before a `-`, the
 * longest such name wins, a fingerprint naming no followed repository places
 * none, and the host is the first of the sorted ones.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { RepoSlug } from "@upkeep/api/ids";
import { expect, test } from "bun:test";
import { Schema } from "effect";
import { hostTopic, placeOf, programOf, repoOf } from "./owner.ts";

const repo = (slug: string) => Schema.decodeUnknownSync(RepoSlug)(slug);

const tracked = [
  "timmo001/upkeep",
  "timmo001/upkeep-wiki",
  "timmo001/dotfiles",
].map((slug) => repo(slug));

test("the two live fingerprints: the worker unit is Upkeep's, a systemd log error is nobody's repository", () => {
  expect(programOf("unit|upkeep-worker.service|exit-code")).toBe(
    "upkeep-worker",
  );
  expect(programOf("unit|dot-notify@1000.service|exit-code")).toBe(
    "dot-notify",
  );
  expect(programOf("log|systemd|libpod-healthcheck: No space left")).toBe(
    "systemd",
  );
  expect(programOf("nonsense")).toBeUndefined();

  expect(
    placeOf({
      fingerprint: "unit|upkeep-worker.service|exit-code",
      hosts: ["station", "laptop", "nas"],
      tracked,
    }),
  ).toEqual({
    repo: repo("timmo001/upkeep"),
    host: "laptop",
    topic: hostTopic,
  });

  expect(
    placeOf({
      fingerprint: "log|systemd|<id>: No space left on device",
      hosts: ["station"],
      tracked,
    }),
  ).toEqual({ host: "station", topic: hostTopic });
});

const names = gen.constantFrom("upkeep", "upkeep-wiki", "dotfiles", "systemd");
const suffix = gen.constantFrom("", "-worker", "-wiki-sync", "x", "-a-b");

propTest(
  "a placed repository is followed and named by the program, and the longest name wins",
  property(names, suffix, (name, tail) => {
    const program = `${name}${tail}`;
    const found = repoOf(program, tracked);

    if (found === undefined) {
      for (const each of tracked) {
        const bare = (each.split("/").at(1) ?? "").toLowerCase();

        expect(program === bare || program.startsWith(`${bare}-`)).toBe(false);
      }

      return;
    }

    expect(tracked).toContain(found);

    const bare = (found.split("/").at(1) ?? "").toLowerCase();

    expect(program === bare || program.startsWith(`${bare}-`)).toBe(true);

    for (const each of tracked) {
      const other = (each.split("/").at(1) ?? "").toLowerCase();

      if (program === other || program.startsWith(`${other}-`))
        expect(other.length).toBeLessThanOrEqual(bare.length);
    }
  }),
);
