/**
 * The channel a worker opens to the server and keeps open, so the server can
 * reach the OpenCode beside the worker without anything listening on the
 * network. The server sends OpenCode requests down it as JSON text frames and
 * the worker answers each with a head, then its body in chunks as they come
 * (so an event stream arrives incrementally), then an end.
 */
import { Config, Effect, FileSystem, Path, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

/** Where a worker opens the channel, authenticating with its worker token. */
export const channelPath = "/api/channel";

const method = Schema.Literals([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);

/**
 * What the server sends: a request for the worker's OpenCode, whose `path`
 * carries the query string, and a cancel when it no longer wants the answer,
 * such as a closed event stream.
 */
export const ToWorker = Schema.TaggedUnion({
  Request: {
    id: Schema.String,
    method,
    path: Schema.String,
    headers: Schema.Record(Schema.String, Schema.String),
    body: Schema.NullOr(Schema.String),
  },
  Cancel: { id: Schema.String },
});

export type ToWorker = Schema.Schema.Type<typeof ToWorker>;

/** A request as the worker is sent it. */
export type Request = Schema.Schema.Type<typeof ToWorker.cases.Request>;

/**
 * What a worker answers with: a head, then the body in chunks as they arrive,
 * then an end; or a failure, such as OpenCode not running on its machine.
 */
export const FromWorker = Schema.TaggedUnion({
  Head: {
    id: Schema.String,
    status: Schema.Int,
    headers: Schema.Record(Schema.String, Schema.String),
  },
  Chunk: { id: Schema.String, data: Schema.String },
  End: { id: Schema.String },
  Failed: { id: Schema.String, message: Schema.String },
});

export type FromWorker = Schema.Schema.Type<typeof FromWorker>;

export const encodeToWorker = Schema.encodeEffect(
  Schema.fromJsonString(ToWorker),
);

export const decodeToWorker = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ToWorker),
);

export const encodeFromWorker = Schema.encodeEffect(
  Schema.fromJsonString(FromWorker),
);

export const decodeFromWorker = Schema.decodeUnknownEffect(
  Schema.fromJsonString(FromWorker),
);

/** OpenCode's background service isn't running or can't be read on a machine. */
export class OpenCodeUnavailable extends Schema.TaggedError<OpenCodeUnavailable>()(
  "OpenCodeUnavailable",
  { message: Schema.String },
) {}

/** OpenCode's registration of its background service. */
const Registration = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String,
    password: Schema.optionalKey(Schema.String),
  }),
);

/**
 * A client for this machine's OpenCode service as it's registered now, read
 * each time as it moves to another port when it restarts. One listening on
 * every address is called on this machine's own. The password stays here, and
 * statuses aren't filtered, so a relay passes them on as they are.
 */
export const localOpenCode = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""));

  const stateHome = yield* Config.String("XDG_STATE_HOME").pipe(
    Config.withDefault(path.join(home, ".local", "state")),
  );

  const registrationFile = path.join(stateHome, "opencode", "service.json");

  if (
    !(yield* fs
      .exists(registrationFile)
      .pipe(Effect.orElseSucceed(() => false)))
  )
    return yield* new OpenCodeUnavailable({
      message: "OpenCode's service isn't running here",
    });

  const registration = yield* fs.readFileString(registrationFile).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Registration)),
    Effect.mapError(
      (cause) =>
        new OpenCodeUnavailable({
          message: `OpenCode's service registration can't be read: ${cause.message}`,
        }),
    ),
  );

  const url = new URL(registration.url);

  if (url.hostname === "0.0.0.0" || url.hostname === "[::]")
    url.hostname = "127.0.0.1";

  const base = url.href.replace(/\/$/, "");
  const { password } = registration;

  return http.pipe(
    HttpClient.mapRequest((request) => {
      const based = HttpClientRequest.prependUrl(request, base);

      return password === undefined
        ? based
        : HttpClientRequest.basicAuth(based, "opencode", password);
    }),
  );
});
