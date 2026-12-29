/**
 * Checkouts with every push recorded for the Daily summary as it lands, so a
 * run that's handed back keeps what it had pushed. A record that can't be made
 * is only logged: the push has landed, and its webhook still says so.
 */
import type { RunId } from "@upkeep/api/ids";
import { Service as Summary } from "@upkeep/api/summary/Service";
import { Cause, Effect, Layer, Predicate } from "effect";
import { Checkouts, type Pushed, Whose } from "./Checkouts.ts";

export const layer = Layer.effect(
  Checkouts,
  Effect.gen(function* () {
    const inner = yield* Checkouts;
    const summary = yield* Summary;

    const record = (run: RunId, whose: Whose, pushed: Pushed) =>
      summary
        .record({
          run,
          whose: Whose.$match(whose, {
            Automatic: () => "automatic" as const,
            Approved: () => "approved" as const,
            Rewrite: () => "rewrite" as const,
          }),
          repo: pushed.repo,
          branch: pushed.branch,
          commit: pushed.sha,
          ...(pushed.first !== undefined && { first: pushed.first }),
          ...(pushed.updated !== undefined && { updated: pushed.updated }),
        })
        .pipe(
          Effect.timeout("10 seconds"),
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.logWarning(
                  `The push to ${pushed.repo} ${pushed.branch} wasn't recorded for the Daily summary`,
                  cause,
                ),
          ),
        );

    return Checkouts.of({
      ...inner,
      push: (worktree, input) =>
        inner
          .push(worktree, input)
          .pipe(
            Effect.tap((result) =>
              Predicate.isTagged(result, "Push")
                ? record(input.run, input.whose, result)
                : Effect.void,
            ),
          ),
      pushMany: (run, moves, whose) =>
        inner.pushMany(run, moves, whose).pipe(
          Effect.tap((results) =>
            Effect.forEach(results, (result) => record(run, whose, result), {
              discard: true,
            }),
          ),
        ),
    });
  }),
);
