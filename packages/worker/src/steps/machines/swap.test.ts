/**
 * The first-party stage's hand-back from a swapped build, against a real git
 * repository and files, with stand-ins for `systemctl` and the package's
 * binary: a package that contains the swapped commit removes the drop-ins, the
 * state and the swapped binaries and restarts the units in order; a package
 * that doesn't, or a machine with no swap, leaves everything as it was.
 */
import { BunServices } from "@effect/platform-bun";
import {
  encodeState,
  swapPaths,
  swapVersion,
  unitNames,
} from "@upkeep/api/swap";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { takeSwapLock } from "@upkeep/api/swap-lock";
import { catchUp, commandsFor, keepPluginCurrent } from "./swap.ts";

const git = Effect.fnUntraced(function* (cwd: string, ...args: Array<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          "git",
          [
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.hooksPath=/dev/null",
            "-C",
            cwd,
            ...args,
          ],
          {
            stdin: "ignore",
            extendEnv: true,
            env: {
              GIT_AUTHOR_NAME: "t",
              GIT_AUTHOR_EMAIL: "t@t",
              GIT_COMMITTER_NAME: "t",
              GIT_COMMITTER_EMAIL: "t@t",
            },
          },
        ),
      );

      const [out, , code] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(Stream.runDrain),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );

      if (Number(code) !== 0)
        return yield* Effect.die(`git ${args.join(" ")} exited ${code}`);

      return out.trim();
    }),
  );
});

/** A machine with a swap of the repository's first commit, and a package built from `packageAt`. */
const machine = (
  packageAt: "swapped" | "later" | "earlier",
  checkout: "clean" | "dirty" = "clean",
  published = true,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const repo = `${root}/repo`;

    yield* fs.makeDirectory(repo);
    yield* git(repo, "init", "-q", "-b", "main");
    yield* git(repo, "commit", "-q", "--allow-empty", "-m", "base");
    const base = yield* git(repo, "rev-parse", "HEAD");
    yield* git(repo, "commit", "-q", "--allow-empty", "-m", "swapped");
    const swapped = yield* git(repo, "rev-parse", "HEAD");
    yield* git(repo, "commit", "-q", "--allow-empty", "-m", "later");
    const later = yield* git(repo, "rev-parse", "HEAD");

    // The remote has what was published; a branch build's commits aren't there
    const origin = `${root}/origin.git`;

    yield* git(root, "init", "-q", "--bare", "-b", "main", origin);
    yield* git(repo, "remote", "add", "origin", origin);
    yield* git(
      repo,
      "push",
      "-q",
      "origin",
      published ? "main" : `${base}:refs/heads/main`,
    );

    // The live checkout is behind, as the real one is
    yield* git(repo, "reset", "-q", "--hard", base);

    if (checkout === "dirty") yield* fs.writeFileString(`${repo}/scratch`, "x");
    const home = `${root}/home`;
    const paths = swapPaths(home);
    const version = swapVersion("0.0.0", 2, swapped);
    const installed = { swapped, later, earlier: base }[packageAt];

    yield* fs.makeDirectory(`${paths.dir}/${version}`, { recursive: true });
    yield* fs.writeFileString(paths.binary(version), "swapped binary");

    for (const unit of unitNames) {
      yield* fs.makeDirectory(paths.dropIn(unit).replace(/\/swap\.conf$/, ""), {
        recursive: true,
      });
      yield* fs.writeFileString(paths.dropIn(unit), "[Service]\n");
    }

    yield* fs.writeFileString(
      paths.state,
      encodeState({
        commit: swapped,
        version,
        folder: version,
        protocol: 16,
        gitDir: `${repo}/.git`,
        swappedAt: "2026-12-19T22:00:00.000Z",
      }),
    );

    const calls = `${root}/systemctl.calls`;
    const miseCalls = `${root}/mise.calls`;
    const systemctl = `${root}/systemctl`;
    const mise = `${root}/mise`;
    const pkg = `${root}/package-upkeep`;

    yield* fs.writeFileString(systemctl, `#!/bin/sh\necho "$*" >> ${calls}\n`, {
      mode: 0o755,
    });
    yield* fs.writeFileString(
      mise,
      `#!/bin/sh\necho "$* in $(pwd)" >> ${miseCalls}\n`,
      { mode: 0o755 },
    );
    yield* fs.writeFileString(
      pkg,
      `#!/bin/sh\necho "upkeep v0.0.0.r3.g${installed.slice(0, 7)}"\n`,
      { mode: 0o755 },
    );

    return {
      paths,
      calls,
      miseCalls,
      repo,
      installed,
      base,
      commands: {
        ...commandsFor(home),
        checkout: repo,
        systemctl: [systemctl] as const,
        mise: [mise] as const,
        packageBinary: pkg,
      },
    };
  });

