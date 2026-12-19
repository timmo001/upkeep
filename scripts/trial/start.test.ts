/**
 * Properties of the trial's start: it refuses each live setting on its own,
 * naming it and starting nothing, and whatever its environment says, what it
 * gives the server always holds every output. Run through the real script, so
 * a refusal is the script's own exit and output. The last tests run against a
 * real server from the CLI's source: the outputs-held check fails when
 * `UPKEEP_HOLD` is false and passes when it's true (Try it holds either way, so
 * it can't be the check), and every push subscription the backup brought is
 * removed.
 */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  alive,
  caller,
  field,
  healthy,
  liveKeys,
  parseConfig,
  plan,
  refusals,
  serverEnv,
} from "./kit.ts";
import { clearSubscriptions, issueToken, outputsHeld } from "./start.ts";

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

const cliEntry = new URL("../../packages/cli/src/index.ts", import.meta.url)
  .pathname;

const automation = [
  "---",
  "id: selftest",
  "title: Selftest",
  "description: Proves the trial's start",
  "coordinator: upkeep",
  "enabled: true",
  "when: any-time",
  "coalesce: none",
  "triggers:",
  "  - by-hand: {}",
  "steps:",
  "  - noop: {}",
  "---",
  "",
  "A test's.",
  "",
].join("\n");

/** A free local port, found by asking for one. */
const freePort = () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = server.port;

  void server.stop();

  return port;
};

/** The real server, from the CLI's source, with `UPKEEP_HOLD` as given, on its own folders. */
const serverWith = async (hold: boolean) => {
  const root = mkdtempSync(join(tmpdir(), "upkeep-trial-server-"));

  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(root, "wiki", "automations"), { recursive: true });
  writeFileSync(join(root, "wiki", "automations", "selftest.md"), automation);

  const trial = parseConfig({
    port: freePort(),
    stateDir: join(root, "state"),
    wikiDir: join(root, "wiki"),
    machine: "trial-machine",
    upkeep: ["bun", cliEntry],
    liveEventCount: ["true"],
    import: ["true"],
    backup: join(root, "backup"),
    events: join(root, "events.jsonl"),
    tryIt: "selftest",
  });

  const env = { ...serverEnv(trial, process.env), UPKEEP_HOLD: String(hold) };

  const child = Bun.spawn(["bun", cliEntry, "serve"], {
    env,
    stdout: "ignore",
    stderr: "ignore",
  });

  for (let tries = 0; tries < 100 && !(await healthy(trial)); tries++) {
    if (!alive(child.pid)) throw new Error("The test server stopped");

    await Bun.sleep(300);
  }

  for (const scope of ["cli", "dashboard"] as const)
    expect(await issueToken(trial, env, scope)).toBeUndefined();

  return {
    trial,
    cli: caller(trial),
    dashboard: caller(trial, "dashboard"),
    stop: async () => {
      child.kill();
      await child.exited;
    },
  };
};

test("a run queued by hand is held under UPKEEP_HOLD=true, and not queued for good", async () => {
  const server = await serverWith(true);

  try {
    expect(await outputsHeld(server.cli, "selftest")).toBe(true);

    // It was cancelled, so the trial starts with nothing queued
    expect(await server.cli("runs", "list", {})).toEqual([]);
  } finally {
    await server.stop();
  }
}, 90_000);

test("the outputs-held check fails under UPKEEP_HOLD=false, where Try it alone would still say held", async () => {
  const server = await serverWith(false);

  try {
    expect(await outputsHeld(server.cli, "selftest")).toBe(false);
    expect(await server.cli("runs", "list", {})).toEqual([]);

    const tryIt = await server.cli("automations", "tryIt", {
      automation: "selftest",
    });

    expect(field(field(tryIt, "run"), "hold")).toBe(true);
  } finally {
    await server.stop();
  }
}, 90_000);

test("every push subscription the backup brought is removed, and none are left", async () => {
  const server = await serverWith(true);

  try {
    for (const label of ["phone", "tablet", "laptop"])
      await server.dashboard("notifier", "subscribe", {
        endpoint: `https://push.example.com/${label}`,
        keys: { p256dh: "BNcR", auth: "c2VjcmV0" },
        label,
      });

    expect(await server.cli("notifier", "subscriptions")).toHaveLength(3);
    expect(await clearSubscriptions(server.cli, server.dashboard)).toBe(0);
    expect(await server.cli("notifier", "subscriptions")).toEqual([]);

    // With none to remove it's still 0
    expect(await clearSubscriptions(server.cli, server.dashboard)).toBe(0);
  } finally {
    await server.stop();
  }
}, 90_000);

test("the cli token can't remove a subscription, so the dashboard's is what clears them", async () => {
  const server = await serverWith(true);

  try {
    await server.dashboard("notifier", "subscribe", {
      endpoint: "https://push.example.com/phone",
      keys: { p256dh: "BNcR", auth: "c2VjcmV0" },
      label: "phone",
    });

    await expect(clearSubscriptions(server.cli, server.cli)).rejects.toThrow();
    expect(await server.cli("notifier", "subscriptions")).toHaveLength(1);
  } finally {
    await server.stop();
  }
}, 90_000);
