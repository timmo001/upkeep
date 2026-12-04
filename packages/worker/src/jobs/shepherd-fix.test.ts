/**
 * What a Shepherd fix does with git, against a bare repository standing in
 * for GitHub: a base merged in by a merge commit, a conflicting one undone
 * for the agent, a push after the branch moved merged rather than forced,
 * and a fix's size without what merging the base brought.
 */
import { BunServices } from "@effect/platform-bun";
import { layer as ghCli } from "@timmo001/effect-gh/cli";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Layer, Path, type Scope } from "effect";
import { run } from "../Command";
import * as RunLog from "../RunLog";
import type * as PullRequests from "../shepherd/PullRequests";
import { push, sizeOf, updateBase } from "./shepherd-fix";

const services = Layer.mergeAll(
  RunLog.RunLog.console,
  ghCli().pipe(Layer.provideMerge(BunServices.layer)),
);

const runIt = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<typeof services> | Scope.Scope>,
) => Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(services)));

const git = (cwd: string, ...args: Array<string>) =>
  run("git", args, { cwd, trusted: "" });

const write = Effect.fnUntraced(function* (file: string, text: string) {
  yield* (yield* FileSystem.FileSystem).writeFileString(file, text);
});

/** A bare origin with `main` and a pull request branch `fix`, and a clone on `fix`. */
const setUp = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "shepherd-fix-" });
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const work = path.join(root, "work");

  yield* git(
    root,
    "init",
    "--quiet",
    "--bare",
    "--initial-branch=main",
    origin,
  );
  yield* git(root, "clone", "--quiet", origin, seed);
  yield* git(seed, "config", "user.email", "test@example.com");
  yield* git(seed, "config", "user.name", "Test");
  yield* write(path.join(seed, "a.txt"), "one\n");
  yield* git(seed, "add", "a.txt");
  yield* git(seed, "commit", "--quiet", "-m", "Start");
  yield* git(seed, "push", "--quiet", "origin", "HEAD:main");
  yield* git(seed, "checkout", "--quiet", "-b", "fix");
  yield* write(path.join(seed, "b.txt"), "fix\n");
  yield* git(seed, "add", "b.txt");
  yield* git(seed, "commit", "--quiet", "-m", "Fix");
  yield* git(seed, "push", "--quiet", "origin", "HEAD:fix");

  yield* git(root, "clone", "--quiet", "--branch", "fix", origin, work);
  yield* git(work, "config", "user.email", "test@example.com");
  yield* git(work, "config", "user.name", "Test");

  return { seed, work, path };
});

const full = {
  number: 1,
  title: "Fix",
  url: "https://example.com",
  state: "OPEN",
  mergeable: "MERGEABLE",
  mergeState: "BEHIND",
  head: "",
  branch: "fix",
  base: "main",
  defaultBranch: "main",
  fork: false,
  checks: "SUCCESS",
  viewer: "me",
  checksRun: [],
  reviews: [],
  threads: [],
  comments: [],
} satisfies PullRequests.Full;

test("a base that moved is merged in, and one that conflicts is undone for the agent", () =>
  runIt(
    Effect.gen(function* () {
      const { seed, work, path } = yield* setUp;
      const options = { cwd: work, trusted: "" };

      yield* git(seed, "checkout", "--quiet", "main");
      yield* write(path.join(seed, "c.txt"), "base\n");
      yield* git(seed, "add", "c.txt");
      yield* git(seed, "commit", "--quiet", "-m", "Base moved");
      yield* git(seed, "push", "--quiet", "origin", "HEAD:main");

      expect(yield* updateBase(full, options)).toBe("merged");
      expect(
        (yield* git(work, "log", "-1", "--format=%P")).trim().split(" "),
      ).toHaveLength(2);

      // Only the fix's own commit counts towards its size
      expect(yield* sizeOf("origin/main", options)).toEqual({
        lines: 1,
        files: ["b.txt"],
      });

      yield* write(path.join(seed, "a.txt"), "two\n");
      yield* git(seed, "commit", "--quiet", "-am", "Change a on main");
      yield* git(seed, "push", "--quiet", "origin", "HEAD:main");
      yield* write(path.join(work, "a.txt"), "three\n");
      yield* git(work, "commit", "--quiet", "-am", "Change a on fix");

      expect(yield* updateBase(full, options)).toBe("conflict");
      expect((yield* git(work, "status", "--porcelain")).trim()).toBe("");
    }),
  ));

test("a merge that conflicts only in a lockfile is settled by installing again", () =>
  runIt(
    Effect.gen(function* () {
      const { seed, work, path } = yield* setUp;
      const options = { cwd: work, trusted: "" };
      const manifest = '{ "name": "app", "private": true }\n';

      yield* git(seed, "checkout", "--quiet", "main");
      yield* write(path.join(seed, "package.json"), manifest);
      yield* write(path.join(seed, "bun.lock"), "from main\n");
      yield* git(seed, "add", "package.json", "bun.lock");
      yield* git(seed, "commit", "--quiet", "-m", "Lockfile on main");
      yield* git(seed, "push", "--quiet", "origin", "HEAD:main");

      yield* write(path.join(work, "package.json"), manifest);
      yield* write(path.join(work, "bun.lock"), "from fix\n");
      yield* git(work, "add", "package.json", "bun.lock");
      yield* git(work, "commit", "--quiet", "-m", "Lockfile on fix");

      expect(yield* updateBase(full, options)).toBe("lockfiles");
      expect((yield* git(work, "status", "--porcelain")).trim()).toBe("");
      expect(
        (yield* git(work, "log", "-1", "--format=%P")).trim().split(" "),
      ).toHaveLength(2);
    }),
  ));

test("a push after the branch moved on GitHub merges it in rather than forcing", () =>
  runIt(
    Effect.gen(function* () {
      const { seed, work, path } = yield* setUp;
      const options = { cwd: work, trusted: "" };

      yield* write(path.join(seed, "d.txt"), "someone else\n");
      yield* git(seed, "add", "d.txt");
      yield* git(seed, "commit", "--quiet", "-m", "Pushed meanwhile");
      yield* git(seed, "push", "--quiet", "origin", "HEAD:fix");

      yield* write(path.join(work, "e.txt"), "shepherd\n");
      yield* git(work, "add", "e.txt");
      yield* git(work, "commit", "--quiet", "-m", "Shepherd's fix");

      yield* push("fix", options);

      yield* git(seed, "pull", "--quiet", "--no-rebase", "origin", "fix");

      const files = (yield* git(seed, "ls-files")).trim().split("\n");

      expect(files).toContain("d.txt");
      expect(files).toContain("e.txt");
    }),
  ));
