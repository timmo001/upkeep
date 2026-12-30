/**
 * Checkouts over real `git` in a temporary directory, with bare origins on
 * `file://`: the mirror and its fetches, worktrees and their cleanup, commits
 * and the run trailer on them (the service's and an agent's plain ones),
 * leased pushes that never overwrite what they didn't read, the atomic push
 * of several branches, keeping and sweeping. A test clock is set before the
 * service builds.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- fixtures need synchronous real git and files, outside the service under test */
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { RunId, Sha } from "@upkeep/api/ids";
import { bwrapOptions } from "@upkeep/opencode/block";
import { isClean } from "./block.ts";
import {
  DateTime,
  Effect,
  Exit,
  Layer,
  Logger,
  Option,
  Predicate,
  Redacted,
  Schema,
  Scope,
} from "effect";
import { TestClock } from "effect/testing";
import {
  Checkouts,
  ForeignCommit,
  InstallFailed,
  NotKept,
  PushRejected,
  WouldPush,
  type Worktree,
} from "./Checkouts.ts";
import { GitAuth } from "./GitAuth.ts";
import { isRepositoryGone } from "./Git.ts";
import {
  layer,
  layerApp,
  layerUser,
  bot,
  listedWorktrees,
  originOf,
  repoSlug,
  seedOrigin,
  messagesOn,
  outsidePush,
  removeRoot,
  sh,
  start,
  tempRoot,
  tipOn,
  tryGit,
} from "./testing.ts";
import { Whose } from "./Checkouts.ts";

const bwrapStarts =
  Bun.which("bwrap", { PATH: "/usr/bin" }) !== null &&
  Bun.spawnSync(["/usr/bin/bwrap", "--dev-bind", "/", "/", "true"]).success;

const run = Schema.decodeUnknownSync(RunId);
const sha = Schema.decodeUnknownSync(Sha);
const one = run("run-one");
const two = run("run-two");

let root = "";

setDefaultTimeout(30_000);

beforeEach(() => {
  root = tempRoot();
});

afterEach(() => removeRoot(root));

type Body<A, E> = Effect.Effect<A, E, Checkouts | Scope.Scope>;

const program = <A, E>(body: Body<A, E>) =>
  Effect.runPromise(Effect.scoped(body).pipe(Effect.provide(layer(root))));

const failureOf = <A, E>(result: Exit.Exit<A, E>) =>
  Option.getOrUndefined(Exit.findErrorOption(result));

const write = (worktree: Worktree, file: string, content: string) =>
  writeFileSync(`${worktree.path}/${file}`, content);

const remote = (repo: string) => `${root}/origins/${repo}.git`;

test("a mirror is cloned once, then fetched, and sees what others push", async () => {
  const repo = seedOrigin(root, "acme/site");

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;
      const first = yield* checkouts.mirror(repo);
      const before = sh(first, ["rev-parse", "refs/remotes/origin/main"]);

      outsidePush(root, repo, "main", "a.txt", "a");

      const again = yield* checkouts.mirror(repo);

      return {
        same: first === again,
        moved: sh(again, ["rev-parse", "refs/remotes/origin/main"]) !== before,
        head: sh(again, ["symbolic-ref", "refs/remotes/origin/HEAD"]),
      };
    }),
  );

  expect(seen).toEqual({
    same: true,
    moved: true,
    head: "refs/remotes/origin/main",
  });
  expect(existsSync(`${root}/mirrors/acme/site.git.partial`)).toBe(false);
});

test("a leftover partial clone is cleared before the next one", async () => {
  const repo = seedOrigin(root, "acme/site");

  mkdirSync(`${root}/mirrors/acme/site.git.partial`, { recursive: true });
  writeFileSync(`${root}/mirrors/acme/site.git.partial/junk`, "half a clone");

  const made = await program(
    Effect.flatMap(Checkouts, (checkouts) => checkouts.mirror(repo)),
  );

  expect(sh(made, ["rev-parse", "refs/remotes/origin/main"])).toBe(
    tipOn(root, repo, "main") ?? "",
  );
  expect(existsSync(`${root}/mirrors/acme/site.git.partial`)).toBe(false);
});

test("stale lock files an interrupted git left in a mirror are cleared before the next fetch", async () => {
  const repo = seedOrigin(root, "acme/site");

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;
      const made = yield* checkouts.mirror(repo);

      const locks = [
        `${made}/packed-refs.lock`,
        `${made}/shallow.lock`,
        `${made}/refs/remotes/origin/main.lock`,
        `${made}/refs/heads/main.lock`,
      ];

      for (const lock of locks) {
        mkdirSync(dirname(lock), { recursive: true });
        writeFileSync(lock, "");
      }

      outsidePush(root, repo, "main", "a.txt", "a");

      const again = yield* checkouts.mirror(repo);

      return {
        tip: sh(again, ["rev-parse", "refs/remotes/origin/main"]),
        left: locks.filter((lock) => existsSync(lock)),
      };
    }),
  );

  expect(seen.tip).toBe(tipOn(root, repo, "main") ?? "");
  expect(seen.left).toEqual([]);
});

test("a mirror git can no longer read is rebuilt, and a worktree opens on it", async () => {
  const repo = seedOrigin(root, "acme/site");

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;
      const made = yield* checkouts.mirror(repo);

      rmSync(`${made}/HEAD`);

      const opened = yield* Effect.scoped(
        Effect.gen(function* () {
          const target = yield* checkouts.worktree({ repo, name: "after" });

          return sh(target.path, ["rev-parse", "HEAD"]);
        }),
      );

      return { opened, repaired: existsSync(`${made}/HEAD`) };
    }),
  );

  expect(seen).toEqual({
    opened: tipOn(root, repo, "main") ?? "",
    repaired: true,
  });
});

test("a worktree starts detached at the default branch, and is gone when its scope closes", async () => {
  const repo = seedOrigin(root, "acme/site");

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;

      const inside = yield* Effect.scoped(
        Effect.gen(function* () {
          const made = yield* checkouts.worktree({ repo, name: "Bump deps!" });

          return {
            made,
            listed: listedWorktrees(root, repo),
            head: sh(made.path, ["rev-parse", "HEAD"]),
            branch: sh(made.path, ["branch", "--show-current"]),
          };
        }),
      );

      return { inside, after: listedWorktrees(root, repo) };
    }),
  );

  const tip = tipOn(root, repo, "main");

  expect(String(seen.inside.made.base)).toBe(tip ?? "");
  expect(seen.inside.made.branch).toBe("main");
  expect(seen.inside.made.remoteTip).toEqual(seen.inside.made.base);
  expect(seen.inside.head).toBe(tip ?? "");
  expect(seen.inside.branch).toBe("");
  expect(seen.inside.made.path).toMatch(
    new RegExp(`^${root}/worktrees/acme-site/upkeep-bump-deps--[0-9a-f]{8}$`),
  );
  expect(seen.inside.listed).toEqual([seen.inside.made.path]);
  expect(seen.after).toEqual([]);
  expect(existsSync(seen.inside.made.path)).toBe(false);
});

