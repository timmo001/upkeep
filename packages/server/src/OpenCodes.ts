/**
 * One OpenCode client per machine, behind one interface. The server's own
 * machine is reached directly, as it always was. Every other machine's
 * worker opens a channel to the server and keeps it open; requests go down it
 * and the worker answers from its own OpenCode, so nothing new listens on the
 * network and a machine's OpenCode password never leaves it. While a
 * machine's channel is down it's offline, and requests for it fail at once
 * naming it.
 */
import { Api, Channel } from "@upkeep/api";
import {
  Config,
  Context,
  Deferred,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Path,
  Predicate,
  Ref,
  Schema,
} from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { Socket } from "effect/socket";

/** A machine's channel: asks its worker's OpenCode. */
interface Open {
  readonly request: (
    request: HttpClientRequest.HttpClientRequest,
    url: URL,
  ) => Effect.Effect<
    HttpClientResponse.HttpClientResponse,
    HttpClientError.HttpClientError
  >;
}

/** What a request's head says, once it arrives. */
interface Head {
  readonly status: number;
  readonly headers: Record<string, string>;
}

/** A request in flight: its head is awaited, then its body streams into `controller`. */
interface Pending {
  readonly head: Deferred.Deferred<Head, string>;
  readonly controller: ReadableStreamDefaultController<Uint8Array>;
  headSeen: boolean;
}

/** Statuses a web `Response` can't carry a body with. */
const bodiless = new Set([101, 204, 205, 304]);

const askable = Schema.is(Channel.ToWorker.cases.Request.fields.method);

const encoder = new TextEncoder();

const decoder = new TextDecoder();

const transportError = (
  request: HttpClientRequest.HttpClientRequest,
  description: string,
) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({ request, description }),
  });

export class OpenCodes extends Context.Service<
  OpenCodes,
  {
    /** The machine this server runs on, whose OpenCode is reached directly. */
    readonly local: string;
    /**
     * A client for a machine's OpenCode, the server's own by default. Fails
     * at once, naming the machine, when it's offline.
     */
    readonly client: (
      machine?: string,
    ) => Effect.Effect<HttpClient.HttpClient, Api.ChatUnavailable>;
    /**
     * A client for a machine's Upkeep worker over its channel, the server's
     * own machine included, for what only the worker answers, such as
     * `Channel.workersPrefix`. Fails at once, naming the machine, when its
     * worker isn't connected.
     */
    readonly worker: (
      machine: string,
    ) => Effect.Effect<HttpClient.HttpClient, Api.ChatUnavailable>;
    /** The machines reachable right now, this one included. */
    readonly online: Effect.Effect<ReadonlyArray<string>>;
    /**
     * Serve `machine`'s channel until the socket ends, then take it offline.
     * A machine that opens a second one replaces the first. `onChange`, if
     * given, runs once the channel is registered and again after it leaves.
     */
    readonly attach: (
      machine: string,
      socket: Socket.Socket,
      onChange?: Effect.Effect<void>,
    ) => Effect.Effect<void>;
  }
