/**
 * Binding, a pure module: a firing's `Bindings`, and the definition's steps
 * with them filled in. Runs calls it when it queues a run, so a claimed run
 * carries its steps ready to run. Named here for the Runs part (S7) to
 * implement and property-test; the definition parser (S6) reads `bindable`
 * to check that a step left unfilled has a trigger that can fill it.
 *
 * `bindingsOf` takes each field from the firing as it carries it: a GitHub
 * event's repository, commit, branch, pull request, workflow, package,
 * version and actor; an Upkeep event's repository, package, version and
 * payload; by hand and Try it, what he gave. A schedule binds nothing.
 *
 * `bind` fills only the `bindable` fields a step leaves out, never one the
 * definition set, and fails naming the first step and field still unset.
 */
import { Match, Result } from "effect";
import type { RepoSlug } from "../ids.ts";
import type { Bindings, BoundCall, StepCall } from "../steps.ts";
import type { Fired } from "./Schema.ts";

export type BindingsOf = (fired: Fired) => Bindings;

export interface Unbound {
  readonly step: number;
  readonly field: string;
}

export type Bind = (
  steps: readonly [StepCall, ...Array<StepCall>],
  bindings: Bindings,
) => Result.Result<readonly [BoundCall, ...Array<BoundCall>], Unbound>;

export const bindingsOf: BindingsOf = (fired) =>
  Match.value(fired).pipe(
    Match.tagsExhaustive({
      Schedule: () => ({}),
      GitHub: (github) => ({
        repo: github.repo,
        ...(github.sha !== undefined && { sha: github.sha }),
        ...(github.branch !== undefined && { branch: github.branch }),
        ...(github.pr !== undefined && { pr: github.pr }),
        ...(github.workflow !== undefined && { workflow: github.workflow }),
        ...(github.package !== undefined && { package: github.package }),
        ...(github.version !== undefined && { version: github.version }),
        ...(github.actor !== undefined && { actor: github.actor }),
      }),
      Upkeep: (event) => ({
        ...(event.repo !== undefined && { repo: event.repo }),
        ...(event.package !== undefined && { package: event.package }),
        ...(event.version !== undefined && { version: event.version }),
        ...(event.payload !== undefined && { payload: event.payload }),
      }),
      ByHand: (asked) => ({
        ...asked.bindings,
        ...(asked.repo !== undefined && { repo: asked.repo }),
      }),
      TryIt: (asked) => ({
        ...asked.bindings,
        ...(asked.repo !== undefined && { repo: asked.repo }),
      }),
    }),
  );

/** A call that needs only a repository. */
const withRepo = <C extends { readonly repo?: RepoSlug }>(
  call: C,
  bindings: Bindings,
): Result.Result<C & { readonly repo: RepoSlug }, string> => {
  const repo = call.repo ?? bindings.repo;

  return repo === undefined
    ? Result.fail("repo")
    : Result.succeed({ ...call, repo });
};

/** Takes a field from the call when the definition set it, else from the firing. */
const bindOne = (
  call: StepCall,
  bindings: Bindings,
): Result.Result<BoundCall, string> =>
  Match.value(call).pipe(
    Match.tags({
      labels: (labels) => withRepo(labels, bindings),
      sync: (sync) => withRepo(sync, bindings),
      ci: (ci) => {
        const repo = ci.repo ?? bindings.repo;
        const sha = ci.sha ?? bindings.sha;

        if (repo === undefined) return Result.fail("repo");

        return sha === undefined
          ? Result.fail("sha")
          : Result.succeed({ ...ci, repo, sha });
      },
      bump: (bump) => {
        const repo = bump.repo ?? bindings.repo;
        const pkg = bump.package ?? bindings.package;
        const version = bump.version ?? bindings.version;

        if (repo === undefined) return Result.fail("repo");

        if (pkg === undefined) return Result.fail("package");

        return version === undefined
          ? Result.fail("version")
          : Result.succeed({ ...bump, repo, package: pkg, version });
      },
      review: (review) => {
        const repo = review.repo ?? bindings.repo;

        const target =
          review.target ??
          (bindings.pr === undefined ? undefined : { pr: bindings.pr });

        if (repo === undefined) return Result.fail("repo");

        return target === undefined
          ? Result.fail("target")
          : Result.succeed({ ...review, repo, target });
      },
    }),
    Match.orElse((other) => Result.succeed(other)),
  );

export const bind: Bind = (steps, bindings) => {
  const [first, ...rest] = steps;

  const bound = bindOne(first, bindings);

  if (Result.isFailure(bound))
    return Result.fail({ step: 0, field: bound.failure });

  const others: Array<BoundCall> = [];

  for (const [index, call] of rest.entries()) {
    const one = bindOne(call, bindings);

    if (Result.isFailure(one))
      return Result.fail({ step: index + 1, field: one.failure });

    others.push(one.success);
  }

  return Result.succeed([bound.success, ...others]);
};
