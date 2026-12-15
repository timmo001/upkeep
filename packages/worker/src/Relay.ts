/**
 * The worker's end of the channel to the server: it answers the server's
 * OpenCode requests from this machine's own OpenCode, reading its
 * registration for each, so the password never leaves the machine and nothing
 * here listens on the network. An answer's head goes first, then its body in
 * chunks as they arrive, so an event stream is relayed as it happens. The
 * channel reconnects with backoff, since the server restarts for upgrades.
 */
import { Channel } from "@upkeep/api";
import {
  Cause,
  Duration,
  Effect,
  Fiber,
  Redacted,
  Ref,
  Semaphore,
  Stream,
} from "effect";
import { HttpClientRequest } from "effect/http";
import { Socket } from "effect/socket";

/** Answer one request, sending its head, its body as chunks, then its end. */
const answer = Effect.fnUntraced(function* (
  request: Channel.Request,
  send: (frame: Channel.FromWorker) => Effect.Effect<void>,
) {
  const client = yield* Channel.localOpenCode;

  const base = HttpClientRequest.make(request.method)(request.path).pipe(
    HttpClientRequest.setHeaders(request.headers),
  );

  const outgoing =
    request.body === null
      ? base
      : HttpClientRequest.bodyText(
          base,
          request.body,
          request.headers["content-type"] ?? "application/json",
        );

  const response = yield* client.execute(outgoing);

  yield* send(
    Channel.FromWorker.cases.Head.make({
      id: request.id,
      status: response.status,
      headers: { ...response.headers },
    }),
  );

  yield* response.stream.pipe(
    Stream.decodeText(),
    Stream.runForEach((data) =>
      send(Channel.FromWorker.cases.Chunk.make({ id: request.id, data })),
    ),
  );

  yield* send(Channel.FromWorker.cases.End.make({ id: request.id }));
});

/**
 * Serve the server's requests over `socket` until it ends. Each request runs
 * on its own fiber, so a long event stream doesn't hold up the rest, and a
 * `Cancel` stops it. `onOpen` runs once the channel is up.
 */
export const serve = Effect.fn("Relay.serve")(function* (
  socket: Socket.Socket,
  onOpen: Effect.Effect<void> = Effect.void,
) {
  const pull = yield* Socket.readerString(socket);
  const writer = yield* socket.writer;
  const lock = yield* Semaphore.make(1);
  const running = new Map<string, Fiber.Fiber<void>>();

  const send = (frame: Channel.FromWorker) =>
    Channel.encodeFromWorker(frame).pipe(
      Effect.flatMap((text) => lock.withPermits(1)(writer.write(text))),
      Effect.orDie,
    );

  yield* onOpen;

  const handle = (request: Channel.Request) =>
    answer(request, send).pipe(
      Effect.scoped,
      Effect.catchCause((cause) =>
        send(
          Channel.FromWorker.cases.Failed.make({
            id: request.id,
            message: Cause.pretty(cause),
          }),
        ),
      ),
      Effect.ensuring(Effect.sync(() => running.delete(request.id))),
    );

  yield* pull.pipe(
    Effect.flatMap((messages) =>
      Effect.forEach(
        messages,
        (message) =>
          Channel.decodeToWorker(message).pipe(
            Effect.flatMap((frame) =>
              Channel.ToWorker.match(frame, {
                Request: (request) =>
                  Effect.forkDetach(handle(request)).pipe(
                    Effect.tap((fiber) =>
                      Effect.sync(() => running.set(request.id, fiber)),
                    ),
                  ),
                Cancel: ({ id }) =>
                  Effect.suspend(() => {
                    const fiber = running.get(id);

                    return fiber === undefined
                      ? Effect.void
                      : Fiber.interrupt(fiber);
                  }),
              }),
            ),
            Effect.catchTag("SchemaError", (error) =>
              Effect.logWarning(
                `Ignored a frame from the server: ${error.message}`,
              ),
            ),
          ),
        { discard: true },
      ),
    ),
    Effect.forever,
    Effect.ensuring(
      Effect.suspend(() => Fiber.interruptAll([...running.values()])),
    ),
  );
});

/**
 * Keep a channel to `server` open for the life of the worker, authenticating
 * with `token`. After one that opened, it reconnects after `initial` (two
 * seconds); while it can't open, it waits twice as long each time, up to
 * `longest` (a minute). Nothing here fails, and a server too old
 * to have the channel is simply retried.
 */
export const maintain = (options: {
  readonly server: string;
  readonly token: Redacted.Redacted;
  readonly initial?: Duration.Input;
  readonly longest?: Duration.Input;
}) =>
  Effect.gen(function* () {
    const url = `${options.server.replace(/\/+$/, "").replace(/^http/, "ws")}${Channel.channelPath}`;
    const initial = Duration.fromInputUnsafe(options.initial ?? "2 seconds");
    const longest = Duration.fromInputUnsafe(options.longest ?? "1 minute");
    const wait = yield* Ref.make(initial);

    return yield* Effect.gen(function* () {
      const socket = yield* Socket.makeWebSocket(url, {
        headers: {
          authorization: `Bearer ${Redacted.value(options.token)}`,
        },
        openTimeout: "10 seconds",
      });

      yield* serve(
        socket,
        Effect.andThen(
          Ref.set(wait, initial),
          Effect.logInfo("Connected to the server for its OpenCode requests"),
        ),
      );
    }).pipe(
      Effect.scoped,
      Effect.catchCause((cause) =>
        Effect.logDebug("The server channel closed", cause),
      ),
      Effect.andThen(Ref.get(wait)),
      Effect.flatMap((delay) =>
        Effect.sleep(delay).pipe(
          Effect.andThen(
            Ref.update(wait, (current) =>
              Duration.min(Duration.times(current, 2), longest),
            ),
          ),
        ),
      ),
      Effect.forever,
    );
  });
