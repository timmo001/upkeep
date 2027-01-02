/**
 * Which requests get a line in the journal: one for every request was most of
 * what a machine's journal held.
 */
import { Cause, Clock, Duration, Effect, Exit } from "effect";
import { HttpMiddleware, HttpServerRequest } from "effect/http";

/** A request that takes longer than this is worth a line. */
const slow = Duration.seconds(1);

/**
 * Effect's request logger, for the requests that fail (a status of 500 and up,
 * or an error) or take over `slow`. A WebSocket lasts as long as its link, so
 * only failing gets it a line.
 */
export const requestLog = HttpMiddleware.make((app) =>
  HttpMiddleware.logger(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const started = yield* Clock.currentTimeMillis;
      const exit = yield* Effect.exit(app);

      const took = (yield* Clock.currentTimeMillis) - started;

      const failed = Exit.isSuccess(exit)
        ? exit.value.status >= 500
        : !Cause.hasInterruptsOnly(exit.cause);

      const held =
        request.headers.upgrade?.toLowerCase() !== "websocket" &&
        took > Duration.toMillis(slow);

      if (!failed && !held)
        yield* HttpMiddleware.withLoggerDisabled(Effect.void);

      return yield* exit;
    }),
  ),
);
