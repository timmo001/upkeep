/**
 * Moving a stack by hand against a bare repository standing in for GitHub: a
 * layer below that moved takes the ones above with only their own commits,
 * merges dropped, the stack goes up in one push leased on GitHub's tips, and
 * a held fix is reapplied on a tip that moved since, or refused when it no
 * longer applies.
 */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Effect, FileSystem, Layer, Path, type Scope } from "effect";
import { run } from "../Command";
import * as RunLog from "../RunLog";
import {
  carry,
  judge,
  localTips,
  PushRefused,
  pushStack,
  ReapplyFailed,
  restack,
  Restacked,
  tipOf,
} from "./Restack";

const services = Layer.mergeAll(RunLog.RunLog.console, BunServices.layer);

const runIt = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<typeof services> | Scope.Scope>,
) => Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(services)));

const git = (cwd: string, ...args: Array<string>) =>
  run("git", args, { cwd, trusted: "" }).pipe(Effect.map((out) => out.trim()));

const commit = Effect.fnUntraced(function* (
  cwd: string,
  file: string,
  text: string,
  message: string,
) {
  const path = yield* Path.Path;

  yield* (yield* FileSystem.FileSystem).writeFileString(
    path.join(cwd, file),
    text,
  );
  yield* git(cwd, "add", file);
  yield* git(cwd, "commit", "--quiet", "-m", message);

  return yield* git(cwd, "rev-parse", "HEAD");
});

/**
 * A bare origin with `main`, a stack of `one` on it and `two` on `one`, and a
 * clone holding both layers as local branches.
 */
const setUp = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "restack-" });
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

  yield* commit(seed, "a.txt", "one\n", "Start");
  yield* git(seed, "push", "--quiet", "origin", "HEAD:main");
  yield* git(seed, "checkout", "--quiet", "-b", "one");
  yield* commit(seed, "b.txt", "one\n", "Layer one");
  yield* git(seed, "push", "--quiet", "origin", "HEAD:one");
  yield* git(seed, "checkout", "--quiet", "-b", "two");
  yield* commit(seed, "c.txt", "two\n", "Layer two");
  yield* git(seed, "push", "--quiet", "origin", "HEAD:two");

  yield* git(root, "clone", "--quiet", origin, work);
  yield* git(work, "config", "user.email", "test@example.com");
  yield* git(work, "config", "user.name", "Test");
  yield* git(work, "branch", "--quiet", "one", "origin/one");
  yield* git(work, "branch", "--quiet", "two", "origin/two");
  yield* git(work, "checkout", "--quiet", "--detach");

  return { seed, work, options: { cwd: work, trusted: "" } };
});

const gitTimeout = 30_000;

test(
  "a layer that moved takes the one above with only its own commits, and the stack goes up leased",
  () =>
    runIt(
      Effect.gen(function* () {
        const { seed, work, options } = yield* setUp;
        const branches = ["one", "two"];

        // A merge of main in the top layer, which a stack can't keep
        yield* git(seed, "checkout", "--quiet", "main");
        yield* commit(seed, "d.txt", "main\n", "Main moved");
        yield* git(seed, "push", "--quiet", "origin", "HEAD:main");
        yield* git(work, "fetch", "--quiet", "origin");
        yield* git(work, "checkout", "--quiet", "two");
        yield* git(work, "merge", "--quiet", "--no-edit", "origin/main");
        yield* git(work, "checkout", "--quiet", "--detach");

        const old = yield* localTips(branches, options);

        // The bottom layer moves under the top one
        yield* git(work, "checkout", "--quiet", "one");
        yield* commit(work, "b.txt", "one, fixed\n", "Fix one");
        yield* git(work, "checkout", "--quiet", "--detach");

        const restacked = yield* restack(branches, "origin/main", old, options);

        expect(Restacked.$is("Done")(restacked)).toBe(true);

        const one = yield* tipOf("one", options);

        expect(yield* git(work, "rev-list", "--count", `${one}..two`)).toBe(
          "1",
        );
        expect(
          yield* git(work, "rev-list", "--merges", "origin/main..two"),
        ).toBe("");
        expect(yield* git(work, "show", "two:c.txt")).toBe("two");

        expect(yield* pushStack(branches, options)).toBe(true);
        expect(
          yield* git(work, "ls-remote", "origin", "refs/heads/one"),
        ).toContain(one);

        // Someone pushes to the top layer meanwhile: nothing goes up
        yield* git(seed, "fetch", "--quiet", "origin");
        yield* git(seed, "checkout", "--quiet", "-B", "two", "origin/two");
        yield* commit(seed, "e.txt", "theirs\n", "Theirs");
        yield* git(seed, "push", "--quiet", "origin", "HEAD:two");

        yield* git(work, "checkout", "--quiet", "one");
        yield* commit(work, "b.txt", "one, again\n", "Again");
        yield* git(work, "checkout", "--quiet", "--detach");
        yield* restack(
          branches,
          null,
          yield* localTips(branches, options),
          options,
        );

        const refused = yield* Effect.flip(pushStack(branches, options));

        expect(refused).toBeInstanceOf(PushRefused);
        expect(
          yield* git(work, "ls-remote", "origin", "refs/heads/one"),
        ).toContain(one);
      }),
    ),
  gitTimeout,
);

test(
  "a held fix is reapplied on a tip that moved, keeping what it does, and refused when it conflicts",
  () =>
    runIt(
      Effect.gen(function* () {
        const { work, options } = yield* setUp;

        const before = yield* tipOf("one", options);

        yield* git(work, "checkout", "--quiet", "--detach", before);

        const fix = yield* commit(work, "b.txt", "one, held\n", "Held fix");

        // The branch moves on GitHub after the fix was held
        yield* git(work, "checkout", "--quiet", "one");
        yield* commit(work, "f.txt", "moved\n", "Moved");
        yield* git(work, "checkout", "--quiet", "--detach");

        const put = yield* carry("one", fix, [], options);

        expect(put.how).toBe("reapplied");
        expect(yield* tipOf("one", options)).toBe(put.made);
        expect(
          yield* judge(
            { base: before, tip: fix },
            { base: put.onto, tip: put.made },
            options,
          ),
        ).toEqual([]);

        // A branch that changed the same line can't take it
        yield* git(work, "checkout", "--quiet", "two");
        yield* commit(work, "b.txt", "two's edit\n", "Clash");
        yield* git(work, "checkout", "--quiet", "--detach");

        const clash = yield* tipOf("two", options);
        const failed = yield* Effect.flip(carry("two", fix, [], options));

        expect(failed).toBeInstanceOf(ReapplyFailed);
        expect(yield* tipOf("two", options)).toBe(clash);
      }),
    ),
  gitTimeout,
);
