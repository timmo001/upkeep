/**
 * The panel's read of a session from the binary: whatever goes wrong with the
 * binary (missing, a non-zero exit, output that isn't JSON) is an unknown
 * session, never a rejection, and a known one comes back with its owner.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the tests stand in for the binary with a script on disk */
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "./known";

const folders: Array<string> = [];
const bin = process.env.UPKEEP_BIN;

const script = (body: string) => {
  const folder = mkdtempSync(join(tmpdir(), "upkeep-known-"));
  const file = join(folder, "upkeep");

  folders.push(folder);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);

  return file;
};

afterEach(() => {
  if (bin === undefined) delete process.env.UPKEEP_BIN;
  else process.env.UPKEEP_BIN = bin;

  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

test("a binary that isn't there is an unknown session, not a rejection", async () => {
  process.env.UPKEEP_BIN = join(tmpdir(), "upkeep-no-such-binary");

  expect(await load("ses_1")).toBeUndefined();
});

test("a non-zero exit is an unknown session", async () => {
  process.env.UPKEEP_BIN = script("exit 1");

  expect(await load("ses_1")).toBeUndefined();
});

test("output that isn't JSON is an unknown session", async () => {
  process.env.UPKEEP_BIN = script("echo 'not json'");

  expect(await load("ses_1")).toBeUndefined();
});

test("a session id goes to the binary on standard input, not in its arguments", async () => {
  process.env.UPKEEP_BIN = script(
    `[ "$3" = "--json" ] && [ "$4" = "-" ] && [ "$#" = 4 ] && grep -q ses_1 && echo '{"role":"worker","owner":{"coordinator":"upkeep"}}'`,
  );

  expect(await load("ses_1")).toEqual({
    role: "worker",
    owner: { coordinator: "upkeep" },
    chain: [],
  });
});

test("a session the server knows comes back with its owner", async () => {
  process.env.UPKEEP_BIN = script(
    `echo '{"role":"coordinator","owner":{"coordinator":"upkeep","work":"wrk_1"}}'`,
  );

  expect(await load("ses_1")).toEqual({
    role: "coordinator",
    owner: { coordinator: "upkeep", work: "wrk_1" },
    chain: [],
  });
});
