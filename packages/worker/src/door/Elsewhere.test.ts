/**
 * `runningElsewhere` against real processes: one started the way Plannotator's
 * Resume starts OpenCode, one on a shared server with a watch list, and one
 * `opencode` in a terminal naming a session in its arguments.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the test starts real processes and writes a real file, which is what it reads back */
import { afterAll, expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runningElsewhere } from "./Elsewhere.ts";

const children: Array<ReturnType<typeof Bun.spawn>> = [];

afterAll(() => {
  for (const child of children) child.kill();
});

const idle = (
  env: Record<string, string>,
  command = ["sleep", "30"],
  argv0?: string,
) => {
  const child = Bun.spawn(command, {
    env: { ...process.env, ...env },
    stdout: "ignore",
    stderr: "ignore",
    ...(argv0 !== undefined && { argv0 }),
  });

  children.push(child);
};

test("a session Plannotator's Resume, its shared server's watch list or a terminal's opencode runs is found, and nothing else", async () => {
  const dir = mkdtempSync(join(tmpdir(), "upkeep-elsewhere-"));
  const list = join(dir, "watch.json");

  writeFileSync(
    list,
    JSON.stringify({
      sessions: ["ses_shared"],
      launches: {
        ses_launched: { launch: "lch_live" },
        ses_ended_launch: { launch: "lch_ended" },
      },
    }),
  );

  idle({ PLANNOTATOR_INBOX_LAUNCHED_SESSION: "ses_resumed" });
  idle({ PLANNOTATOR_INBOX_LAUNCHED_WATCH: list });

  // `sh` stands in for `opencode`, named as it by its argv[0]
  idle(
    {},
    ["sh", "-c", "sleep 30; true", "_", "--session", "ses_terminal"],
    "opencode",
  );

  // Not opencode, only mentioning it: its name sits in an argument
  idle({}, [
    "sh",
    "-c",
    "sleep 30; true",
    "/tmp/opencode/run",
    "--session",
    "ses_mentions",
  ]);
  idle({}, [
    "sh",
    "-c",
    "sleep 30; true",
    "other",
    "--session",
    "ses_other_tool",
  ]);

  // Give the children a moment to exec
  await Bun.sleep(200);

  const found = await Effect.runPromise(
    runningElsewhere(
      new Set([
        "ses_resumed",
        "ses_shared",
        "ses_launched",
        "ses_ended_launch",
        "ses_other_tool",
        "ses_mentions",
        "ses_idle",
        "ses_terminal",
      ]),
      new Set(["lch_live"]),
    ).pipe(Effect.provide(BunServices.layer)),
  );

  expect([...found].toSorted()).toEqual([
    "ses_launched",
    "ses_resumed",
    "ses_shared",
    "ses_terminal",
  ]);
});