const attempt = (
  packageAt: "swapped" | "later" | "earlier",
  checkout: "clean" | "dirty" = "clean",
  published = true,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const here = yield* machine(packageAt, checkout, published);
    const handed = yield* catchUp(here.commands, "the-machine");
    const plugin = yield* keepPluginCurrent(here.commands);

    const left = {
      state: yield* fs.exists(here.paths.state),
      server: yield* fs.exists(here.paths.dropIn("server")),
      worker: yield* fs.exists(here.paths.dropIn("worker")),
      folders: (yield* fs.readDirectory(here.paths.dir)).filter(
        (name) => !name.startsWith("swap."),
      ),
      calls: (yield* fs.exists(here.calls))
        ? (yield* fs.readFileString(here.calls)).trim().split("\n")
        : [],
      builds: (yield* fs.exists(here.miseCalls))
        ? (yield* fs.readFileString(here.miseCalls)).trim().split("\n")
        : [],
      head: yield* git(here.repo, "rev-parse", "HEAD"),
      log: (yield* fs.exists(here.paths.log))
        ? yield* fs.readFileString(here.paths.log)
        : "",
    };

    return { handed, plugin, left, here };
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer));

test("a package that contains the swapped commit takes over: drop-ins, state and binaries go, the server restarts, then the worker drains", async () => {
  for (const at of ["swapped", "later"] as const) {
    const { handed, left } = await Effect.runPromise(attempt(at));

    expect(handed.verdict._tag).toBe("TakeOver");
    expect(handed.note).toContain("the-machine's swapped build");
    expect(handed.note).toContain("replaced by the package");
    expect(left.state || left.server || left.worker).toBe(false);
    expect(left.folders).toEqual([]);
    expect(left.calls).toEqual([
      "daemon-reload",
      "restart upkeep-server.service",
      "reload upkeep-worker.service",
    ]);
    expect(left.log).toContain('"event":"catch-up"');
  }
}, 30_000);

test("every first-party run fast-forwards a clean live checkout to the package's commit and rebuilds the plugin there", async () => {
  const { plugin, left, here } = await Effect.runPromise(attempt("later"));

  expect(left.head).toBe(here.installed);
  expect(left.builds).toEqual([`run build:opencode in ${here.repo}`]);
  expect(plugin.notable).toBe(true);
  expect(plugin.note).toContain("fast-forwarded");
  expect(plugin.note).toContain("service restart");
}, 30_000);

test("a live checkout with uncommitted changes is left as it is, and the hand-back still happens", async () => {
  const { handed, plugin, left, here } = await Effect.runPromise(
    attempt("later", "dirty"),
  );

  expect(left.head).toBe(here.base);
  expect(left.builds).toEqual([]);
  expect(handed.verdict._tag).toBe("TakeOver");
  expect(plugin.notable).toBe(false);
  expect(plugin.note).toContain("uncommitted changes");
  expect(left.state).toBe(false);
}, 30_000);

test("a checkout already at the package's commit, or not there at all, is quiet", async () => {
  const { plugin, left } = await Effect.runPromise(attempt("earlier"));

  expect(plugin).toEqual({ notable: false });
  expect(left.builds).toEqual([]);

  const none = await Effect.runPromise(
    keepPluginCurrent({
      ...commandsFor("/nonexistent-home"),
      packageBinary: "/nonexistent",
    }).pipe(Effect.provide(BunServices.layer)),
  );

  expect(none).toEqual({ notable: false });
}, 30_000);

