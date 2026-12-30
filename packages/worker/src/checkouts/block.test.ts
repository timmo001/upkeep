/**
 * A repository's code through the real `Git.code`, started by bwrap over a
 * made-up home: what it can't read, when it runs outside, and what's ended.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the test lays out a home on disk for bwrap to look at */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { BunServices } from "@effect/platform-bun";
import { bwrapOptions } from "@upkeep/opencode/block";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Effect } from "effect";
import {
  agentEntered,
  endLeftovers,
  holding,
  insideNote,
  markClean,
  rootOf,
} from "./block.ts";
import * as Git from "./Git.ts";

const starts =
  existsSync("/usr/bin/bwrap") &&
  Bun.spawnSync(["/usr/bin/bwrap", "--dev-bind", "/", "/", "true"]).success;

const root = realpathSync(mkdtempSync(`${tmpdir()}/upkeep-block-`));
const home = `${root}/home`;
const folder = `${root}/worktree`;
const login = "made-up-login";

const names = {
  HOME: home,
  XDG_CACHE_HOME: `${home}/.cache`,
  XDG_CONFIG_HOME: `${home}/.config`,
  SSH_AUTH_SOCK: `${root}/agent.sock`,
  GH_TOKEN: "made-up-token",
};

const before = Object.fromEntries(
  Object.keys(names).map((name) => [name, process.env[name]]),
);

beforeAll(() => {
  mkdirSync(`${home}/.config/gh`, { recursive: true });
  mkdirSync(`${folder}/sub`, { recursive: true });
  writeFileSync(`${home}/.config/gh/hosts.yml`, login);
  // What makes it a worktree
  writeFileSync(`${folder}/.git`, "gitdir: /nowhere");
  Object.assign(process.env, names);
});

afterAll(() => {
  for (const [name, value] of Object.entries(before))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;

  rmSync(root, { recursive: true, force: true });
});

const code = (script: string) =>
  Effect.gen(function* () {
    const git = yield* Git.make;

    return yield* git.code("sh", ["-c", script], { cwd: folder });
  }).pipe(Effect.provide(BunServices.layer));

const read =
  'cat "$HOME/.config/gh/hosts.yml"; echo " token=$GH_TOKEN sock=$SSH_AUTH_SOCK"';

test.skipIf(!starts)(
  "a repository's code runs inside, but in a clean folder until an agent is in it",
  async () => {
    const inside = await Effect.runPromise(code(`${read}; exit 3`));

    expect(inside.exitCode).toBe(3);
    expect(inside.stdout).toContain("token= sock=");
    expect(inside.stdout).not.toContain(login);
    expect(inside.stderr).toContain(insideNote);

    markClean(folder, "a nightly update");

    const outside = await Effect.runPromise(code(read));

    expect(outside.stdout).toContain(login);

    agentEntered(`${folder}/sub`);

    const after = await Effect.runPromise(code(read));

    expect(after.stdout).not.toContain(login);
  },
);

test("an agent can't make a folder inside its own count as clean", () => {
  mkdirSync(`${folder}/sub/own`, { recursive: true });
  writeFileSync(`${folder}/sub/own/.git`, "gitdir: /nowhere");

  expect(rootOf(`${folder}/sub/own`)).toBe(folder);
});

const running = (argument: string) =>
  readdirSync("/proc").filter((pid) => {
    try {
      return (
        /^\d+$/.test(pid) &&
        readFileSync(`/proc/${pid}/cmdline`, "utf8").endsWith(
          `sleep\0${argument}\0`,
        )
      );
    } catch {
      return false;
    }
  });

test.skipIf(!starts)(
  "what a run's command left running ends before the folder is used, and nothing else",
  async () => {
    const marker = `${root}/marker`;

    mkdirSync(marker, { recursive: true });

    // As a run's shell starts it: the block, with no processes of its own
    Bun.spawnSync([
      "/usr/bin/bwrap",
      ...bwrapOptions(marker, process.env, folder),
      "sh",
      "-c",
      "setsid sleep 61.5 >/dev/null 2>&1 &",
    ]);

    // The user's own, in the same folder
    const own = Bun.spawn(["sleep", "62.5"], { cwd: folder });
    const none = `${root}/no-marker`;

    try {
      await Bun.sleep(100);

      expect(holding([folder], none).map((each) => each.name)).toContain(
        "sleep",
      );

      await Effect.runPromise(endLeftovers([folder]));

      expect(running("61.5")).toEqual([]);
      expect(running("62.5")).toHaveLength(1);
    } finally {
      own.kill();
    }
  },
);

test.skipIf(!starts)(
  "a command that's stopped leaves nothing running",
  async () => {
    await Effect.runPromise(
      code("setsid sleep 63.5 & sleep 30").pipe(
        Effect.timeoutOption("1 second"),
      ),
    );
    await Bun.sleep(200);

    expect(running("63.5")).toEqual([]);
  },
);