test("worktrees can start at a branch, a pull request head or a commit", async () => {
  const repo = seedOrigin(root, "acme/site");
  const feature = outsidePush(root, repo, "feature", "f.txt", "f");

  sh(remote(repo), ["update-ref", "refs/pull/7/head", feature]);

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;

      const branch = yield* checkouts.worktree({
        repo,
        ref: "feature",
        name: "b",
      });

      const pull = yield* checkouts.worktree({
        repo,
        ref: "refs/pull/7/head",
        name: "p",
      });

      const commit = yield* checkouts.worktree({
        repo,
        ref: feature,
        name: "s",
      });

      return {
        branch: [branch.base, branch.branch, branch.remoteTip],
        pull: [pull.base, pull.branch],
        commit: [commit.base, commit.branch],
      };
    }),
  );

  expect(seen).toEqual({
    branch: [feature, "feature", feature],
    pull: [feature, undefined],
    commit: [feature, undefined],
  });
});

test("unsafe refs and run ids are refused before git sees them", async () => {
  const repo = seedOrigin(root, "acme/site");

  const results = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;

      const bad = yield* Effect.exit(
        Effect.scoped(
          checkouts.worktree({ repo, ref: "--upload-pack=x", name: "n" }),
        ),
      );

      const odd = yield* Effect.exit(
        Effect.scoped(checkouts.worktree({ repo, name: "n", run: run("a b") })),
      );

      return [bad, odd].map((each) => failureOf(each)?._tag);
    }),
  );

  expect(results).toEqual(["InvalidInput", "InvalidInput"]);
});

test("a commit carries the run's trailer, and nothing staged makes none", async () => {
  const repo = seedOrigin(root, "acme/site");

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;
      const made = yield* checkouts.worktree({ repo, name: "c", run: one });

      const none = yield* checkouts.commit(made, {
        message: "Nothing",
        run: one,
      });

      write(made, "a.txt", "a");

      const some = yield* checkouts.commit(made, {
        message: "Add a",
        run: one,
      });

      return {
        none,
        some,
        listed: yield* checkouts.commits(made),
        body: sh(made.path, ["log", "-1", "--format=%B"]),
      };
    }),
  );

  expect(Option.isNone(seen.none)).toBe(true);
  expect(Option.isSome(seen.some)).toBe(true);
  expect(seen.listed).toHaveLength(1);
  expect(seen.listed[0]).toMatchObject({ subject: "Add a", run: "run-one" });
  expect(seen.body).toBe("Add a\n\nUpkeep-Run: run-one");
});

test("a push lands with its trailer, after an agent's plain commits are given it", async () => {
  const repo = seedOrigin(root, "acme/site");

  const pushed = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;
      const made = yield* checkouts.worktree({ repo, name: "agent", run: one });

      write(made, "a.txt", "a");
      sh(made.path, ["add", "-A"]);
      sh(made.path, ["commit", "--quiet", "-m", "Agent's change"]);
      write(made, "b.txt", "b");
      yield* checkouts.commit(made, { message: "Service change", run: one });

      return yield* checkouts.push(made, {
        whose: Whose.Rewrite(),
        branch: "upkeep/bump",
        run: one,
        hold: false,
      });
    }),
  );

  expect(pushed._tag).toBe("Push");
  expect(pushed).toMatchObject({
    repo,
    branch: "upkeep/bump",
    sha: tipOn(root, repo, "upkeep/bump"),
  });
  expect(messagesOn(root, repo, "upkeep/bump").slice(0, 3)).toEqual([
    "Service change\n\nUpkeep-Run: run-one",
    "Agent's change\n\nUpkeep-Run: run-one",
    "Seed",
  ]);
});

/** An origin whose `fix` branch has a commit and whose `main` then moved on by several, one writing `page` as `fix` did when `conflict`. */
const diverged = (repo: string, conflict: boolean) => {
  const tip = outsidePush(root, repo, "fix", "page", "fix\n", "Fix");

  for (const each of ["1", "2", "3"])
    outsidePush(root, repo, "main", `other${each}`, each, `Base ${each}`);

  if (conflict)
    outsidePush(root, repo, "main", "page", "base\n", "Base edits the page");

  return { tip, main: tipOn(root, repo, "main") ?? "" };
};

/** An agent merging `main` itself, with no trailer, and resolving the conflict when there is one. */
const mergeMain = (worktree: Worktree, conflict: boolean) => {
  tryGit(worktree.path, [
    "merge",
    "--no-ff",
    "--no-commit",
    "refs/remotes/origin/main",
  ]);

  if (conflict) write(worktree, "page", "both\n");

  sh(worktree.path, ["add", "-A"]);
  sh(worktree.path, ["commit", "--quiet", "-m", "Merge main"]);
};

/** The commits of `range`, children first, with the run each one's trailer names. */
const stamped = (cwd: string, range: ReadonlyArray<string>) =>
  sh(cwd, [
    "log",
    "--topo-order",
    "--format=%s|%(trailers:key=Upkeep-Run,valueonly,separator=%x2C)",
    ...range,
  ]).split("\n");

for (const conflict of [true, false])
  test(`an agent's own merge of the base is the one commit a push adds, ${conflict ? "with a conflict it resolved" : "with no conflict"}`, async () => {
    const repo = seedOrigin(root, "acme/site");
    const { tip, main } = diverged(repo, conflict);

    const tree = await program(
      Effect.gen(function* () {
        const checkouts = yield* Checkouts;

        const made = yield* checkouts.worktree({
          repo,
          ref: "fix",
          name: "agent",
          run: one,
        });

        mergeMain(made, conflict);

        const merged = sh(made.path, ["rev-parse", "HEAD^{tree}"]);

        yield* checkouts.push(made, {
          whose: Whose.Rewrite(),
          branch: "fix",
          run: one,
          hold: false,
        });

        return merged;
      }),
    );

    const bare = remote(repo);

    expect(stamped(bare, ["fix", `^${tip}`, `^${main}`])).toEqual([
      "Merge main|run-one",
    ]);
    expect(sh(bare, ["rev-parse", "fix^1", "fix^2"])).toBe(`${tip}\n${main}`);
    expect(sh(bare, ["rev-parse", "fix^{tree}"])).toBe(tree);
  });

test("a push signs the commits a run made without a key, and keeps who made them and when", async () => {
  const repo = seedOrigin(root, "acme/site");
  const { tip } = diverged(repo, true);
  const key = `${root}/key`;

  Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key]);

  // `%cd` and `%ad` would move if the commit were made again as its pusher's
  const who = "%an <%ae> %ad|%cn <%ce> %cd|%s";

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;

      const made = yield* checkouts.worktree({
        repo,
        ref: "fix",
        name: "agent",
        run: one,
      });

      write(made, "a.txt", "a");
      sh(made.path, ["add", "-A"]);
      // Already marked as this run's, so no trailer makes the push write it again
      sh(made.path, [
        "commit",
        "--quiet",
        "--no-gpg-sign",
        "--date=2026-01-02T03:04:05Z",
        "-m",
        `Before\n\nUpkeep-Run: ${one}`,
      ]);
      mergeMain(made, true);
      sh(made.path, ["config", "gpg.format", "ssh"]);
      sh(made.path, ["config", "user.signingkey", key]);
      sh(made.path, ["config", "commit.gpgsign", "true"]);

      const range = `${tip}..HEAD`;
      const before = sh(made.path, ["log", `--format=${who}`, range]);

      yield* checkouts.push(made, {
        whose: Whose.Rewrite(),
        branch: "fix",
        run: one,
        hold: false,
        stamp: "none",
      });

      return {
        before,
        after: sh(remote(repo), ["log", `--format=${who}`, `${tip}..fix`]),
        // The merge's own parents, the base's commit among them left as it was
        merged: sh(remote(repo), ["rev-list", "--parents", "-1", "fix"]),
        commits: ["fix", "fix^1"].map((each) =>
          sh(remote(repo), ["cat-file", "commit", each]),
        ),
      };
    }),
  );

  expect(seen.after).toBe(seen.before);
  expect(seen.merged.split(" ")).toHaveLength(3);

  for (const each of seen.commits) expect(each).toContain("\ngpgsig ");
});

