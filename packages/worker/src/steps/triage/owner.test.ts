/**
 * Placing a triage issue, as properties: the repository is always one that is
 * followed and whose name is the program's or begins it before a `-`, the
 * longest such name wins, a fingerprint naming no followed repository places
 * none, and a host is the machine it names (by id, its last word or the
 * config's map), or else routed by a topic of its own name.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { RepoSlug } from "@upkeep/api/ids";
import { expect, test } from "bun:test";
import { Schema } from "effect";
import { hostTopic, machineOf, placeOf, programOf, repoOf } from "./owner.ts";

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
      machines,
      aliases,
    }),
  ).toEqual({
    repo: repo("timmo001/upkeep"),
    machine: "omarchy-xps",
    topics: [hostTopic],
  });

  expect(
    placeOf({
      fingerprint: "log|systemd|<id>: No space left on device",
      hosts: ["station"],
      tracked,
      machines,
    }),
  ).toEqual({ machine: "arch-station", topics: [hostTopic] });
});

const machines = ["arch-omarchy", "arch-station", "nas", "omarchy-xps"];

const aliases = { desktop: "arch-omarchy", laptop: "omarchy-xps" };

test("Triage's host names are Upkeep's machines: by id, by the id's last word, or by the config's map", () => {
  expect(machineOf("station", machines)).toBe("arch-station");
  expect(machineOf("nas", machines)).toBe("nas");
  expect(machineOf("NAS", machines)).toBe("nas");
  expect(machineOf("desktop", machines, aliases)).toBe("arch-omarchy");
  expect(machineOf("laptop", machines, aliases)).toBe("omarchy-xps");

  // Without the map, a name no id says is no machine
  expect(machineOf("desktop", machines)).toBeUndefined();
  expect(machineOf("home-assistant", machines, aliases)).toBeUndefined();

  // A map to a machine that isn't there, or a last word two machines share, places nothing
  expect(machineOf("desktop", ["nas"], aliases)).toBeUndefined();
  expect(machineOf("omarchy", ["arch-omarchy", "xps-omarchy"])).toBeUndefined();
});

test("the Home Assistant host is no machine: it is routed by a topic of its own name, then host issues", () => {
  const placed = placeOf({
    fingerprint: "log|homeassistant.components.wled|No PONG received",
    hosts: ["home-assistant"],
    tracked,
    machines,
    aliases,
  });

  expect(placed).toEqual({ topics: ["home assistant", hostTopic] });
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
