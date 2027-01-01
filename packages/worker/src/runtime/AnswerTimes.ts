/**
 * How long OpenCode takes to answer, timed on the calls for its active sessions
 * that the worker makes anyway, for the load report. OpenCode does most of its
 * work on one thread, so it can be slow while the processor is calm.
 */
import { OpenCode } from "@upkeep/opencode-client/Client";
import { Clock, Context, Effect, Layer } from "effect";

/** How far back an answer counts. */
const window = 60_000;

export class AnswerTimes extends Context.Service<
  AnswerTimes,
  {
    /** The call, its length kept however it ends. */
    readonly timed: <A, E, R>(
      call: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /**
     * The median length in milliseconds of the last minute's calls, and of
     * those still waiting that have waited longer than that. Nothing without
     * any.
     */
    readonly median: Effect.Effect<number | undefined>;
  }
>()("@upkeep/worker/runtime/AnswerTimes") {}

const middle = (lengths: ReadonlyArray<number>) => {
  const sorted = lengths.toSorted((a, b) => a - b);
  const half = Math.floor(sorted.length / 2);

  if (sorted.length === 0) return undefined;

  return sorted.length % 2 === 1
    ? sorted[half]
    : ((sorted[half - 1] ?? 0) + (sorted[half] ?? 0)) / 2;
};

export const layer = Layer.sync(AnswerTimes, () => {
  let done: Array<{ readonly at: number; readonly length: number }> = [];
  const waiting = new Set<{ readonly from: number }>();

  const recent = (now: number) => {
    done = done.filter((each) => now - each.at <= window);

    return done;
  };

  return AnswerTimes.of({
    timed: (call) =>
      Effect.acquireUseRelease(
        Effect.map(Clock.currentTimeMillis, (from) => {
          const asked = { from };

          waiting.add(asked);

          return asked;
        }),
        () => call,
        (asked) =>
          Effect.map(Clock.currentTimeMillis, (at) => {
            waiting.delete(asked);
            recent(at).push({ at, length: at - asked.from });
          }),
      ),
    median: Effect.map(Clock.currentTimeMillis, (now) => {
      const lengths = recent(now).map((each) => each.length);
      const usual = middle(lengths) ?? 0;

      const longer = [...waiting].flatMap((each) =>
        now - each.from > usual ? [now - each.from] : [],
      );

      return middle([...lengths, ...longer]);
    }),
  });
});

/** An OpenCode client whose calls for the active sessions are timed. */
export const timing = <E, R>(openCode: Layer.Layer<OpenCode, E, R>) =>
  Layer.effect(
    OpenCode,
    Effect.gen(function* () {
      const oc = yield* OpenCode;
      const times = yield* AnswerTimes;

      return OpenCode.of({
        ...oc,
        active: () => times.timed(oc.active()),
      });
    }),
  ).pipe(Layer.provide(openCode));