for (const whose of [Whose.Approved, Whose.Automatic])
  test(`a push leaves the unsigned commit that was under the run's own as it was, ${whose({ since: [] })._tag.toLowerCase()}`, async () => {
    const repo = seedOrigin(root, "acme/site");
    const key = `${root}/key`;
    const bare = remote(repo);

    Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key]);

    // A pull request head from a fork: no branch of origin reaches it
    const theirs = sh(bare, [
      "commit-tree",
      "main^{tree}",
      "-p",
      "main",
      "-m",
      "Theirs",
    ]);

    sh(bare, ["update-ref", "refs/pull/99/head", theirs]);

    const commits = await program(
      Effect.gen(function* () {
        const checkouts = yield* Checkouts;

        const made = yield* checkouts.worktree({
          repo,
          ref: "refs/pull/99/head",
          name: "agent",
          run: one,
        });

        write(made, "a.txt", "a");
        sh(made.path, ["add", "-A"]);
        sh(made.path, ["commit", "--quiet", "--no-gpg-sign", "-m", "Ours"]);
        sh(made.path, ["config", "gpg.format", "ssh"]);
        sh(made.path, ["config", "user.signingkey", key]);
        sh(made.path, ["config", "commit.gpgsign", "true"]);

        yield* checkouts.push(made, {
          whose: whose({ since: [theirs] }),
          branch: "theirs-fix",
          run: one,
          hold: false,
        });

        return {
          under: sh(bare, ["rev-parse", "theirs-fix^"]),
          ours: sh(bare, ["cat-file", "commit", "theirs-fix"]),
        };
      }),
    );

    expect(commits.under).toBe(theirs);
    expect(commits.ours).toContain("\ngpgsig ");
  });

test("a push writes an agent's commits around its merge again, signed as git is set to, and leaves the files be", async () => {
  const repo = seedOrigin(root, "acme/site");
  const { tip, main } = diverged(repo, true);
  const key = `${root}/key`;

  Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key]);

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;

      const made = yield* checkouts.worktree({
        repo,
        ref: "fix",
        name: "agent",
        run: one,
      });

      sh(made.path, ["checkout", "--quiet", "-b", "work"]);
      write(made, "a.txt", "a");
      sh(made.path, ["add", "-A"]);
      sh(made.path, ["commit", "--quiet", "-m", "Before"]);
      mergeMain(made, true);
      write(made, "b.txt", "b");
      sh(made.path, ["add", "-A"]);
      sh(made.path, ["commit", "--quiet", "-m", "After"]);
      sh(made.path, ["config", "gpg.format", "ssh"]);
      sh(made.path, ["config", "user.signingkey", key]);
      sh(made.path, ["config", "commit.gpgsign", "true"]);
      write(made, "left.txt", "uncommitted");

      yield* checkouts.push(made, {
        whose: Whose.Rewrite(),
        branch: "fix",
        run: one,
        hold: false,
      });

      return {
        head: sh(made.path, ["rev-parse", "HEAD"]),
        branch: sh(made.path, ["rev-parse", "work"]),
        status: sh(made.path, ["status", "--porcelain"]),
        commit: sh(made.path, ["cat-file", "commit", "HEAD"]),
      };
    }),
  );

  expect(stamped(remote(repo), ["fix", `^${tip}`, `^${main}`])).toEqual([
    "After|run-one",
    "Merge main|run-one",
    "Before|run-one",
  ]);
  expect(seen.head).toBe(tipOn(root, repo, "fix") ?? "");
  expect(seen.branch).toBe(seen.head);
  expect(seen.status).toBe("?? left.txt");
  expect(seen.commit).toContain("BEGIN SSH SIGNATURE");
  expect(seen.commit).toContain("author Agent <agent@example.test>");
  expect(seen.commit).toContain("committer Upkeep <upkeep@example.test>");
});

test("pushMany keeps a stack a stack when its lower layer holds an agent's merge of the base", async () => {
  const repo = seedOrigin(root, "acme/site");
  const bottom = outsidePush(root, repo, "fix", "page", "fix\n", "Fix");
  const top = outsidePush(root, repo, "s2", "two", "2", "Layer two", "fix");

  outsidePush(root, repo, "main", "page", "base\n", "Base edits the page");

  const main = outsidePush(root, repo, "main", "trunk", "t", "Trunk moves");

  const tree = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;

      const a = yield* checkouts.worktree({
        repo,
        ref: "fix",
        name: "a",
        run: one,
      });

      const b = yield* checkouts.worktree({
        repo,
        ref: "s2",
        name: "b",
        run: one,
      });

      mergeMain(a, true);
      sh(b.path, [
        "rebase",
        "--quiet",
        "--onto",
        sh(a.path, ["rev-parse", "HEAD"]),
        bottom,
      ]);

      const restacked = sh(b.path, ["rev-parse", "HEAD^{tree}"]);

      yield* checkouts.pushMany(
        one,
        [
          { worktree: b, branch: "s2", expected: sha(top) },
          { worktree: a, branch: "fix", expected: sha(bottom) },
        ],
        Whose.Rewrite(),
      );

      return restacked;
    }),
  );

  const bare = remote(repo);

  expect(stamped(bare, ["fix", `^${bottom}`, `^${main}`])).toEqual([
    "Merge main|run-one",
  ]);
  expect(stamped(bare, ["s2", "^fix"])).toEqual(["Layer two|run-one"]);
  expect(sh(bare, ["rev-parse", "s2~1"])).toBe(tipOn(root, repo, "fix") ?? "");
  expect(sh(bare, ["rev-parse", "s2^{tree}"])).toBe(tree);
});

test("a push fails when HEAD moves while its commits are written again", async () => {
  const repo = seedOrigin(root, "acme/site");
  const signer = `${root}/signer`;

  // Signing runs between the commits being listed and HEAD being moved
  writeFileSync(
    signer,
    `#!/bin/sh
cat > /dev/null
git commit --quiet --allow-empty --no-gpg-sign -m Meanwhile
printf '\\n[GNUPG:] SIG_CREATED \\n' >&2
printf -- '-----BEGIN PGP SIGNATURE-----\\n\\n-----END PGP SIGNATURE-----\\n'
`,
    { mode: 0o755 },
  );

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;
      const made = yield* checkouts.worktree({ repo, name: "agent", run: one });

      write(made, "a.txt", "a");
      sh(made.path, ["add", "-A"]);
      sh(made.path, ["commit", "--quiet", "-m", "Change"]);
      sh(made.path, ["config", "gpg.program", signer]);
      sh(made.path, ["config", "commit.gpgsign", "true"]);

      const exit = yield* Effect.exit(
        checkouts.push(made, {
          whose: Whose.Rewrite(),
          branch: "x",
          run: one,
          hold: false,
        }),
      );

      return {
        exit,
        log: sh(made.path, ["log", "-2", "--format=%s"]),
      };
    }),
  );

  expect(Exit.isFailure(seen.exit)).toBe(true);
  expect(seen.log).toBe("Meanwhile\nChange");
  expect(tipOn(root, repo, "x")).toBeUndefined();
});

