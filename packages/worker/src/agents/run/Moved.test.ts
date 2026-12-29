/**
 * What a run does when the push of its rebase is refused because the branch
 * moved, over real git with bare origins: another run (or anyone) pushed the
 * same rebase, so there's nothing left to do; someone pushed a commit on top
 * of the branch, so the rebase is redone from the new tip and pushed; the new
 * commit conflicts with the parent, so it's left for the next firing and
 * nothing is overwritten. Only a moved-branch refusal is one of these.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- fixtures need synchronous real git and files, outside the code under test */
import {
  afterEach,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { RunId, type RepoSlug } from "@upkeep/api/ids";
import {
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Schema,
  type Scope,
} from "effect";
import {
  Checkouts,
  PushRejected,
  type Worktree,
} from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import {
  layer,
  messagesOn,
  originOf,
  outsidePush,
  removeRoot,
  seedOrigin,
  sh,
  tempRoot,
  tipOn,
} from "../../checkouts/testing.ts";
import { branchMoved } from "../../steps/drift/Problem.ts";
import { type Input, settle } from "./Moved.ts";
import { Whose } from "../../checkouts/Checkouts.ts";

const one = Schema.decodeUnknownSync(RunId)("run-one");

let root = "";

setDefaultTimeout(30_000);

beforeEach(() => {
  root = tempRoot();
});

afterEach(() => removeRoot(root));

const program = <A, E>(
  body: Effect.Effect<A, E, Checkouts | BunServices.BunServices | Scope.Scope>,
) =>
  Effect.runPromise(
    Effect.scoped(body).pipe(
      Effect.provide(Layer.merge(layer(root), BunServices.layer)),
    ),
  );

/**
 * A follower branch with one commit of its own, `main` moving on, and the
 * agent's rebase of the follower onto it in a checkout of the follower: the
 * state a run is in when it goes to push.
 */
const rebased = (repo: RepoSlug) =>
  Effect.gen(function* () {
    const checkouts = yield* Checkouts;

    outsidePush(root, repo, "follower", "own.txt", "own");

    const made = yield* checkouts.worktree({
      repo,
      ref: "follower",
      name: "r",
      run: one,
    });

    const parent = outsidePush(root, repo, "main", "parent.txt", "parent");

    yield* checkouts.mirror(made.repo);

    sh(made.path, ["rebase", "--quiet", "refs/remotes/origin/main"]);

    return { made, parent };
  });

const pushRebase = (made: Worktree) =>
  Effect.gen(function* () {
    const checkouts = yield* Checkouts;

    return yield* Effect.exit(
      checkouts.push(made, {
        whose: Whose.Rewrite(),
        branch: "follower",
        run: one,
        hold: false,
        force: true,
        stamp: "head",
      }),
    );
  });

const wasMoved = (exit: Exit.Exit<unknown, unknown>) => {
  const error = Option.getOrUndefined(Exit.findErrorOption(exit));

  return error instanceof PushRejected && branchMoved(error);
};

const settleIn = (input: Input) =>
  Effect.gen(function* () {
    const checkouts = yield* Checkouts;
    const git = yield* Git.make;
    const fs = yield* FileSystem.FileSystem;

    return yield* settle({ checkouts, git, fs }, input);
  });

test("a push refused because another run pushed the same rebase is a moved branch with nothing left to do", async () => {
  const repo = seedOrigin(root, "acme/site");

  const seen = await program(
    Effect.gen(function* () {
      const { made, parent } = yield* rebased(repo);

      // Another run rebased the same branch onto the same parent and pushed first
      const own = sh(made.path, ["rev-parse", "HEAD"]);

      sh(made.path, ["commit", "--quiet", "--amend", "-m", "Own, other run"]);
      sh(made.path, [
        "push",
        "--quiet",
        "--force",
        originOf(root, repo),
        "HEAD:refs/heads/follower",
      ]);
      sh(made.path, ["reset", "--quiet", "--hard", own]);

      const before = tipOn(root, repo, "follower");
      const refused = yield* pushRebase(made);

      return {
        before,
        moved: wasMoved(refused),
        settled: yield* settleIn({
          worktree: made,
          branch: "follower",
          parent: "main",
          wanted: parent,
          run: one,
        }),
      };
    }),
  );

  expect(seen.moved).toBe(true);
  expect(seen.settled).toMatchObject({ kind: "current", tip: seen.before });
  expect(tipOn(root, repo, "follower")).toBe(seen.before ?? "");
});

test("a push refused because someone pushed a commit on the branch is redone on the new tip, and lands", async () => {
  const repo = seedOrigin(root, "acme/site");

  const seen = await program(
    Effect.gen(function* () {
      const { made, parent } = yield* rebased(repo);

      outsidePush(root, repo, "follower", "mine.txt", "mine", "Mine");

      const refused = yield* pushRebase(made);

      return {
        parent,
        moved: wasMoved(refused),
        settled: yield* settleIn({
          worktree: made,
          branch: "follower",
          parent: "main",
          wanted: parent,
          run: one,
        }),
      };
    }),
  );

  const tip = tipOn(root, repo, "follower") ?? "";

  expect(seen.moved).toBe(true);
  expect(seen.settled).toMatchObject({ kind: "landed" });
  expect(
    seen.settled.kind === "landed" ? String(seen.settled.pushed.sha) : "",
  ).toBe(tip);
  expect(
    sh(originOf(root, repo), ["merge-base", "--is-ancestor", seen.parent, tip]),
  ).toBe("");
  expect(
    messagesOn(root, repo, "follower").map((message) => message.split("\n")[0]),
  ).toEqual(["Mine", "outside own.txt", "outside parent.txt", "Seed"]);
});

test("a commit on the branch that conflicts with the parent is left for the next firing, and nothing is overwritten", async () => {
  const repo = seedOrigin(root, "acme/site");

  const seen = await program(
    Effect.gen(function* () {
      const { made, parent } = yield* rebased(repo);

      outsidePush(root, repo, "main", "shared.txt", "parent\n");
      outsidePush(root, repo, "follower", "shared.txt", "mine\n");

      const theirs = tipOn(root, repo, "follower");

      yield* pushRebase(made);

      return {
        theirs,
        settled: yield* settleIn({
          worktree: made,
          branch: "follower",
          parent: "main",
          wanted: parent,
          run: one,
        }),
      };
    }),
  );

  expect(seen.settled).toMatchObject({ kind: "gave-up" });
  expect(tipOn(root, repo, "follower")).toBe(seen.theirs ?? "");
});

test("only a refusal because the branch moved is one a run looks at again", () => {
  const rejected = (reason: PushRejected["reason"], message = "") =>
    new PushRejected({ repo: "acme/site", branch: "b", reason, message });

  expect(branchMoved(rejected("moved", "[rejected] (stale info)"))).toBe(true);

  for (const reason of ["protected", "denied", "other"] as const)
    expect(branchMoved(rejected(reason))).toBe(false);
});

test("a remote refusing a non-fast-forward is not a moved branch, and fails the push", async () => {
  const repo = seedOrigin(root, "acme/site");

  sh(originOf(root, repo), ["config", "receive.denyNonFastForwards", "true"]);

  const refused = await program(
    Effect.gen(function* () {
      const { made } = yield* rebased(repo);

      return yield* pushRebase(made);
    }),
  );

  const error = Option.getOrUndefined(Exit.findErrorOption(refused));

  expect(Exit.isFailure(refused)).toBe(true);
  expect(error).toBeInstanceOf(PushRejected);
  expect(error instanceof PushRejected && error.reason).toBe("moved");
  expect(wasMoved(refused)).toBe(false);
});
