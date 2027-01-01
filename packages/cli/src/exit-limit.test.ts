/**
 * `upkeep worker` run as a process whose scope never closes still leaves, with
 * the code its service reads, on each way it is told to go.
 */
import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const never = 60_000;

const leaves = async (
  signals: ReadonlyArray<NodeJS.Signals>,
  limits: readonly [stop: number, first: number, second: number],
) => {
  const home = await mkdtemp(join(tmpdir(), "upkeep-exit-limit-"));
  const config = join(home, "worker.json");

  await writeFile(config, JSON.stringify({ tools: [] }));

  const worker = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "exit-limit.fixture.ts"),
      "worker",
      // Nothing listens there: a drain needs no server
      "--server",
      "http://127.0.0.1:1",
      "--machine",
      "test",
      "--config",
      config,
    ],
    {
      env: {
        PATH: process.env["PATH"],
        HOME: home,
        XDG_CACHE_HOME: join(home, "cache"),
        XDG_CONFIG_HOME: join(home, "config"),
        XDG_DATA_HOME: join(home, "data"),
        XDG_RUNTIME_DIR: home,
        XDG_STATE_HOME: join(home, "state"),
        UPKEEP_TOKEN: "upk_test",
        TEST_LIMITS: limits.join(","),
      },
      stdout: "pipe",
      stderr: "pipe",
      // So a worker that never leaves fails the test and doesn't outlive it.
      // Starting one takes seconds on a loaded machine
      timeout: 60_000,
      killSignal: "SIGKILL",
    },
  );

  try {
    const decoder = new TextDecoder();
    let out = "";

    for await (const chunk of worker.stdout) {
      out += decoder.decode(chunk);

      if (out.includes("listening")) break;
    }

    for (const signal of signals) {
      worker.kill(signal);
      // Two of one signal sent together arrive as one
      await Bun.sleep(200);
    }

    const code = await worker.exited;

    return { code, said: await new Response(worker.stderr).text() };
  } finally {
    worker.kill("SIGKILL");
    await rm(home, { recursive: true, force: true });
  }
};

test("a drain that ends and then can't close leaves with 75", async () => {
  const { code, said } = await leaves(["SIGHUP"], [500, never, never]);

  expect(said).toContain("after its drain ended");
  expect(code).toBe(75);
}, 90_000);

test("a stop that can't close leaves with 130", async () => {
  const { code, said } = await leaves(["SIGTERM"], [500, never, never]);

  expect(said).toContain("after SIGTERM");
  expect(code).toBe(130);
}, 90_000);

// The drain's own end arms no limit here, as when the drain itself hangs
test("a second SIGHUP limits the exit on its own", async () => {
  const { code, said } = await leaves(
    ["SIGHUP", "SIGHUP"],
    [never, never, 500],
  );

  expect(said).toContain("after its second SIGHUP");
  expect(code).toBe(75);
}, 90_000);