test("a stack pushed again after a later layer was refused is still a stack", async () => {
  const repo = seedOrigin(root, "acme/site");

  await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;
      const a = yield* checkouts.worktree({ repo, name: "a", run: one });
      const b = yield* checkouts.worktree({ repo, name: "b", run: one });

      write(a, "a.txt", "a");
      sh(a.path, ["add", "-A"]);
      sh(a.path, ["commit", "--quiet", "-m", "Lower"]);
      sh(b.path, [
        "checkout",
        "--quiet",
        "--detach",
        sh(a.path, ["rev-parse", "HEAD"]),
      ]);
      write(b, "b.txt", "b");
      sh(b.path, ["add", "-A"]);
      sh(b.path, ["commit", "--quiet", "-m", "Upper\n\nUpkeep-Run: run-two"]);

      const moves = [
        { worktree: a, branch: "lower" },
        { worktree: b, branch: "upper" },
      ];

      const refused = yield* Effect.exit(
        checkouts.pushMany(one, moves, Whose.Rewrite()),
      );

      expect(failureOf(refused)).toBeInstanceOf(ForeignCommit);
      sh(b.path, ["commit", "--quiet", "--amend", "-m", "Upper"]);

      // For real the retry is later, so a commit written again has another id
      const pinned = process.env.GIT_COMMITTER_DATE;

      process.env.GIT_COMMITTER_DATE = new Date(Date.now()).toISOString();

      yield* checkouts.pushMany(one, moves, Whose.Rewrite()).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (pinned === undefined) delete process.env.GIT_COMMITTER_DATE;
            else process.env.GIT_COMMITTER_DATE = pinned;
          }),
        ),
      );
    }),
  );

  expect(sh(remote(repo), ["rev-parse", "upper~1"])).toBe(
    tipOn(root, repo, "lower") ?? "",
  );
});

test("a commit with another run's trailer is refused, never rewritten", async () => {
  const repo = seedOrigin(root, "acme/site");

  const result = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;
      const made = yield* checkouts.worktree({ repo, name: "agent", run: two });

      write(made, "a.txt", "a");
      yield* checkouts.commit(made, { message: "First", run: one });

      return yield* Effect.exit(
        checkouts.push(made, {
          whose: Whose.Rewrite(),
          branch: "x",
          run: two,
          hold: false,
        }),
      );
    }),
  );

  expect(failureOf(result)).toBeInstanceOf(ForeignCommit);
  expect(failureOf(result)).toMatchObject({ run: "run-one" });
  expect(tipOn(root, repo, "x")).toBeUndefined();
});

test("an as-is push lands another run's commit untouched, over the tip it read", async () => {
  const repo = seedOrigin(root, "acme/site");

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;
      const made = yield* checkouts.worktree({ repo, name: "agent", run: two });

      write(made, "a.txt", "a");
      yield* checkouts.commit(made, { message: "First", run: one });

      const head = sh(made.path, ["rev-parse", "HEAD"]);

      return {
        head,
        pushed: yield* checkouts.push(made, {
          whose: Whose.Rewrite(),
          branch: "x",
          run: two,
          hold: false,
          stamp: "none",
        }),
      };
    }),
  );

  expect(seen.pushed).toMatchObject({ sha: seen.head });
  expect(tipOn(root, repo, "x")).toBe(seen.head);
  expect(messagesOn(root, repo, "x")[0]).toBe("First\n\nUpkeep-Run: run-one");
});

test("a head-stamped push puts the run's trailer on the tip alone, in place of another run's", async () => {
  const repo = seedOrigin(root, "acme/site");

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;
      const made = yield* checkouts.worktree({ repo, name: "agent", run: two });

      write(made, "a.txt", "a");
      yield* checkouts.commit(made, { message: "First", run: one });
      write(made, "b.txt", "b");
      yield* checkouts.commit(made, { message: "Second", run: one });

      return yield* checkouts.push(made, {
        whose: Whose.Rewrite(),
        branch: "x",
        run: two,
        hold: false,
        stamp: "head",
      });
    }),
  );

  expect(seen).toMatchObject({ sha: tipOn(root, repo, "x") });
  expect(messagesOn(root, repo, "x").slice(0, 3)).toEqual([
    "Second\n\nUpkeep-Run: run-two",
    "First\n\nUpkeep-Run: run-one",
    "Seed",
  ]);
});

test("a head-stamped push of a branch that only caught up with its parent leaves the parent's tip alone", async () => {
  const repo = seedOrigin(root, "acme/site");

  outsidePush(root, repo, "follow", "own.txt", "own\n", "Own");
  const parent = outsidePush(root, repo, "main", "p.txt", "p\n", "Parent");

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;

      const made = yield* checkouts.worktree({
        repo,
        ref: "follow",
        name: "catch-up",
        run: two,
      });

      // The branch has nothing of its own to replay, so it fast-forwards onto the parent
      sh(made.path, ["reset", "--quiet", "--hard", "origin/main"]);

      return yield* checkouts.push(made, {
        whose: Whose.Rewrite(),
        branch: "follow",
        run: two,
        hold: false,
        force: true,
        stamp: "head",
      });
    }),
  );

  expect(seen).toMatchObject({ sha: parent });
  expect(tipOn(root, repo, "follow")).toBe(parent);
  expect(tipOn(root, repo, "main")).toBe(parent);
  expect(messagesOn(root, repo, "follow")[0]).toBe("Parent");
});

test("a held push says what would go and pushes nothing", async () => {
  const repo = seedOrigin(root, "acme/site");

  const held = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;
      const made = yield* checkouts.worktree({ repo, name: "h", run: one });

      write(made, "a.txt", "a");
      yield* checkouts.commit(made, { message: "First", run: one });
      write(made, "b.txt", "b");
      yield* checkouts.commit(made, { message: "Second", run: one });

      return yield* checkouts.push(made, {
        whose: Whose.Rewrite(),
        branch: "x",
        run: one,
        hold: true,
      });
    }),
  );

  expect(held).toEqual(
    WouldPush.make({
      title: "Would push 2 commits to acme/site x",
      summary: "First\nSecond",
    }),
  );
  expect(tipOn(root, repo, "x")).toBeUndefined();
});