test("a package older than the swap leaves the swap, its drop-ins and its binary in place", async () => {
  const { handed, left } = await Effect.runPromise(attempt("earlier"));

  expect(handed.verdict._tag).toBe("Keep");
  expect(left.state && left.server && left.worker).toBe(true);
  expect(left.folders.length).toBe(1);
  expect(left.calls).toEqual([]);
  expect(left.builds).toEqual([]);
}, 30_000);

test("a machine with no swap is left alone", async () => {
  const handed = await Effect.runPromise(
    catchUp(
      {
        ...commandsFor("/nonexistent-home"),
        packageBinary: "/nonexistent",
      },
      "the-machine",
    ).pipe(Effect.provide(BunServices.layer)),
  );

  expect(handed.verdict._tag).toBe("NoSwap");
});

test("the live checkout never moves to a commit that isn't on origin/main, though the hand-back still happens", async () => {
  const { handed, plugin, left, here } = await Effect.runPromise(
    attempt("later", "clean", false),
  );

  expect(left.head).toBe(here.base);
  expect(left.builds).toEqual([]);
  expect(plugin.notable).toBe(false);
  expect(plugin.note).toContain("isn't on origin/main");
  expect(plugin.note).toContain("stays at the checkout's commit");
  expect(handed.verdict._tag).toBe("TakeOver");
}, 30_000);

const stateOf = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;

  return (yield* fs.exists(path)) ? yield* fs.readFileString(path) : undefined;
});

test("a catch-up that finds the swap lock held leaves the swap alone, and does the same on the next run once it's free", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const here = yield* machine("later");

      const release = yield* Effect.promise(() =>
        takeSwapLock(here.paths.lock, 0),
      );

      if (release === undefined) return yield* Effect.die("lock not taken");

      const whileHeld = yield* catchUp(here.commands, "the-machine");
      const stateWhileHeld = yield* stateOf(here.paths.state);

      yield* Effect.promise(release);

      const afterRelease = yield* catchUp(here.commands, "the-machine");

      return {
        whileHeld,
        stateWhileHeld,
        afterRelease,
        stateAfter: yield* stateOf(here.paths.state),
      };
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  expect(result.whileHeld.verdict._tag).toBe("Keep");
  expect(result.stateWhileHeld).toBeDefined();
  expect(result.afterRelease.verdict._tag).toBe("TakeOver");
  expect(result.stateAfter).toBeUndefined();
}, 30_000);

test("a swap applied while a catch-up is evaluating the one before it isn't handed back or removed", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const here = yield* machine("later");
      const old = yield* fs.readFileString(here.paths.state);
      const second = swapVersion("0.0.0", 3, here.base);
      const next = `${here.repo}/../swap-b.json`;

      yield* fs.makeDirectory(`${here.paths.dir}/${second}`, {
        recursive: true,
      });
      yield* fs.writeFileString(here.paths.binary(second), "second binary");
      yield* fs.writeFileString(
        next,
        encodeState({
          commit: here.base,
          version: second,
          folder: second,
          protocol: 16,
          gitDir: `${here.repo}/.git`,
          swappedAt: "2026-12-19T23:00:00.000Z",
        }),
      );

      // The new swap lands while the catch-up is in `git fetch`, as a build finishing would
      const wrapper = `${here.repo}/../git-wrapper`;

      yield* fs.writeFileString(
        wrapper,
        `#!/bin/sh\ncase "$*" in *fetch*) cp ${next} ${here.paths.state};; esac\nexec git "$@"\n`,
        { mode: 0o755 },
      );

      const handed = yield* catchUp(
        { ...here.commands, git: wrapper },
        "the-machine",
      );

      return {
        handed,
        old,
        state: yield* stateOf(here.paths.state),
        binary: yield* fs.exists(here.paths.binary(second)),
        dropIn: yield* fs.exists(here.paths.dropIn("server")),
        calls: yield* fs.exists(here.calls),
        second,
      };
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  expect(result.handed.verdict._tag).toBe("Keep");
  expect(result.state).toContain(result.second);
  expect(result.state).not.toBe(result.old);
  expect(result.binary).toBe(true);
  expect(result.dropIn).toBe(true);
  expect(result.calls).toBe(false);
}, 30_000);
