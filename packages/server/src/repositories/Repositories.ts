/**
 * The repositories the machine's `dot` lists, for the dashboard to name an
 * agent's row after: `dot repo list --json` run when asked, and its answer
 * kept for 15 minutes, so a rename in dotfiles shows within that and nothing
 * restarts. Where `dot` isn't installed, fails, or takes longer than ten
 * seconds, the list is empty and the dashboard shows plain titles.
 */
import type { RepositoryList } from "@upkeep/api/repositories";
import { Context, Duration, Effect, Layer, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { parse } from "./parse.ts";

export class Repositories extends Context.Service<
  Repositories,
  { readonly list: Effect.Effect<RepositoryList> }
>()("@upkeep/server/repositories/Repositories") {}

const answerFor = Duration.minutes(15);
const giveUpAfter = Duration.seconds(10);

export const layer = Layer.effect(
  Repositories,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    const ask = Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make("dot", ["repo", "list", "--json"]),
        );

        const [stdout, , code] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.runDrain(handle.stderr),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );

        return code === 0 ? parse(stdout) : [];
      }),
    ).pipe(
      Effect.timeout(giveUpAfter),
      Effect.catchCause((): Effect.Effect<RepositoryList> =>
        Effect.succeed([]),
      ),
    );

    return Repositories.of({
      list: yield* Effect.cachedWithTTL(ask, answerFor),
    });
  }),
);