test("a push never overwrites a commit it didn't read, forced or not", async () => {
  const repo = seedOrigin(root, "acme/site");

  outsidePush(root, repo, "feature", "f.txt", "f");

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;

      const made = yield* checkouts.worktree({
        repo,
        ref: "feature",
        name: "r",
        run: one,
      });

      write(made, "a.txt", "a");
      yield* checkouts.commit(made, { message: "Mine", run: one });

      const moved = outsidePush(root, repo, "feature", "g.txt", "g");

      return {
        moved,
        plain: yield* Effect.exit(
          checkouts.push(made, {
            whose: Whose.Rewrite(),
            branch: "feature",
            run: one,
            hold: false,
          }),
        ),
        forced: yield* Effect.exit(
          checkouts.push(made, {
            whose: Whose.Rewrite(),
            branch: "feature",
            run: one,
            hold: false,
            force: true,
          }),
        ),
      };
    }),
  );

  expect(failureOf(seen.plain)).toBeInstanceOf(PushRejected);
  expect(failureOf(seen.plain)).toMatchObject({ reason: "moved" });
  expect(failureOf(seen.forced)).toBeInstanceOf(PushRejected);
  expect(failureOf(seen.forced)).toMatchObject({ reason: "moved" });
  expect(tipOn(root, repo, "feature")).toBe(seen.moved);
});

test("a second push from one worktree builds on the first, and a forced one stays within its lease", async () => {
  const repo = seedOrigin(root, "acme/site");

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;
      const made = yield* checkouts.worktree({ repo, name: "t", run: one });

      write(made, "a.txt", "a");
      yield* checkouts.commit(made, { message: "One", run: one });
      yield* checkouts.push(made, {
        whose: Whose.Rewrite(),
        branch: "b",
        run: one,
        hold: false,
      });
      write(made, "b.txt", "b");
      yield* checkouts.commit(made, { message: "Two", run: one });
      yield* checkouts.push(made, {
        whose: Whose.Rewrite(),
        branch: "b",
        run: one,
        hold: false,
      });

      sh(made.path, ["reset", "--quiet", "--hard", "HEAD~1"]);
      write(made, "c.txt", "c");
      yield* checkouts.commit(made, { message: "Three", run: one });

      return {
        plain: yield* Effect.exit(
          checkouts.push(made, {
            whose: Whose.Rewrite(),
            branch: "b",
            run: one,
            hold: false,
          }),
        ),
        forced: yield* checkouts.push(made, {
          whose: Whose.Rewrite(),
          branch: "b",
          run: one,
          hold: false,
          force: true,
        }),
      };
    }),
  );

  expect(failureOf(seen.plain)).toMatchObject({ reason: "moved" });
  expect(seen.forced).toMatchObject({ sha: tipOn(root, repo, "b") });
  expect(messagesOn(root, repo, "b").slice(0, 3)).toEqual([
    "Three\n\nUpkeep-Run: run-one",
    "One\n\nUpkeep-Run: run-one",
    "Seed",
  ]);
});

test("pushMany lands every branch or none, each leased on its own tip", async () => {
  const repo = seedOrigin(root, "acme/site");
  const a0 = outsidePush(root, repo, "a", "a.txt", "a");
  const b0 = outsidePush(root, repo, "b", "b.txt", "b");

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;

      const a = yield* checkouts.worktree({
        repo,
        ref: "a",
        name: "a",
        run: one,
      });

      const b = yield* checkouts.worktree({
        repo,
        ref: "b",
        name: "b",
        run: one,
      });

      write(a, "a2.txt", "a2");
      yield* checkouts.commit(a, { message: "A2", run: one });
      write(b, "b2.txt", "b2");
      sh(b.path, ["add", "-A"]);
      sh(b.path, ["commit", "--quiet", "-m", "B2"]);

      const b1 = outsidePush(root, repo, "b", "other.txt", "x");

      const refused = yield* Effect.exit(
        checkouts.pushMany(
          one,
          [
            { worktree: a, branch: "a", expected: sha(a0) },
            { worktree: b, branch: "b", expected: sha(b0) },
          ],
          Whose.Rewrite(),
        ),
      );

      const afterRefusal = tipOn(root, repo, "a");

      const landed = yield* checkouts.pushMany(
        one,
        [
          { worktree: a, branch: "a", expected: sha(a0) },
          { worktree: b, branch: "b", expected: sha(b1) },
        ],
        Whose.Rewrite(),
      );

      return {
        refused,
        afterRefusal,
        landed,
        heads: [
          sh(a.path, ["rev-parse", "HEAD"]),
          sh(b.path, ["rev-parse", "HEAD"]),
        ],
      };
    }),
  );

  expect(failureOf(seen.refused)).toBeInstanceOf(PushRejected);
  expect(failureOf(seen.refused)).toMatchObject({
    reason: "moved",
    branch: "b",
  });
  expect(seen.afterRefusal).toBe(a0);
  expect(seen.landed.map((each) => each.sha)).toEqual(
    seen.heads.map((each) => sha(each)),
  );
  expect([tipOn(root, repo, "a"), tipOn(root, repo, "b")]).toEqual(seen.heads);
  expect(messagesOn(root, repo, "b")[0]).toBe("B2\n\nUpkeep-Run: run-one");
});

test("pushMany keeps a restacked stack a stack, with its own commits stamped and the trunk's left alone", async () => {
  const repo = seedOrigin(root, "acme/site");
  const bottom0 = outsidePush(root, repo, "s1", "one.txt", "1", "Layer one");
  const top0 = outsidePush(root, repo, "s2", "two.txt", "2", "Layer two", "s1");

  outsidePush(root, repo, "main", "trunk.txt", "t", "Trunk moves");

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;

      const a = yield* checkouts.worktree({
        repo,
        ref: "s1",
        name: "a",
        run: one,
      });

      const b = yield* checkouts.worktree({
        repo,
        ref: "s2",
        name: "b",
        run: one,
      });

      sh(a.path, ["rebase", "--quiet", "refs/remotes/origin/main"]);

      const rebased = sh(a.path, ["rev-parse", "HEAD"]);

      sh(b.path, ["rebase", "--quiet", "--onto", rebased, bottom0]);

      yield* checkouts.pushMany(
        one,
        [
          { worktree: b, branch: "s2", expected: sha(top0) },
          { worktree: a, branch: "s1", expected: sha(bottom0) },
        ],
        Whose.Rewrite(),
      );

      return rebased;
    }),
  );

  const bare = remote(repo);

  expect(sh(bare, ["merge-base", "--is-ancestor", "s1", "s2"])).toBe("");
  expect(tipOn(root, repo, "s1")).not.toBe(seen);
  expect(messagesOn(root, repo, "s2").slice(0, 4)).toEqual([
    "Layer two\n\nUpkeep-Run: run-one",
    "Layer one\n\nUpkeep-Run: run-one",
    "Trunk moves",
    "Seed",
  ]);
});

