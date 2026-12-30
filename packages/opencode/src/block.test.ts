/**
 * The block itself, started by bwrap over a made-up home, and what it keeps
 * apart from the user's own.
 */
import { expect, test } from "bun:test";
/* oxlint-disable timmo-effect/prefer-platform-services -- the test lays out a home on disk for bwrap to look at */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { bwrapOptions } from "./block";
import { make, withoutLogin, writeRefusal } from "./login";

const home = join(import.meta.dir, "..", "node_modules", ".cache", "block");
const marker = join(home, "no-github-login");
const env = { HOME: home };

rmSync(home, { recursive: true, force: true });

mkdirSync(marker, { recursive: true });

// Not where user namespaces are off, as on some CI runners
const canStart =
  existsSync("/usr/bin/bwrap") &&
  Bun.spawnSync(["/usr/bin/bwrap", "--dev-bind", "/", "/", "true"]).success;

test.skipIf(!canStart)(
  "the block's `/` is the user's and read-only, with a folder for TEMP alone",
  () => {
    const script = [
      "stat -c %u /",
      "touch /made 2>/dev/null || echo read-only",
      'stat -c "%a %u" "$TEMP"',
      'touch "$TEMP/made" && echo written',
      'echo "$TMPDIR"',
      'echo "$HUTCH_HOME"',
    ].join("\n");

    const out = Bun.spawnSync(
      ["/usr/bin/bwrap", ...bwrapOptions(marker, env), "/bin/sh", "-c", script],
      { env: { PATH: "/usr/bin", TMPDIR: "/tmp" } },
    );

    const user = `${process.getuid?.()}`;

    expect(out.stderr.toString()).toBe("");
    expect(out.stdout.toString().trim().split("\n")).toEqual([
      user,
      "read-only",
      `700 ${user}`,
      "written",
      "/tmp",
      `${home}/.cache/upkeep/run-cache/hutch`,
    ]);
  },
);

test("nothing outside the block reads run-cache, and ~/.hutch is never a run's to write", async () => {
  const hutch = join(home, ".hutch");

  mkdirSync(join(hutch, "releases"), { recursive: true });

  // Even for a session whose folder is in there
  for (const directory of [hutch, join(hutch, "releases")]) {
    const options = bwrapOptions(marker, env, directory).join(" ");

    expect(options.lastIndexOf(`--ro-bind ${hutch} ${hutch}`)).toBeGreaterThan(
      options.lastIndexOf(`--bind ${directory} ${directory}`),
    );

    const login = make<string, string>(
      {
        get: () =>
          Effect.succeed({
            metadata: { upkeep: { run: "run_1" } },
            location: { directory },
          }),
        allow: () => Effect.void,
      },
      marker,
      env,
    );

    const failed = await Effect.runPromise(
      Effect.flip(
        login.beforeTool({
          tool: "write",
          sessionID: "fix",
          input: { path: join(hutch, "releases", "made") },
        }),
      ),
    );

    expect(failed.message).toBe(writeRefusal);
  }

  // What a command runs with when it isn't in the block names neither
  expect(withoutLogin(marker, "true")).not.toMatch(/run-cache|HUTCH_HOME/);
});