>()("@upkeep/server/OpenCodes") {
  static readonly layer = Layer.effect(
    OpenCodes,
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const local = yield* Config.String("UPKEEP_MACHINE").pipe(
        Config.withDefault("station"),
      );

      const open = yield* Ref.make(new Map<string, Open>());

      const direct = Channel.localOpenCode.pipe(
        Effect.map(HttpClient.filterStatusOk),
        Effect.mapError(
          (error) => new Api.ChatUnavailable({ message: error.message }),
        ),
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );

      /** A client over a channel: a request goes down it, its answer comes back as a web response. */
      const relay = (channel: Open) =>
        HttpClient.make((request, url) => channel.request(request, url)).pipe(
          // Only the path and query go down the channel; the worker has the base
          HttpClient.mapRequest(
            HttpClientRequest.prependUrl("http://relay.invalid"),
          ),
          HttpClient.filterStatusOk,
        );

      const attach = Effect.fn("OpenCodes.attach")(function* (
        machine: string,
        socket: Socket.Socket,
        onChange: Effect.Effect<void> = Effect.void,
      ) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const pull = yield* Socket.readerString(socket);
            const writer = yield* socket.writer;
            const pending = new Map<string, Pending>();
            let next = 0;

            const send = (frame: Channel.ToWorker) =>
              Channel.encodeToWorker(frame).pipe(
                Effect.flatMap(writer.write),
                Effect.orDie,
              );

            const cancel = (id: string) =>
              send(Channel.ToWorker.cases.Cancel.make({ id })).pipe(
                Effect.ignore,
              );

            const channel: Open = {
              request: (request, url) =>
                Effect.gen(function* () {
                  const { method } = request;

                  if (!askable(method))
                    return yield* transportError(
                      request,
                      `OpenCode isn't asked with ${method}`,
                    );

                  const text = Predicate.isTagged(request.body, "Uint8Array")
                    ? decoder.decode(request.body.body)
                    : null;

                  if (
                    text === null &&
                    !Predicate.isTagged(request.body, "Empty")
                  )
                    return yield* transportError(
                      request,
                      "That request body can't go down a machine's channel",
                    );

                  next += 1;

                  const id = `${next}`;
                  const head = yield* Deferred.make<Head, string>();

                  // Starts at once, so the request is in flight before it's sent
                  const body = new ReadableStream<Uint8Array>({
                    start: (controller) => {
                      pending.set(id, { head, controller, headSeen: false });
                    },
                    cancel: () => {
                      pending.delete(id);

                      return Effect.runPromise(cancel(id));
                    },
                  });

                  yield* send(
                    Channel.ToWorker.cases.Request.make({
                      id,
                      method,
                      path: `${url.pathname}${url.search}`,
                      headers: Object.fromEntries(
                        Object.entries(request.headers).filter(
                          ([name]) =>
                            name === "content-type" || name === "accept",
                        ),
                      ),
                      body: text,
                    }),
                  ).pipe(
                    Effect.onError(() => Effect.sync(() => pending.delete(id))),
                  );

                  const answer = yield* Deferred.await(head).pipe(
                    Effect.onInterrupt(() =>
                      Effect.sync(() => pending.delete(id)).pipe(
                        Effect.andThen(cancel(id)),
                      ),
                    ),
                    Effect.mapError((message) =>
                      transportError(request, message),
                    ),
                  );

                  if (bodiless.has(answer.status)) {
                    pending.get(id)?.controller.close();
                    pending.delete(id);
                  }

                  return HttpClientResponse.fromWeb(
                    request,
                    new Response(bodiless.has(answer.status) ? null : body, {
                      status: answer.status,
                      headers: answer.headers,
                    }),
                  );
                }),
            };

            yield* Ref.update(open, (map) =>
              new Map(map).set(machine, channel),
            );
            yield* onChange;

            yield* Effect.logInfo(`${machine}'s OpenCode is reachable`);

            yield* Effect.addFinalizer(() =>
              Ref.update(open, (map) => {
                if (map.get(machine) !== channel) return map;

                const rest = new Map(map);

                rest.delete(machine);

                return rest;
              }).pipe(
                Effect.andThen(onChange),
                Effect.andThen(
                  Effect.forEach(
                    [...pending.values()],
                    (each) =>
                      Effect.sync(() =>
                        Deferred.doneUnsafe(
                          each.head,
                          Exit.fail(`${machine} went offline`),
                        ),
                      ).pipe(
                        // Already closed when its reader went first
                        Effect.andThen(
                          Effect.try(() =>
                            each.controller.error(
                              new Error(`${machine} went offline`),
                            ),
                          ),
                        ),
                        Effect.ignore,
                      ),
                    { discard: true },
                  ),
                ),
                Effect.andThen(Effect.sync(() => pending.clear())),
                Effect.andThen(
                  Effect.logInfo(`${machine}'s OpenCode is offline`),
                ),
              ),
            );

            const dispatch = (frame: Channel.FromWorker) =>
              Effect.sync(() => {
                const each = pending.get(frame.id);

                if (each === undefined) return;

                Channel.FromWorker.match(frame, {
                  Head: ({ status, headers }) => {
                    each.headSeen = true;
                    Deferred.doneUnsafe(
                      each.head,
                      Exit.succeed({ status, headers }),
                    );
                  },
                  Chunk: ({ data }) => {
                    each.controller.enqueue(encoder.encode(data));
                  },
                  End: ({ id }) => {
                    pending.delete(id);
                    each.controller.close();
                  },
                  Failed: ({ id, message }) => {
                    pending.delete(id);

                    if (each.headSeen)
                      each.controller.error(new Error(message));
                    else Deferred.doneUnsafe(each.head, Exit.fail(message));
                  },
                });
              });

            yield* pull.pipe(
              Effect.flatMap((messages) =>
                Effect.forEach(
                  messages,
                  (message) =>
                    Channel.decodeFromWorker(message).pipe(
                      Effect.flatMap(dispatch),
                      Effect.catch((error) =>
                        Effect.logWarning(
                          `Ignored a frame from ${machine}: ${error.message}`,
                        ),
                      ),
                    ),
                  { discard: true },
                ),
              ),
              Effect.forever,
            );
          }),
        ).pipe(Effect.ignore);
      });

      const client = Effect.fnUntraced(function* (machine?: string) {
        if (machine === undefined || machine === local) return yield* direct;

        const channel = (yield* Ref.get(open)).get(machine);

        if (channel === undefined)
          return yield* new Api.ChatUnavailable({
            message: `${machine} is offline: its worker isn't connected to the server`,
          });

        return relay(channel);
      });

      const worker = Effect.fnUntraced(function* (machine: string) {
        const channel = (yield* Ref.get(open)).get(machine);

        if (channel === undefined)
          return yield* new Api.ChatUnavailable({
            message: `${machine} is offline: its worker isn't connected to the server`,
          });

        return relay(channel);
      });

      return OpenCodes.of({
        local,
        client,
        worker,
        online: Ref.get(open).pipe(
          Effect.map((map) => [
            local,
            ...[...map.keys()].filter((machine) => machine !== local),
          ]),
        ),
        attach,
      });
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}
