/**
 * Where an agent works: a worktree of the repository from W4's Checkouts, or
 * an empty scratch folder under the XDG cache directory. It lives until the
 * scope closes and is then removed, unless `keep` lets it outlive the scope
 * for a week: for a run that ended held (his say is needed and the session
 * stays open on it), and for the next attempt after a hand-back or a failure.
 */
import type { RepoSlug, RunId } from "@upkeep/api/ids";
import { uncover } from "./RunSettings.ts";
import { StepFailed } from "@upkeep/api/steps";
import {
  Clock,
  Config,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Path,
  Predicate,
  Random,
  Ref,
  type Scope,
} from "effect";
import { Checkouts, type Worktree } from "../../checkouts/Checkouts.ts";
import { isRepositoryGone } from "../../checkouts/Git.ts";
import { clean } from "../../checkouts/paths.ts";

export const keepFor = Duration.days(7);

/** How a failure says a checkout's repository is gone, for what can carry on without one. */
export const repositoryGone = "The repository is gone";

export interface Workspace {
  readonly kind: "checkout" | "scratch";
  readonly path: string;
  readonly worktree?: Worktree;
  /** An earlier attempt of the request left it, with whatever it had done there. */
  readonly adopted?: true;
  /** Lets the workspace outlive its scope, for a run that ended held. */
  readonly keep: Effect.Effect<void>;
}

export interface OpenInput {
  readonly kind: "checkout" | "scratch";
  /** Needed for a checkout. */
  readonly repo?: RepoSlug;
  /** A branch, `refs/pull/<n>/head` or a SHA; the default branch's tip when absent. */
  readonly ref?: string;
  readonly name: string;
  readonly run: RunId;
}

const cacheDirectory = Config.String("XDG_CACHE_HOME").pipe(
  Config.orElse(() =>
    Config.String("HOME").pipe(Config.map((home) => `${home}/.cache`)),
  ),
);

const failed = (message: string, transient: boolean) =>
  new StepFailed({ step: "agent", message, transient });

export const make = Effect.gen(function* () {
  const checkouts = yield* Checkouts;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  /** A checkout's workspace: kept for a week when the run ends held. */
  const of = (worktree: Worktree) =>
    ({
      kind: "checkout",
      path: worktree.path,
      worktree,
      keep: Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;

        yield* checkouts.keep(
          worktree,
          DateTime.makeUnsafe(now + Duration.toMillis(keepFor)),
        );
      }),
    }) satisfies Workspace;

  const checkout = Effect.fnUntraced(function* (input: OpenInput) {
    if (input.repo === undefined)
      return yield* failed("A checkout workspace needs a repository", false);

    const worktree = yield* checkouts
      .worktree({
        repo: input.repo,
        ...(input.ref !== undefined && { ref: input.ref }),
        name: input.name,
        run: input.run,
      })
      .pipe(
        Effect.mapError((error) => {
          const message = `Couldn't check out ${input.repo}: ${error.message}`;
          const git = Predicate.isTagged(error, "GitFailed");

          return git && isRepositoryGone(error)
            ? failed(`${repositoryGone}: ${message}`, false)
            : failed(message, git);
        }),
      );

    return of(worktree);
  });

  /** A worktree kept for a held review, found again by its path. */
  const reopen = Effect.fnUntraced(function* (target: string) {
    const worktree = yield* checkouts
      .open(target)
      .pipe(
        Effect.mapError(() =>
          failed(`The worktree ${target} isn't kept any more`, false),
        ),
      );

    return of(worktree);
  });

  /**
   * The workspace an earlier attempt of the request kept, taken up again:
   * removed when the scope closes, unless it's kept once more. Fails when it
   * isn't there, which the caller takes as no workspace to take up.
   */
  const adopt = Effect.fnUntraced(function* (found: {
    readonly kind: "checkout" | "scratch";
    readonly path: string;
  }) {
    const kept = yield* Ref.make(false);

    if (found.kind === "scratch") {
      if (
        !(yield* fs.exists(found.path).pipe(Effect.orElseSucceed(() => false)))
      )
        return yield* failed(`The folder ${found.path} isn't there`, false);

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          if (yield* Ref.get(kept)) return;

          yield* uncover(found.path);
          yield* fs.remove(found.path, { recursive: true, force: true });
        }).pipe(Effect.ignore),
      );

      return {
        kind: "scratch",
        path: found.path,
        adopted: true,
        keep: Ref.set(kept, true),
      } satisfies Workspace;
    }

    const worktree = yield* checkouts
      .open(found.path)
      .pipe(
        Effect.mapError(() =>
          failed(`The worktree ${found.path} isn't kept any more`, false),
        ),
      );

    yield* Effect.addFinalizer(() =>
      Effect.suspend(() =>
        Ref.get(kept).pipe(
          Effect.flatMap((again) =>
            again ? Effect.void : checkouts.release(worktree),
          ),
        ),
      ).pipe(Effect.ignore),
    );

    const workspace = of(worktree);

    return {
      ...workspace,
      adopted: true,
      keep: workspace.keep.pipe(Effect.andThen(Ref.set(kept, true))),
    } satisfies Workspace;
  });

  const scratch = Effect.fnUntraced(function* (input: OpenInput) {
    const kept = yield* Ref.make(false);

    const cache = yield* cacheDirectory.pipe(
      Effect.mapError((error) => failed(error.message, false)),
    );

    const id = (yield* Random.nextIntBetween(0, 0xfffffffe))
      .toString(16)
      .padStart(8, "0");

    const directory = path.join(
      cache,
      "upkeep",
      "scratch",
      `${clean(input.name)}-${id}`,
    );

    yield* Effect.acquireRelease(
      fs
        .makeDirectory(directory, { recursive: true })
        .pipe(
          Effect.mapError((error) =>
            failed(`Couldn't make ${directory}: ${error.message}`, false),
          ),
        ),
      () =>
        Effect.gen(function* () {
          if (yield* Ref.get(kept)) return;

          yield* uncover(directory);
          yield* fs.remove(directory, { recursive: true, force: true });
        }).pipe(Effect.ignore),
    );

    return {
      kind: "scratch",
      path: directory,
      keep: Ref.set(kept, true),
    } satisfies Workspace;
  });

  const open = (
    input: OpenInput,
  ): Effect.Effect<Workspace, StepFailed, Scope.Scope> =>
    input.kind === "checkout" ? checkout(input) : scratch(input);

  return { open, reopen, of, adopt };
});
