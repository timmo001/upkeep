/**
 * Which repositories a drift run looks at, and what it reads of each from the
 * repository's mirror without checking anything out: the input's repository,
 * else the one the run was fired for, else every tracked repository. A file
 * is read from the default branch's tip as of the mirror's last fetch.
 */
import type { RepoSlug } from "@upkeep/api/ids";
import { Fired } from "@upkeep/api/runs/Schema";
import type { StepInput } from "@upkeep/api/steps";
import { Effect, Option, Result } from "effect";
import { Checkouts } from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { Tracked } from "../../runtime/Tracked.ts";
import { ofCheckouts, ofGit, RepoProblem } from "./Problem.ts";
import { decode, type Tooling, toolingFile } from "./tooling.ts";

const head = "refs/remotes/origin/HEAD";

/** The repository a firing was for, when it was for one. */
export const firedRepo = (fired: Fired) =>
  Fired.match(fired, {
    Schedule: () => undefined,
    GitHub: ({ repo }) => repo,
    Upkeep: ({ repo }) => repo,
    ByHand: ({ repo }) => repo,
    TryIt: ({ repo }) => repo,
  });

export const targets = Effect.fn("drift.targets")(function* (
  input: StepInput<"drift">,
) {
  if (input.repo !== undefined) return [input.repo];

  const current = yield* CurrentRun;
  const fired = firedRepo(current.fired);

  if (fired !== undefined) return [fired];

  const tracked = yield* Tracked;

  return yield* tracked.repos();
});

/** The repository's mirror, fetched. */
export const mirrorOf = Effect.fn("drift.mirror")(function* (repo: RepoSlug) {
  const checkouts = yield* Checkouts;

  return yield* checkouts.mirror(repo).pipe(Effect.mapError(ofCheckouts));
});

/** The default branch's name, as the mirror last saw it. */
export const defaultBranch = Effect.fn("drift.defaultBranch")(function* (
  mirror: string,
) {
  const git = yield* Git.make;

  const out = yield* git
    .run(["symbolic-ref", "--short", head], { cwd: mirror })
    .pipe(Effect.mapError(ofGit));

  return out.trim().replace(/^origin\//, "");
});

/** A file at the default branch's tip, or none when it isn't there. */
export const fileAtHead = Effect.fn("drift.fileAtHead")(function* (
  mirror: string,
  file: string,
) {
  const git = yield* Git.make;
  const cwd = { cwd: mirror };

  const listed = yield* git
    .run(["ls-tree", "--name-only", head, "--", file], cwd)
    .pipe(Effect.mapError(ofGit));

  if (listed.trim() === "") return Option.none<string>();

  const text = yield* git
    .run(["show", `${head}:${file}`], cwd)
    .pipe(Effect.mapError(ofGit));

  return Option.some(text);
});

/**
 * The repository's `tooling.yml`, or none when it has none. One that doesn't
 * decode is the repository's own problem.
 */
export const readTooling = Effect.fn("drift.readTooling")(function* (
  repo: RepoSlug,
  mirror: string,
) {
  const text = yield* fileAtHead(mirror, toolingFile);

  if (Option.isNone(text)) return Option.none<Tooling>();

  const decoded = decode(text.value);

  if (Result.isFailure(decoded))
    return yield* new RepoProblem({
      message: `${repo} ${decoded.failure.message}`,
    });

  return Option.some(decoded.success);
});
