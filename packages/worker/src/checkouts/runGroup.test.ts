/** Runs' commands against the machine's real systemd; skipped where it gives the user no group. */
/* oxlint-disable timmo-effect/prefer-platform-services -- the test looks at the machine's real processes and groups */
import { BunServices } from "@effect/platform-bun";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { RunId } from "@upkeep/api/ids";
import { Effect, Fiber } from "effect";
import { claimedRun, makeCurrent } from "../runtime/fixtures.ts";
import { CurrentRun } from "../runtime/Steps.ts";
import { markClean } from "./block.ts";
import * as Git from "./Git.ts";
import { endRunGroups } from "./runGroup.ts";

const groups =
  Bun.which("systemd-run") !== null &&
  Bun.spawnSync(["systemd-run", "--user", "--scope", "--quiet", "true"])
    .success;

const root = realpathSync(mkdtempSync(`${tmpdir()}/upkeep-group-`));
const folder = `${root}/worktree`;
const names = { HOME: `${root}/home`, XDG_CACHE_HOME: `${root}/home/.cache` };

// A worktree an agent has been in, so its code runs in the block
const dirty = `${root}/dirty`;

const blocks =
  groups &&
  Bun.spawnSync(["/usr/bin/bwrap", "--dev-bind", "/", "/", "true"]).success;

const before = Object.fromEntries(
  Object.keys(names).map((name) => [name, process.env[name]]),
);

beforeAll(() => {
  for (const each of [folder, dirty]) {
    mkdirSync(each, { recursive: true });
    writeFileSync(`${each}/.git`, "gitdir: /nowhere");
  }

  mkdirSync(names.HOME, { recursive: true });
  Object.assign(process.env, names);
  // Outside the block, where nothing but the group holds what a command starts
  markClean(folder, "a nightly update");
});

afterAll(() => {
  for (const [name, value] of Object.entries(before))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;

  rmSync(root, { recursive: true, force: true });
});

const own = () => readFileSync("/proc/self/cgroup", "utf8").trim();

const script = 'cat /proc/self/cgroup; echo "$MARK $(pwd)"; exit 3';

const ran = (how: "code" | "exec", env: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const git = yield* Git.make;

    return yield* git[how]("sh", ["-c", script], {
      cwd: folder,
      env: { MARK: "kept", ...env },
    });
  }).pipe(Effect.provide(BunServices.layer));

const inRun = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.provideService(
      CurrentRun,
      makeCurrent(claimedRun({ id: "run_group", leaseUntil: 1 }), "noop"),
    ),
  );

test.skipIf(!groups)(
  "a run's command for a repository gets a group in the agents' slice, and otherwise behaves as it did",
  async () => {
    const out = await Effect.runPromise(inRun(ran("code")));

    expect(out.stdout).toMatch(
      /\/app-agents\.slice\/upkeep-run-run_group-\w+\.scope\n/,
    );
    expect(out.stdout).toEndWith(`kept ${folder}\n`);
    expect(out).toMatchObject({ stderr: "", exitCode: 3 });
  },
  30_000,
);

test.skipIf(!groups)(
  "a plain command, one outside a run and one no group can be made for stay where the worker is",
  async () => {
    const stays = `${own()}\nkept ${folder}\n`;

    for (const each of [
      inRun(ran("exec")),
      ran("code"),
      inRun(
        ran("code", {
          XDG_RUNTIME_DIR: "/nowhere",
          DBUS_SESSION_BUS_ADDRESS: "unix:path=/nowhere",
        }),
      ),
    ])
      expect(await Effect.runPromise(each)).toMatchObject({
        stdout: stays,
        exitCode: 3,
      });
  },
  30_000,
);

test.skipIf(!blocks)(
  "a block in a group is still known as the worker's own, so the next command's sweep leaves it",
  async () => {
    const code = (script: string) =>
      inRun(
        Effect.gen(function* () {
          const git = yield* Git.make;

          return yield* git.code("sh", ["-c", script], { cwd: dirty });
        }).pipe(Effect.provide(BunServices.layer)),
      );

    const first = Effect.runFork(
      code("touch started; while [ ! -e done ]; do sleep 0.1; done"),
    );

    while (!existsSync(`${dirty}/started`)) await Bun.sleep(50);

    // Before it runs, whatever else is left in the folder is ended
    await Effect.runPromise(code("touch done"));

    expect(await Effect.runPromise(Fiber.join(first))).toMatchObject({
      exitCode: 0,
    });
  },
  30_000,
);

test.skipIf(!groups)(
  "what a command that went well leaves running lasts until its run ends",
  async () => {
    const left = () =>
      Bun.spawnSync(["pgrep", "-fx", "sleep 65.71"]).stdout.toString();

    await Effect.runPromise(
      inRun(
        Effect.gen(function* () {
          const git = yield* Git.make;

          return yield* git.code(
            "sh",
            ["-c", "setsid sleep 65.71 >/dev/null 2>&1 </dev/null &"],
            { cwd: folder },
          );
        }).pipe(Effect.provide(BunServices.layer)),
      ),
    );

    // A later step may use it
    expect(left().trim().split("\n")).toHaveLength(1);

    await Effect.runPromise(endRunGroups(RunId.make("run_group")));

    expect(left()).toBe("");
  },
  30_000,
);

test.skipIf(!groups)(
  "stopping a run ends what its command started, even out of its process group",
  async () => {
    const started = `${folder}/started`;

    const fiber = Effect.runFork(
      inRun(
        Effect.gen(function* () {
          const git = yield* Git.make;

          return yield* git.code(
            "sh",
            ["-c", "setsid sleep 63.71 & touch started; sleep 64.71"],
            { cwd: folder },
          );
        }).pipe(Effect.provide(BunServices.layer)),
      ),
    );

    while (!existsSync(started)) await Bun.sleep(50);

    const left = () =>
      Bun.spawnSync(["pgrep", "-fx", "sleep 6[34].71"]).stdout.toString();

    expect(left().trim().split("\n")).toHaveLength(2);

    await Effect.runPromise(Fiber.interrupt(fiber));

    expect(left()).toBe("");
  },
  30_000,
);
