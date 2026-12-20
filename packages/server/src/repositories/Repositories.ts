/**
 * The repositories the machine's `dot` lists, for the dashboard to name an
 * agent's row after: `dot repo list --json` run when asked, and its answer
 * kept for 15 minutes, so a rename in dotfiles shows within that and nothing
 * restarts. A failed run (no `dot`, a non-zero exit, more output than a list
 * could be, or more than ten seconds) keeps the last good answer, or none, for
 * only a minute, so one timeout doesn't hide the badges for a quarter hour; a
 * missing `dot` fails at once, so asking again is cheap. With none, the
 * dashboard shows plain titles.
 */
import type { RepositoryList } from "@upkeep/api/repositories";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Ref,
  Semaphore,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { parse } from "./parse.ts";

export class Repositories extends Context.Service<
  Repositories,
  { readonly list: Effect.Effect<RepositoryList> }
>()("@upkeep/server/repositories/Repositories") {}

const answerFor = Duration.toMillis(Duration.minutes(15));
const retryAfter = Duration.toMillis(Duration.minutes(1));
const giveUpAfter = Duration.seconds(10);

/** More output than this isn't a list of repositories. */
const mostBytes = 1024 * 1024;

interface Kept {
  readonly at: number;
  readonly list: RepositoryList;
  /** Whether the run behind it worked, which sets how long it stands. */
  readonly worked: boolean;
}

export const layer = Layer.effect(
  Repositories,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    /** The list `dot` printed, or none when it couldn't be had. */
    const ask = Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make("dot", ["repo", "list", "--json"]),
        );

        const [out, , code] = yield* Effect.all(
          [
            Stream.runFold(
              handle.stdout,
              () => ({ size: 0, chunks: Array<Uint8Array>() }),
              (read, chunk) =>
                read.size > mostBytes
                  ? read
                  : {
                      size: read.size + chunk.length,
                      chunks: [...read.chunks, chunk],
                    },
            ),
            Stream.runDrain(handle.stderr),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );

        return code === 0 && out.size <= mostBytes
          ? parse(Buffer.concat(out.chunks).toString("utf8"))
          : undefined;
      }),
    ).pipe(
      Effect.timeout(giveUpAfter),
      Effect.catchCause((): Effect.Effect<RepositoryList | undefined> =>
        Effect.succeed(undefined),
      ),
    );

    const kept = yield* Ref.make<Kept | undefined>(undefined);
    const one = Semaphore.makeUnsafe(1);

    const list = one.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const before = yield* Ref.get(kept);

        if (
          before !== undefined &&
          now - before.at < (before.worked ? answerFor : retryAfter)
        )
          return before.list;

        const asked = yield* ask;

        const next: Kept =
          asked === undefined
            ? { at: now, list: before?.list ?? [], worked: false }
            : { at: now, list: asked, worked: true };

        yield* Ref.set(kept, next);

        return next.list;
      }),
    );

    return Repositories.of({ list });
  }),
);