test("pushMany keeps a three-branch stack a stack when every layer's commits are rewritten at different times", async () => {
  const repo = seedOrigin(root, "acme/site");
  const bottom0 = outsidePush(root, repo, "s1", "one.txt", "1", "Layer one");

  const middle0 = outsidePush(
    root,
    repo,
    "s2",
    "two.txt",
    "2",
    "Layer two",
    "s1",
  );

  const top0 = outsidePush(
    root,
    repo,
    "s3",
    "three.txt",
    "3",
    "Layer three",
    "s2",
  );

  outsidePush(root, repo, "main", "trunk.txt", "t", "Trunk moves");

  const pinned = process.env.GIT_COMMITTER_DATE;
  let tick = Date.parse("2026-12-18T13:00:00Z");

  const clock = setInterval(() => {
    tick += 1000;
    process.env.GIT_COMMITTER_DATE = new Date(tick).toISOString();
  }, 1);

  try {
    await program(
      Effect.gen(function* () {
        const checkouts = yield* Checkouts;

        const a = yield* checkouts.worktree({
          repo,
          ref: "s1",
          name: "a",
          run: one,
        });

        const b = yield* checkouts.worktree({
          repo,
          ref: "s2",
          name: "b",
          run: one,
        });

        const c = yield* checkouts.worktree({
          repo,
          ref: "s3",
          name: "c",
          run: one,
        });

        sh(a.path, ["rebase", "--quiet", "refs/remotes/origin/main"]);
        sh(b.path, [
          "rebase",
          "--quiet",
          "--onto",
          sh(a.path, ["rev-parse", "HEAD"]),
          bottom0,
        ]);
        sh(c.path, [
          "rebase",
          "--quiet",
          "--onto",
          sh(b.path, ["rev-parse", "HEAD"]),
          middle0,
        ]);

        yield* checkouts.pushMany(
          one,
          [
            { worktree: c, branch: "s3", expected: sha(top0) },
            { worktree: a, branch: "s1", expected: sha(bottom0) },
            { worktree: b, branch: "s2", expected: sha(middle0) },
          ],
          Whose.Rewrite(),
        );
      }),
    );
  } finally {
    clearInterval(clock);

    if (pinned === undefined) delete process.env.GIT_COMMITTER_DATE;
    else process.env.GIT_COMMITTER_DATE = pinned;
  }

  const bare = remote(repo);

  expect(sh(bare, ["merge-base", "--is-ancestor", "s1", "s2"])).toBe("");
  expect(sh(bare, ["merge-base", "--is-ancestor", "s2", "s3"])).toBe("");
  expect(messagesOn(root, repo, "s3").slice(0, 5)).toEqual([
    "Layer three\n\nUpkeep-Run: run-one",
    "Layer two\n\nUpkeep-Run: run-one",
    "Layer one\n\nUpkeep-Run: run-one",
    "Trunk moves",
    "Seed",
  ]);
});

test("a worktree outlives its scope while kept, is found again, and goes when released", async () => {
  const repo = seedOrigin(root, "acme/site");

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;

      const made = yield* Effect.scoped(
        Effect.gen(function* () {
          const inner = yield* checkouts.worktree({
            repo,
            name: "k",
            run: one,
          });

          yield* checkouts.keep(
            inner,
            DateTime.makeUnsafe(Date.parse("2026-12-19T12:00:00Z")),
          );

          return inner;
        }),
      );

      const stillThere = existsSync(made.path);
      const found = yield* checkouts.open(made.path);

      yield* checkouts.release(made);

      return {
        made,
        stillThere,
        found,
        gone: !existsSync(made.path),
        missing: yield* Effect.exit(checkouts.open(made.path)),
      };
    }),
  );

  expect(seen.stillThere).toBe(true);
  expect(seen.found).toEqual(seen.made);
  expect(seen.gone).toBe(true);
  expect(failureOf(seen.missing)).toBeInstanceOf(NotKept);
  expect(listedWorktrees(root, repo)).toEqual([]);
});

test.skipIf(!bwrapStarts)(
  "removing a worktree, or sweeping one, ends what runs there and forgets its mark",
  async () => {
    const repo = seedOrigin(root, "acme/site");
    const marker = `${root}/marker`;

    mkdirSync(marker, { recursive: true });

    // As a run's dev server, started by its shell and left
    const leave = (path: string, seconds: string) =>
      Bun.spawnSync([
        "/usr/bin/bwrap",
        ...bwrapOptions(marker, process.env, path),
        "sh",
        "-c",
        `setsid sleep ${seconds} >/dev/null 2>&1 &`,
      ]);

    const seen = await program(
      Effect.gen(function* () {
        const checkouts = yield* Checkouts;

        const removed = yield* Effect.scoped(
          Effect.gen(function* () {
            const inner = yield* checkouts.worktree({
              repo,
              name: "removed",
              outside: "a nightly update",
            });

            leave(inner.path, "65.5");

            return { path: inner.path, marked: isClean(inner.path) };
          }),
        );

        const swept = yield* Effect.scoped(
          Effect.gen(function* () {
            const inner = yield* checkouts.worktree({
              repo,
              name: "swept",
              outside: "a nightly update",
            });

            yield* checkouts.keep(
              inner,
              DateTime.makeUnsafe(Date.parse("2026-12-18T13:00:00Z")),
            );
            leave(inner.path, "66.5");

            return { path: inner.path, marked: isClean(inner.path) };
          }),
        );

        yield* TestClock.adjust("3 hours");
        yield* checkouts.sweep();

        return { removed, swept };
      }),
    );

    for (const [each, seconds] of [
      [seen.removed, "65.5"],
      [seen.swept, "66.5"],
    ] as const) {
      expect(each.marked).toBe(true);
      expect(existsSync(each.path)).toBe(false);
      expect(isClean(each.path)).toBe(false);
      expect(
        Bun.spawnSync(["/usr/bin/pgrep", "-fx", `sleep ${seconds}`]).exitCode,
      ).toBe(1);
    }
  },
);

test("the sweep removes a kept worktree past its until, never one a scope holds", async () => {
  const repo = seedOrigin(root, "acme/site");

  const hours = (count: number) =>
    DateTime.makeUnsafe(Date.parse("2026-12-18T12:00:00Z") + count * 3_600_000);

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;

      const kept = (name: string, until: number) =>
        Effect.scoped(
          Effect.gen(function* () {
            const inner = yield* checkouts.worktree({ repo, name });

            yield* checkouts.keep(inner, hours(until));

            return inner;
          }),
        );

      const soon = yield* kept("soon", 2);
      const later = yield* kept("later", 40);
      const open = yield* checkouts.worktree({ repo, name: "open" });
      const paths = [soon, later, open].map((each) => each.path);

      yield* TestClock.adjust("3 hours");

      const early = yield* checkouts.sweep();
      const afterEarly = paths.map((each) => existsSync(each));

      yield* TestClock.adjust("40 hours");

      const late = yield* checkouts.sweep();
      const afterLate = paths.map((each) => existsSync(each));

      return { early, afterEarly, late, afterLate };
    }),
  );

  expect(seen.early).toEqual({ worktrees: 1, mirrors: 0 });
  expect(seen.afterEarly).toEqual([false, true, true]);
  expect(seen.late).toEqual({ worktrees: 1, mirrors: 0 });
  expect(seen.afterLate).toEqual([false, false, true]);
});

test("a worktree a run left behind is removed at the next start once it is a day old", async () => {
  const repo = seedOrigin(root, "acme/site");

  const left = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;

      return yield* checkouts
        .worktree({ repo, name: "died" })
        .pipe(Effect.provideService(Scope.Scope, Scope.makeUnsafe()));
    }),
  );

  const hour = 3_600_000;

  await Effect.runPromise(
    Effect.scoped(Effect.void).pipe(
      Effect.provide(layer(root, { now: start + 23 * hour })),
    ),
  );

  expect(existsSync(left.path)).toBe(true);

  await Effect.runPromise(
    Effect.scoped(Effect.void).pipe(
      Effect.provide(layer(root, { now: start + 25 * hour })),
    ),
  );

  expect(existsSync(left.path)).toBe(false);
  expect(listedWorktrees(root, repo)).toEqual([]);
});

