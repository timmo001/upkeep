/**
 * Properties of the trial's start: it refuses each live setting on its own,
 * naming it and starting nothing, and whatever its environment says, what it
 * gives the server always holds every output. Run through the real script, so
 * a refusal is the script's own exit and output.
 */
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveKeys, parseConfig, plan, refusals, serverEnv } from "./kit.ts";

const folder = mkdtempSync(join(tmpdir(), "upkeep-trial-test-"));

const config = parseConfig({
  port: 7999,
  stateDir: join(folder, "state"),
  wikiDir: join(folder, "wiki"),
  machine: "trial-machine",
  liveEventCount: ["true"],
  import: ["true"],
  backup: join(folder, "backup"),
  events: join(folder, "events.jsonl"),
  tryIt: "sync",
});

const configPath = join(folder, "config.json");

writeFileSync(
  configPath,
  JSON.stringify({ ...config, import: config.importCommand }),
);

const startScript = new URL("./start.ts", import.meta.url).pathname;

const start = async (extra: Readonly<Record<string, string>>) => {
  const child = Bun.spawn(["bun", startScript], {
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: process.env["HOME"] ?? "",
      UPKEEP_TRIAL_CONFIG: configPath,
      ...extra,
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  return {
    code: await child.exited,
    out: await new Response(child.stdout).text(),
  };
};

for (const key of liveKeys)
  test(`start refuses ${key} on its own, names it and starts nothing`, async () => {
    const ran = await start({ [key]: "x" });

    expect(ran.code).toBe(1);
    expect(ran.out).toContain(key);
    expect(ran.out).toContain("Refusing to start");

    // Nothing was made: no state folder, so no server, token or import
    expect(existsSync(config.stateDir)).toBe(false);
  });

for (const key of [
  "TRIAGE_TOKEN",
  "UPKEEP_GITHUB_WEBHOOK_SECRET",
  "UPKEEP_PUSH_PRIVATE_KEY",
  "VAPID_PRIVATE_KEY",
])
  test(`start refuses ${key}, a live setting of a shape it knows`, async () => {
    const ran = await start({ [key]: "x" });

    expect(ran.code).toBe(1);
    expect(ran.out).toContain(key);
    expect(existsSync(config.stateDir)).toBe(false);
  });

test("start names every live setting it finds, not only the first", async () => {
  const ran = await start({
    UPKEEP_EVENTS_QUEUE_TOKEN: "x",
    UPKEEP_GITHUB_APP_ID: "1",
  });

  expect(ran.out).toContain("UPKEEP_EVENTS_QUEUE_TOKEN");
  expect(ran.out).toContain("UPKEEP_GITHUB_APP_ID");
});

test("a clean environment is allowed, and its server is always held", () => {
  const clean = {
    PATH: "/usr/bin",
    HOME: "/tmp/trial-home",
    UPKEEP_ZONE: "UTC",
  };

  expect(refusals(clean)).toEqual([]);

  for (const ambient of [{}, { UPKEEP_HOLD: "false" }, { UPKEEP_HOLD: "" }]) {
    const planned = plan(config, { ...clean, ...ambient });

    expect(planned.ok).toBe(true);
    expect(planned.ok && planned.env["UPKEEP_HOLD"]).toBe("true");
  }
});

test("the server gets its own folders, port and name, and none of the ambient environment's other settings", () => {
  const env = serverEnv(config, {
    PATH: "/usr/bin",
    HOME: "/tmp/trial-home",
    UPKEEP_STATE_DIR: "/live/state",
    UPKEEP_PORT: "7272",
    UPKEEP_SERVER: "https://live.example.com",
    UPKEEP_TOKEN: "live",
  });

  expect(env["UPKEEP_STATE_DIR"]).toBe(config.stateDir);
  expect(env["UPKEEP_WIKI_DIR"]).toBe(config.wikiDir);
  expect(env["UPKEEP_PORT"]).toBe("7999");
  expect(env["UPKEEP_MACHINE"]).toBe("trial-machine");
  expect(env["UPKEEP_HOLD"]).toBe("true");
  expect(env["UPKEEP_SERVER"]).toBeUndefined();
  expect(env["UPKEEP_TOKEN"]).toBeUndefined();
});

test("a plan with a live key is refused whatever else is set", () => {
  for (const key of liveKeys) {
    const planned = plan(config, { PATH: "/usr/bin", [key]: "x" });

    expect(planned).toEqual({ ok: false, refused: [key] });
  }
});
