/**
 * A repository's code through the real `Git.code`, started by bwrap over a
 * made-up home: what it can't read, when it runs outside, and what's ended.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the test lays out a home on disk for bwrap to look at */
import { createHash } from "node:crypto";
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
  isClean,
  markClean,
  rootOf,
} from "./block.ts";
import * as Git from "./Git.ts";

const starts =
  existsSync("/usr/bin/bwrap") &&
  Bun.spawnSync(["/usr/bin/bwrap", "--dev-bind", "/", "/", "true"]).success;

// Ubuntu, and so CI, can start bwrap but refuse a mount made by what's inside it
const mountsInside =
  starts &&
  Bun.spawnSync([
    "/usr/bin/bwrap",
    "--dev-bind",
    "/",
    "/",
    "sh",
    "-c",
    "unshare -Ur -m mount -t tmpfs tmpfs /tmp",
  ]).success;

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

const code = (script: string, cwd = folder) =>
  Effect.gen(function* () {
    const git = yield* Git.make;

    return yield* git.code("sh", ["-c", script], { cwd });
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

    try {
      await Bun.sleep(100);

      expect(holding([folder]).map((each) => each.name)).toContain("sleep");

      await Effect.runPromise(endLeftovers([folder]));

      expect(running("61.5")).toEqual([]);
      expect(running("62.5")).toHaveLength(1);
    } finally {
      own.kill();
    }
  },
);

/** A worktree of its own under the test's root. */
const worktree = (name: string) => {
  const path = `${root}/${name}`;

  mkdirSync(path, { recursive: true });
  writeFileSync(`${path}/.git`, "gitdir: /nowhere");

  return path;
};

test.skipIf(!mountsInside)(
  "a leftover with a mount of its own making isn't taken for the worker's block",
  async () => {
    const marker = `${root}/marker`;
    // What used to mark the worker's blocks
    const spoofed = `${home}/.cache/upkeep/worker-block`;
    const own = worktree("spoofed");

    mkdirSync(marker, { recursive: true });
    mkdirSync(spoofed, { recursive: true });

    Bun.spawnSync([
      "/usr/bin/bwrap",
      ...bwrapOptions(marker, process.env, own),
      "sh",
      "-c",
      `setsid unshare -Ur -m sh -c 'mount -t tmpfs tmpfs "$1" && exec sleep 64.5' sh "${spoofed}" >/dev/null 2>&1 &`,
    ]);

    try {
      // It mounts before it sleeps, which a busy machine takes a while over
      for (let waited = 0; waited < 20 && !running("64.5").length; waited++)
        await Bun.sleep(100);

      expect(running("64.5")).toHaveLength(1);

      await Effect.runPromise(endLeftovers([own]));

      expect(running("64.5")).toEqual([]);
    } finally {
      for (const pid of running("64.5")) process.kill(Number(pid), "SIGKILL");
    }
  },
);

test.skipIf(!starts)(
  "the worker's blocks leave each other alone, in one worktree or two",
  async () => {
    const shared = worktree("shared");
    const other = worktree("another");

    const [first, elsewhere, second] = await Effect.runPromise(
      Effect.all(
        [
          code("sleep 2; echo first", shared),
          code("sleep 2; echo elsewhere", other),
          // Ends what's left in the folder while the first still runs there
          Effect.promise(() => Bun.sleep(500)).pipe(
            Effect.andThen(code("echo second", shared)),
          ),
        ],
        { concurrency: "unbounded" },
      ),
    );

    expect(first.stdout.trim()).toBe("first");
    expect(elsewhere.stdout.trim()).toBe("elsewhere");
    expect(second.stdout.trim()).toBe("second");
  },
);

test.skipIf(!starts)("a run can't mark a folder clean", async () => {
  // Outside the home, where what's beside a folder can be written
  const own = worktree("forged");
  const marks = `${home}/.cache/upkeep/clean`;
  const name = createHash("sha256").update(own).digest("hex");

  markClean(worktree("marked"), "a nightly update");
  await Effect.runPromise(
    code(
      `echo fake > "${own}.upkeep-clean"; echo fake > "${marks}/${name}"`,
      own,
    ),
  );

  expect(existsSync(`${marks}/${name}`)).toBe(false);
  expect((await Effect.runPromise(code(read, own))).stdout).not.toContain(
    login,
  );
});

test("nothing counts as clean where a run could write the marks", () => {
  const own = worktree("unsealed");

  // Caches outside the home, which not every block is told of
  process.env["XDG_CACHE_HOME"] = `${root}/cache`;

  try {
    markClean(own, "a nightly update");

    expect(isClean(own)).toBe(false);
  } finally {
    process.env["XDG_CACHE_HOME"] = names.XDG_CACHE_HOME;
  }

  markClean(own, "a nightly update");

  expect(isClean(own)).toBe(true);
});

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