test("a mirror unused for 30 days is deleted at the next start, and cloned again when needed", async () => {
  const repo = seedOrigin(root, "acme/site");
  const day = 24 * 3_600_000;

  const path = await program(
    Effect.flatMap(Checkouts, (checkouts) => checkouts.mirror(repo)),
  );

  await Effect.runPromise(
    Effect.scoped(Effect.void).pipe(
      Effect.provide(layer(root, { now: start + 29 * day })),
    ),
  );

  expect(existsSync(path)).toBe(true);

  await Effect.runPromise(
    Effect.scoped(Effect.void).pipe(
      Effect.provide(layer(root, { now: start + 31 * day })),
    ),
  );

  expect(existsSync(path)).toBe(false);

  const again = await program(
    Effect.flatMap(Checkouts, (checkouts) => checkouts.mirror(repo)),
  );

  expect(again).toBe(path);
  expect(existsSync(path)).toBe(true);
});

test("install checks out the submodules, and leaves empty one it can't fetch", async () => {
  const repo = seedOrigin(root, "acme/site");
  const library = seedOrigin(root, "acme/a-lib");
  const gone = seedOrigin(root, "acme/gone");
  const clone = `${root}/submodules`;
  const warnings: Array<string> = [];

  // What points git at the origins on disk instead of GitHub
  const offline = {
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.file://${root}/origins/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
  };

  Object.assign(process.env, offline);

  try {
    sh(root, ["clone", "--quiet", remote(repo), clone]);

    for (const [folder, url] of [
      ["a-gone", gone],
      ["a-lib", library],
    ])
      sh(clone, [
        "submodule",
        "--quiet",
        "add",
        `https://github.com/${url}.git`,
        folder ?? "",
      ]);

    sh(clone, ["commit", "--quiet", "-m", "Add submodules"]);
    sh(clone, ["push", "--quiet", "origin", "HEAD:refs/heads/main"]);
    rmSync(remote(gone), { recursive: true });

    const made = await program(
      Effect.gen(function* () {
        const checkouts = yield* Checkouts;
        const made = yield* checkouts.worktree({ repo, name: "i" });

        yield* checkouts.install(made).pipe(
          Effect.provide(
            Logger.layer([
              Logger.make(({ message }) => {
                warnings.push(String(message));
              }),
            ]),
          ),
        );

        const installed = existsSync(`${made.path}/a-lib/README.md`);
        const bumped = "b".repeat(40);

        // As a merge that brings a bump nothing can fetch leaves the index
        sh(made.path, [
          "update-index",
          "--cacheinfo",
          `160000,${bumped},a-lib`,
        ]);
        yield* checkouts.checkoutSubmodules(made);
        yield* checkouts.commit(made, { message: "Merge", run: one });

        expect(sh(made.path, ["rev-parse", "HEAD:a-lib"]).trim()).toBe(bumped);

        // Checked out again, then a bump with no `.gitmodules` entry, which `deinit` refuses
        const libraryHead = sh(remote(library), ["rev-parse", "main"]).trim();
        const again = "c".repeat(40);

        sh(made.path, [
          "update-index",
          "--cacheinfo",
          `160000,${libraryHead},a-lib`,
        ]);
        yield* checkouts.checkoutSubmodules(made);
        writeFileSync(`${made.path}/.gitmodules`, "");
        sh(made.path, ["update-index", "--cacheinfo", `160000,${again},a-lib`]);
        yield* checkouts.checkoutSubmodules(made);
        yield* checkouts.commit(made, { message: "Merge again", run: one });

        expect(sh(made.path, ["rev-parse", "HEAD:a-lib"]).trim()).toBe(again);

        return installed;
      }),
    );

    expect(made).toBe(true);
    expect(warnings).toEqual([
      expect.stringContaining(
        "acme/site: couldn't check out the submodule a-gone",
      ),
    ]);
  } finally {
    for (const name of Object.keys(offline)) delete process.env[name];
  }
});

test("a failed install says which command and why", async () => {
  const repo = seedOrigin(root, "acme/site");

  const result = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;
      const made = yield* checkouts.worktree({ repo, name: "i" });

      write(made, "package.json", "{}");
      write(made, "package-lock.json", "{ not json");

      return yield* Effect.exit(checkouts.install(made));
    }),
  );

  expect(failureOf(result)).toBeInstanceOf(InstallFailed);
  expect(failureOf(result)).toMatchObject({ command: "npm ci" });
});

test("a repository the remote answers 404 for is told apart from one it can't serve", async () => {
  let status = 404;

  const server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(status === 404 ? "Repository not found." : "Server error", {
        status,
      }),
  });

  const clone = () =>
    Effect.runPromise(
      Effect.flatMap(Checkouts, (checkouts) =>
        checkouts.mirror(repoSlug("acme/gone")),
      ).pipe(
        Effect.flip,
        Effect.map(
          (error) =>
            Predicate.isTagged(error, "GitFailed") && isRepositoryGone(error),
        ),
        Effect.provide(layer(root, { remote: `${server.url}{repo}.git` })),
      ),
    );

  const missing = await clone();

  status = 500;

  const broken = await clone();

  await server.stop(true);

  expect([missing, broken]).toEqual([true, false]);
});

/** `me/site` as a fork of `acme/site`, with the user's commit on `feature` and the base's ref for pull request 1. */
const seedFork = () => {
  const repo = seedOrigin(root, "acme/site");
  const fork = repoSlug("me/site");

  sh(root, [
    "clone",
    "--quiet",
    "--bare",
    originOf(root, repo),
    originOf(root, fork),
  ]);

  const theirs = outsidePush(root, fork, "feature", "f.txt", "f");

  return { repo, fork, theirs, sync: () => syncPull(repo, fork) };
};

const syncPull = (repo: string, fork: string) =>
  sh(originOf(root, repo), [
    "fetch",
    "--quiet",
    originOf(root, fork),
    "+refs/heads/feature:refs/pull/1/head",
  ]);

