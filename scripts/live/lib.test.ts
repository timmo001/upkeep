/**
 * What `live:swap` and `live:rollback` write to a machine: `apply` points both
 * units at a state's binary with a drop-in, keeps its folder and the previous
 * one and removes the rest, and `apply(undefined)` leaves nothing of the swap
 * but its log. With a stand-in `systemctl`, `upkeep` and server on a temporary
 * home: the worker comes up on the new binary whatever state it is in, and a
 * rollback checks the protocol, and never keeps a failed build to return to.
 */
import { afterAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "upkeep-live-"));
const stubs = join(home, "stubs");
const calls = join(home, "systemctl.calls");
const active = join(home, "worker.active");
const machines = (version: string) =>
  `[{"id":"test-host","version":"${version}","protocol":16,"connected":true}]`;

mkdirSync(stubs, { recursive: true });
writeFileSync(
  join(stubs, "systemctl"),
  `#!/bin/sh\necho "$*" >> ${calls}\ncase "$*" in *is-active*) cat ${active};; esac\n`,
  { mode: 0o755 },
);
writeFileSync(
  join(stubs, "upkeep"),
  `#!/bin/sh\necho '${machines("0.0.0.r1.gaaaaaaa-swap")}'\n`,
  { mode: 0o755 },
);

let served = { version: "0.0.0.r1.gaaaaaaa-swap", protocol: 16 };

const server = Bun.serve({
  port: 0,
  fetch: () => Response.json(served),
});

// lib.ts reads HOME once when it loads, so it loads against a throwaway one
const realHome = process.env["HOME"];

process.env["HOME"] = home;
process.env["PATH"] = `${stubs}:${process.env["PATH"]}`;
process.env["UPKEEP_SERVER"] = `http://127.0.0.1:${server.port}`;
process.env["UPKEEP_LIVE_MACHINE"] = "test-host";

afterAll(() => {
  void server.stop(true);
});

const { apply, logEvent, paths, readState, restartWorker } =
  await import("./lib.ts");
const { rollbackHolding } = await import("./rollback.ts");

process.env["HOME"] = realHome;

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

const systemctlCalls = () =>
  existsSync(calls)
    ? readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .filter((line) => !line.includes("is-active"))
    : [];

test("the worker is drained when it is active, and restarted whatever else state it is in, a failed one reset first", async () => {
  for (const [state, expected] of [
    ["active", ["--user reload upkeep-worker.service"]],
    [
      "activating",
      [
        "--user reset-failed upkeep-worker.service",
        "--user restart upkeep-worker.service",
      ],
    ],
    [
      "failed",
      [
        "--user reset-failed upkeep-worker.service",
        "--user restart upkeep-worker.service",
      ],
    ],
    [
      "inactive",
      [
        "--user reset-failed upkeep-worker.service",
        "--user restart upkeep-worker.service",
      ],
    ],
  ] as const) {
    rmSync(calls, { force: true });
    writeFileSync(active, `${state}\n`);

    await restartWorker();

    expect(systemctlCalls()).toEqual(expected);
  }
});

const swapped = (name: string, protocol = 16) => {
  const folder = `0.0.0.r1.g${name}-swap`;

  mkdirSync(`${paths.dir}/${folder}`, { recursive: true });
  writeFileSync(
    paths.binary(folder),
    `#!/bin/sh\necho '${machines(folder)}'\n`,
    { mode: 0o755 },
  );

  return {
    commit: name.padEnd(40, "0"),
    version: folder,
    folder,
    protocol,
  };
};

const rolling = async (
  options: { keepCurrent: boolean; allowProtocol?: boolean },
  previousProtocol = 16,
) => {
  const failed = swapped("bbbbbbb");
  const before = swapped("aaaaaaa", previousProtocol);

  writeFileSync(active, "active\n");
  apply({
    ...failed,
    gitDir: "/repo/.git",
    swappedAt: "2026-12-19T22:00:00.000Z",
    previous: before,
  });
  served = { version: before.version, protocol: 16 };

  return {
    failed,
    before,
    done: await rollbackHolding({
      toPackage: false,
      force: true,
      allowProtocol: false,
      reason: "test",
      ...options,
    }),
  };
};

test("rolling back a swap that didn't come up goes to the build before it and never keeps the failed one to return to", async () => {
  const { before, failed } = await rolling({ keepCurrent: false });

  expect(readState()?.version).toBe(before.version);
  expect(readState()?.previous).toBeUndefined();
  expect(existsSync(paths.binary(failed.folder))).toBe(false);
});

test("a rollback by hand keeps the build it left, so a second rollback returns to it", async () => {
  const { before, failed } = await rolling({ keepCurrent: true });

  expect(readState()?.version).toBe(before.version);
  expect(readState()?.previous?.version).toBe(failed.version);
  expect(existsSync(paths.binary(failed.folder))).toBe(true);
});

test("a rollback to a build on another protocol than the live server's is refused, unless it's accepted", async () => {
  await expect(rolling({ keepCurrent: true }, 15)).rejects.toThrow(
    "protocol 15",
  );
  expect(readState()?.version).toBe("0.0.0.r1.gbbbbbbb-swap");

  const accepted = await rolling(
    { keepCurrent: true, allowProtocol: true },
    15,
  );

  expect(accepted.done.to).toBe(accepted.before.version);
});
