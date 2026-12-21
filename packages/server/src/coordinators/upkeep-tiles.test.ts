/**
 * Upkeep's own status tiles: the server's build is always there; a machine on
 * the server's build is ok, offline is off, a pending restart or another
 * build is warn; CI on main reads from the latest run of each workflow, and is
 * left out when no run has been seen.
 */
import { expect, test } from "bun:test";
import { MachineId } from "@upkeep/api/ids";
import { DateTime } from "effect";
import { upkeepTiles, type UpkeepFacts } from "./upkeep-tiles.ts";

const server = "0.0.0.r1860.gd23b569";

const facts = (more: Partial<UpkeepFacts>): UpkeepFacts => ({
  server,
  machines: [],
  events: [],
  now: DateTime.makeUnsafe("2026-12-18T14:00:00.000Z"),
  ...more,
});

const machine = (
  id: string,
  more: Partial<UpkeepFacts["machines"][number]> = {},
): UpkeepFacts["machines"][number] => ({
  id: MachineId.make(id),
  version: server,
  connected: true,
  ...more,
});

const valueOf = (tiles: ReturnType<typeof upkeepTiles>, label: string) =>
  tiles.find((tile) => tile.label === label);

test("the server's build is always a tile, and CI is left out with no run seen", () => {
  const tiles = upkeepTiles(facts({}));

  expect(tiles.map((tile) => tile.label)).toEqual(["Server build"]);
  expect(tiles[0]).toMatchObject({ value: "r1860", state: "ok", by: "server" });
});

test("a machine is ok on the server's build, warn behind or restarting, off when offline", () => {
  const tiles = upkeepTiles(
    facts({
      machines: [
        machine("desktop"),
        machine("laptop", { version: "0.0.0.r1800.g1234567" }),
        machine("station", {
          restart: {
            installed: "0.0.0.r1870.gaaaaaaa",
            since: DateTime.makeUnsafe("2026-12-18T13:59:00.000Z"),
          },
        }),
        machine("nas", { connected: false }),
      ],
    }),
  );

  expect(valueOf(tiles, "desktop")).toMatchObject({
    state: "ok",
    value: "r1860",
  });
  expect(valueOf(tiles, "laptop")).toMatchObject({
    state: "warn",
    value: "r1800, not the server's build",
  });
  expect(valueOf(tiles, "station")).toMatchObject({
    state: "warn",
    value: "r1860, restart pending onto r1870",
  });
  expect(valueOf(tiles, "nas")).toMatchObject({
    state: "off",
    value: "r1860, offline",
  });
});

test("CI on main fails on any workflow's latest run failing, and passes when all pass", () => {
  const run = (workflow: string, conclusion: string, action = "completed") => ({
    event: "workflow_run",
    action,
    defaultBranch: true,
    workflow,
    conclusion,
  });

  expect(
    valueOf(
      upkeepTiles(
        facts({ events: [run("CI", "failure"), run("CI", "success")] }),
      ),
      "CI on main",
    ),
  ).toMatchObject({ state: "warn", value: "failing: CI" });

  expect(
    valueOf(
      upkeepTiles(
        facts({ events: [run("CI", "success"), run("CI", "failure")] }),
      ),
      "CI on main",
    ),
  ).toMatchObject({ state: "ok", value: "passing" });
});
