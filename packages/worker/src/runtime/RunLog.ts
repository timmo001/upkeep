/**
 * The run log: what a step says while it runs. Every line is stamped from the
 * clock and kept in a buffer of its own for the run (20,000 lines at most, the
 * oldest dropped behind a marker), which `worker.followRun` streams from the
 * start, and which goes to the server with a run that failed or needs him.
 * The buffer outlives the run by five minutes, so a late follow still reads
 * it.
 */
import { NotRunningHere } from "@upkeep/api/channel";
import type { RunId } from "@upkeep/api/ids";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  PubSub,
  Stream,
} from "effect";
import { CurrentRun } from "./Steps.ts";

export type Level = "info" | "warn" | "error";

export interface Options {
  /** The most lines a run keeps. */
  readonly cap?: number;
  /** How long a finished run's buffer stays readable. */
  readonly keep?: Duration.Input;
}

export const defaultCap = 20_000;

const droppedLine = (count: number) => `… ${count} earlier lines dropped`;

interface Buffer {
  readonly lines: Array<string>;
  /** How many of the oldest lines went, so `lines[i]` is line `dropped + i`. */
  dropped: number;
  ended: boolean;
  /** Wakes followers; they read the buffer by line number, so a missed signal costs nothing. */
  readonly signal: PubSub.PubSub<void>;
}

export class RunLog extends Context.Service<
  RunLog,
  {
    /** A line from a step into the run it's in. */
    readonly info: (text: string) => Effect.Effect<void, never, CurrentRun>;
    readonly warn: (text: string) => Effect.Effect<void, never, CurrentRun>;
    readonly error: (text: string) => Effect.Effect<void, never, CurrentRun>;
    /** A line into a run by id: for the executor, which has no `CurrentRun` of its own to log with. */
    readonly write: (
      run: RunId,
      level: Level,
      text: string,
    ) => Effect.Effect<void>;
    readonly open: (run: RunId) => Effect.Effect<void>;
    /** Marks the run ended: followers complete, and the buffer goes after the keep time. */
    readonly close: (run: RunId) => Effect.Effect<void>;
    /** The buffered log as text, the drop marker first when lines went. */
    readonly text: (run: RunId) => Effect.Effect<string>;
    /** Every buffered line from the start, then each new one, until the run ends. */
    readonly follow: (run: RunId) => Stream.Stream<string, NotRunningHere>;
  }
>()("@upkeep/worker/runtime/RunLog/RunLog") {}

export const layerWith = (options: Options = {}) =>
  Layer.effect(
    RunLog,
    Effect.gen(function* () {
      const cap = options.cap ?? defaultCap;
      const keep = options.keep ?? "5 minutes";
      const scope = yield* Effect.scope;
      const buffers = new Map<RunId, Buffer>();

      const startBuffer = Effect.fnUntraced(function* (run: RunId) {
        const signal = yield* PubSub.sliding<void>(1);

        const buffer: Buffer = { lines: [], dropped: 0, ended: false, signal };

        buffers.set(run, buffer);

        return buffer;
      });

      /** A run's log starts over when it opens again after an earlier attempt closed it. */
      const open = Effect.fnUntraced(function* (run: RunId) {
        const existing = buffers.get(run);

        if (existing !== undefined && !existing.ended) return existing;

        return yield* startBuffer(run);
      });

      const write = Effect.fnUntraced(function* (
        run: RunId,
        level: Level,
        text: string,
      ) {
        const buffer = buffers.get(run) ?? (yield* startBuffer(run));
        const now = yield* Clock.currentTimeMillis;
        const line = `${new Date(now).toISOString()} ${level} ${text}`;

        buffer.lines.push(line);

        if (buffer.lines.length > cap) {
          const extra = buffer.lines.length - cap;

          buffer.lines.splice(0, extra);
          buffer.dropped += extra;
        }

        yield* PubSub.publish(buffer.signal, undefined);
        yield* Effect.logDebug(line);
      });

      const ofRun = (level: Level) =>
        Effect.fnUntraced(function* (text: string) {
          const current = yield* CurrentRun;

          yield* write(current.run.id, level, text);
        });

      const close = Effect.fnUntraced(function* (run: RunId) {
        const buffer = buffers.get(run);

        if (buffer === undefined || buffer.ended) return;

        buffer.ended = true;

        yield* PubSub.publish(buffer.signal, undefined);

        yield* Effect.sleep(keep).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              if (buffers.get(run) === buffer) buffers.delete(run);

              yield* PubSub.shutdown(buffer.signal);
            }),
          ),
          Effect.forkIn(scope),
        );
      });

      const text = (run: RunId) =>
        Effect.sync(() => {
          const buffer = buffers.get(run);

          if (buffer === undefined) return "";

          return [
            ...(buffer.dropped > 0 ? [droppedLine(buffer.dropped)] : []),
            ...buffer.lines,
          ].join("\n");
        });

      const read = (
        buffer: Buffer,
        sub: PubSub.Subscription<void>,
        cursor: number,
      ): Effect.Effect<
        readonly [ReadonlyArray<string>, Option.Option<number>]
      > =>
        Effect.gen(function* () {
          const from = Math.max(cursor, buffer.dropped);
          const fresh = buffer.lines.slice(from - buffer.dropped);

          const lines = [
            ...(cursor === 0 && buffer.dropped > 0
              ? [droppedLine(buffer.dropped)]
              : []),
            ...fresh,
          ];

          if (lines.length > 0 || buffer.ended)
            return [
              lines,
              buffer.ended ? Option.none() : Option.some(from + fresh.length),
            ] as const;

          yield* PubSub.take(sub);

          return yield* read(buffer, sub, cursor);
        });

      const follow = (run: RunId) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const buffer = buffers.get(run);

            if (buffer === undefined)
              return Stream.fail(new NotRunningHere({ run }));

            const sub = yield* PubSub.subscribe(buffer.signal);

            return Stream.paginate(0, (cursor) => read(buffer, sub, cursor));
          }),
        );

      return RunLog.of({
        info: ofRun("info"),
        warn: ofRun("warn"),
        error: ofRun("error"),
        write,
        open: (run) => Effect.asVoid(open(run)),
        close,
        text,
        follow,
      });
    }),
  );

export const layer = layerWith();
