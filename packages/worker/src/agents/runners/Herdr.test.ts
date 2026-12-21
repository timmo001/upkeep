/**
 * Bringing a session to the front, against stand-in `hc` and `herdr-app`
 * programs on `PATH` that log what they're asked and answer from files: a
 * Herdr session's live terminal is focused; failing that, the opencode
 * terminal already holding the session; failing that, a new space running
 * the attach command, here or through hc's name for another machine. A
 * refusal from herdr-app is the failure.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the fixtures need synchronous real files, outside the service under test */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, type Schema } from "effect";
import { layerOf } from "../../runtime/Config.ts";
import * as Herdr from "./Herdr.ts";

const script = `#!/bin/sh
name=$(basename "$0")
echo "$name $*" >> "$FIXTURE/log"
if [ "$name" = herdr-app ]; then
  if [ -f "$FIXTURE/app-fail" ]; then cat "$FIXTURE/app-fail"; exit 1; fi
  echo '{"terminal":"t77"}'
  exit 0
fi
key=$(echo "$*" | tr ' /' '_~')
if [ -f "$FIXTURE/$key" ]; then cat "$FIXTURE/$key"; else echo "not found" >&2; exit 1; fi
`;

let root = "";
let path = "";

const answer = (key: string, body: Schema.Json) =>
  writeFileSync(`${root}/${key}`, JSON.stringify(body));

const calls = () =>
  readFileSync(`${root}/log`, "utf8")
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("hc "));

const focus = (input: Partial<Parameters<Herdr.Terminals["focus"]>[0]> = {}) =>
  Herdr.make(undefined).pipe(
    Effect.flatMap((terminals) =>
      terminals.focus({
        session: "ses_1",
        machine: "station",
        localMachine: "station",
        runner: "headless",
        directory: `${root}/missing/deeper`,
        title: "Fix it",
        ...input,
      }),
    ),
    Effect.provide(Layer.mergeAll(BunServices.layer, layerOf({}))),
    Effect.runPromise,
  );

beforeEach(() => {
  root = mkdtempSync(`${tmpdir()}/herdr-test-`);
  mkdirSync(`${root}/bin`);
  writeFileSync(`${root}/log`, "");

  for (const name of ["hc", "herdr-app"]) {
    writeFileSync(`${root}/bin/${name}`, script);
    chmodSync(`${root}/bin/${name}`, 0o755);
  }

  path = process.env.PATH ?? "";
  process.env.PATH = `${root}/bin:${path}`;
  process.env.FIXTURE = root;
});

afterEach(() => {
  process.env.PATH = path;
  delete process.env.FIXTURE;
  rmSync(root, { recursive: true, force: true });
});

test("a Herdr session's live terminal is focused, and nothing is opened", async () => {
  answer("get_upkeep-ses_1_--json", { address: "t5", state: "live" });

  expect(await focus({ runner: "herdr" })).toEqual({ opened: false });
  expect(calls()).toEqual(['herdr-app do agent.focus {"terminal":"t5"}']);
});

test("a Herdr session whose terminal is gone falls through to the opencode terminal holding it", async () => {
  answer("ls_--json", {
    terminals: [
      { address: "t8", agent: "zsh", state: "live" },
      { address: "t9", agent: "opencode", state: "live" },
    ],
  });
  answer("get_t9_--json", {
    address: "t9",
    state: "live",
    records: { ses_1: { app: "opencode" } },
  });

  expect(await focus({ runner: "herdr" })).toEqual({ opened: false });
  expect(calls()).toEqual(['herdr-app do agent.focus {"terminal":"t9"}']);
});

test("a session with no terminal opens a space named for it, in the nearest folder that exists, running the attach command", async () => {
  answer("ls_--json", { terminals: [] });

  expect(await focus()).toEqual({ opened: true });

  expect(calls()).toEqual([
    `herdr-app do space.new ${JSON.stringify({
      name: "Fix it",
      folder: root,
      machine: "",
      focus: true,
      argv: ["opencode2", "--session", "ses_1"],
    })}`,
  ]);
});

test("a session on another machine is reached through hc's name for it, in its own folder", async () => {
  answer("machine_ls_--json", {
    machines: [{ name: "Laptop", host: "omarchy-xps", state: "connected" }],
  });
  answer("ls_--json", {
    terminals: [{ address: "t1", agent: "opencode", state: "live" }],
  });
  answer("get_t1_--json", {
    address: "t1",
    state: "live",
    records: { ses_1: {} },
  });

  expect(await focus({ machine: "laptop", directory: "/remote/dir" })).toEqual({
    opened: true,
  });

  // The local t1 isn't the laptop's, so it's a new space there
  expect(calls()).toEqual([
    `herdr-app do space.new ${JSON.stringify({
      name: "Fix it",
      folder: "/remote/dir",
      machine: "Laptop",
      focus: true,
      argv: ["opencode2", "--session", "ses_1"],
    })}`,
  ]);

  answer("ls_--json", {
    terminals: [{ address: "Laptop/t4", agent: "opencode", state: "live" }],
  });
  answer("get_Laptop~t4_--json", {
    address: "Laptop/t4",
    state: "live",
    records: { ses_1: {} },
  });

  expect(await focus({ machine: "laptop", directory: "/remote/dir" })).toEqual({
    opened: false,
  });

  expect(calls().at(-1)).toBe(
    'herdr-app do agent.focus {"terminal":"Laptop/t4"}',
  );
});

test("a machine hc doesn't know, and a refusal from herdr-app, fail with their message", async () => {
  answer("machine_ls_--json", { machines: [] });

  const unknown = await focus({ machine: "laptop" }).catch(String);

  expect(unknown).toContain("hc has no machine for laptop");

  answer("ls_--json", { terminals: [] });
  writeFileSync(`${root}/app-fail`, '{"error":"No Herdr window is open"}');

  expect(await focus().catch(String)).toContain("No Herdr window is open");
});