test("a fork's pull request is pushed to the fork as the user, stamping only the run's commits", async () => {
  const { repo, fork, sync } = seedFork();
  const asked: Array<string> = [];

  sync();

  const auth = Layer.succeed(
    GitAuth,
    GitAuth.of({
      token: ({ repo: of, use, asUser }) => {
        asked.push(`${of}:${use}${asUser === true ? ":user" : ""}`);

        return Effect.succeed(
          asUser === true ? Option.some(Redacted.make("user")) : Option.none(),
        );
      },
      coAuthor: () => Effect.succeed(Option.none()),
    }),
  );

  let moved = "";
  let later = "";

  const seen = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const checkouts = yield* Checkouts;

        const made = yield* checkouts.worktree({
          repo,
          ref: "refs/pull/1/head",
          name: "f",
          run: one,
        });

        // The user pushes again while a fix is held, and the fix is put on top
        moved = outsidePush(root, fork, "feature", "g.txt", "g");
        sync();
        yield* checkouts.fetchRef(repo, "refs/pull/1/head");
        sh(made.path, ["checkout", "--quiet", "--detach", moved]);
        write(made, "fix.txt", "fix");
        sh(made.path, ["add", "-A"]);
        sh(made.path, ["commit", "--quiet", "-m", "Fix"]);

        const move = { worktree: made, branch: "feature", target: fork };

        const would = yield* checkouts.push(made, {
          whose: Whose.Rewrite(),
          branch: "feature",
          target: fork,
          run: one,
          hold: true,
        });

        const landed = yield* checkouts.pushMany(
          one,
          [{ ...move, expected: sha(moved) }],
          Whose.Rewrite(),
        );

        const head = sh(made.path, ["rev-parse", "HEAD"]);

        // And moves the fork once more before the next push
        later = outsidePush(root, fork, "feature", "h.txt", "h");
        write(made, "more.txt", "more");
        yield* checkouts.commit(made, { message: "More", run: one });

        const stale = yield* Effect.exit(
          checkouts.pushMany(
            one,
            [{ ...move, expected: sha(head) }],
            Whose.Rewrite(),
          ),
        );

        return { would, stale, landed, head };
      }),
    ).pipe(Effect.provide(layer(root, { auth }))),
  );

  expect(seen.would).toMatchObject({
    title: expect.stringContaining("to me/site feature"),
  });
  expect(seen.landed[0]).toMatchObject({ repo: fork, sha: sha(seen.head) });
  expect(failureOf(seen.stale)).toMatchObject({ reason: "moved" });
  expect(tipOn(root, fork, "feature")).toBe(later);
  expect(tipOn(root, repo, "feature")).toBeUndefined();
  expect(sh(originOf(root, fork), ["rev-parse", `${seen.head}^`])).toBe(moved);
  expect(messagesOn(root, fork, "feature")).toContain(
    "Fix\n\nUpkeep-Run: run-one",
  );
  // Pushed as the user, never with the token either repository's pushes get, such as the App's
  expect(asked).toContain("me/site:push:user");
  expect(asked.filter((each) => each.includes(":push"))).toEqual([
    "me/site:push:user",
    "me/site:push:user",
  ]);
});

test("a push to a fork fails when the user's login can't be read", async () => {
  const { repo, fork, theirs, sync } = seedFork();

  sync();

  const seen = await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;

      const made = yield* checkouts.worktree({
        repo,
        ref: "refs/pull/1/head",
        name: "f",
        run: one,
      });

      write(made, "fix.txt", "fix");
      yield* checkouts.commit(made, { message: "Fix", run: one });

      return yield* Effect.exit(
        checkouts.pushMany(
          one,
          [
            {
              worktree: made,
              branch: "feature",
              target: fork,
              expected: sha(theirs),
            },
          ],
          Whose.Rewrite(),
        ),
      );
    }),
  );

  expect(failureOf(seen)).toMatchObject({
    message: expect.stringContaining("your own GitHub login"),
  });
  expect(tipOn(root, fork, "feature")).toBe(theirs);
});

test("a push to a fork never drops or rewrites what's on its branch", async () => {
  const { repo, fork, theirs, sync } = seedFork();

  sync();

  const seen = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const checkouts = yield* Checkouts;

        const made = yield* checkouts.worktree({
          repo,
          ref: "refs/pull/1/head",
          name: "f",
          run: one,
        });

        const move = {
          worktree: made,
          branch: "feature",
          target: fork,
          expected: sha(theirs),
        };

        sh(made.path, ["commit", "--quiet", "--amend", "-m", "Rewritten"]);

        return yield* Effect.exit(
          checkouts.pushMany(one, [move], Whose.Rewrite()),
        );
      }),
    ).pipe(Effect.provide(layer(root, { auth: layerUser }))),
  );

  expect(failureOf(seen)).toMatchObject({
    reason: "moved",
    repo: fork,
    message: "non-fast-forward",
  });
  expect(tipOn(root, fork, "feature")).toBe(theirs);
});

test("an automatic push credits the bot once on what the run wrote, never on a commit written again", async () => {
  const repo = seedOrigin(root, "acme/site");

  outsidePush(root, repo, "feature", "a.txt", "a", "Theirs first");
  const theirs = outsidePush(root, repo, "feature", "b.txt", "b", "Theirs");

  outsidePush(root, repo, "main", "m.txt", "m", "Main moves");

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const checkouts = yield* Checkouts;

        const made = yield* checkouts.worktree({
          repo,
          ref: "feature",
          name: "agent",
          run: one,
        });

        // The agent rebases their two commits, rewords the second, and adds its own
        sh(made.path, ["rebase", "--quiet", "origin/main"]);
        sh(made.path, ["commit", "--quiet", "--amend", "-m", "Reworded"]);
        write(made, "fix.txt", "fix");
        yield* checkouts.commit(made, {
          message: "Fix\n\nCo-authored-by: Ann <ann@example.test>",
          run: one,
        });

        const push = () =>
          checkouts.push(made, {
            whose: Whose.Automatic({ since: [theirs] }),
            branch: "feature",
            run: one,
            hold: false,
            force: true,
          });

        yield* push();
        yield* push();
      }),
    ).pipe(Effect.provide(layer(root, { auth: layerApp }))),
  );

  const [fix, reworded, first] = messagesOn(root, repo, "feature");

  expect(fix).toBe(
    `Fix\n\nCo-authored-by: Ann <ann@example.test>\nUpkeep-Run: run-one\nCo-authored-by: ${bot}`,
  );
  expect(reworded).toBe("Reworded\n\nUpkeep-Run: run-one");
  expect(first).toBe("Theirs first\n\nUpkeep-Run: run-one");
});

test("a commit finished with `git commit` on a rebase's conflict is still not the bot's", async () => {
  const repo = seedOrigin(root, "acme/site");

  const theirs = outsidePush(root, repo, "feature", "a.txt", "a", "Theirs");

  outsidePush(root, repo, "main", "a.txt", "m", "Main moves");

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const checkouts = yield* Checkouts;

        const made = yield* checkouts.worktree({
          repo,
          ref: "feature",
          name: "agent",
          run: one,
        });

        // It takes a new author, as somebody's commit written again
        tryGit(made.path, ["rebase", "--quiet", "origin/main"]);
        write(made, "a.txt", "both");
        sh(made.path, ["add", "a.txt"]);
        sh(made.path, ["commit", "--quiet", "-m", "Theirs"]);
        sh(made.path, ["rebase", "--continue"]);

        yield* checkouts.push(made, {
          whose: Whose.Automatic({ since: [theirs] }),
          branch: "feature",
          run: one,
          hold: false,
          force: true,
        });
      }),
    ).pipe(Effect.provide(layer(root, { auth: layerApp }))),
  );

  expect(messagesOn(root, repo, "feature")[0]).toBe(
    "Theirs\n\nUpkeep-Run: run-one",
  );
});

test("an install leaves the folder no file shared with another", async () => {
  const repo = seedOrigin(root, "acme/site");
  const outside = `${root}/outside-file`;

  writeFileSync(outside, "clean");

  await program(
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;
      const made = yield* checkouts.worktree({ repo, name: "own" });

      linkSync(outside, `${made.path}/linked`);
      yield* checkouts.install(made);
      writeFileSync(`${made.path}/linked`, "changed");
    }),
  );

  expect(readFileSync(outside, "utf8")).toBe("clean");
});
