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
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const here = yield* machine(packageAt, checkout);
    const handed = yield* catchUp(here.commands);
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
    catchUp({
      ...commandsFor("/nonexistent-home"),
      packageBinary: "/nonexistent",
    }).pipe(Effect.provide(BunServices.layer)),
  );

  expect(handed.verdict._tag).toBe("NoSwap");
});
