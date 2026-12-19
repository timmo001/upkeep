/**
 * What `live:swap` and `live:rollback` write to a machine: `apply` points both
 * units at a state's binary with a drop-in, keeps its folder and the previous
 * one and removes the rest, and `apply(undefined)` leaves nothing of the swap
 * but its log.
 */
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "upkeep-live-"));

process.env["HOME"] = home;

const { apply, logEvent, paths, readState } = await import("./lib.ts");

const state = (name: string, previous?: string) => ({
  commit: name.padEnd(40, "0"),
  version: `0.0.0.r1.g${name}-swap`,
  folder: `0.0.0.r1.g${name}-swap`,
  protocol: 16,
  gitDir: "/repo/.git",
  swappedAt: "2026-12-19T22:00:00.000Z",
  ...(previous === undefined
    ? {}
    : {
        previous: {
          commit: previous.padEnd(40, "0"),
          version: `0.0.0.r1.g${previous}-swap`,
          folder: `0.0.0.r1.g${previous}-swap`,
          protocol: 16,
        },
      }),
});

test("a swap's drop-ins point both units at its binary, and only its folder and the previous one are kept", () => {
  for (const name of ["aaaaaaa", "bbbbbbb", "ccccccc"]) {
    mkdirSync(`${paths.dir}/0.0.0.r1.g${name}-swap`, { recursive: true });
    writeFileSync(paths.binary(`0.0.0.r1.g${name}-swap`), "binary");
  }

  apply(state("ccccccc", "bbbbbbb"));

  expect(readState()?.version).toBe("0.0.0.r1.gccccccc-swap");
  expect(readFileSync(paths.dropIn("server"), "utf8")).toContain(
    `ExecStart=${paths.binary("0.0.0.r1.gccccccc-swap")} serve`,
  );
  expect(readFileSync(paths.dropIn("worker"), "utf8")).toContain(
    `ExecStart=${paths.binary("0.0.0.r1.gccccccc-swap")} worker`,
  );
  expect(
    readdirSync(paths.dir)
      .filter((name) => name.startsWith("0.0.0"))
      .toSorted(),
  ).toEqual(["0.0.0.r1.gbbbbbbb-swap", "0.0.0.r1.gccccccc-swap"]);
});

test("returning to the package removes the drop-ins, the state and the binaries, and keeps the log", () => {
  logEvent("rollback", { from: "x", to: "y" });
  apply(undefined);

  expect(existsSync(paths.dropIn("server"))).toBe(false);
  expect(existsSync(paths.dropIn("worker"))).toBe(false);
  expect(readState()).toBeUndefined();
  expect(readdirSync(paths.dir)).toEqual(["swap.log"]);
  expect(readFileSync(paths.log, "utf8")).toContain('"event":"rollback"');
});
