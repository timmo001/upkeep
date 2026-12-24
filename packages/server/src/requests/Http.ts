/**
 * Requests from home over plain HTTP, for Home Assistant's speakers, so its
 * integration needn't speak Effect RPC: send one, and follow the replies as
 * server-sent events. Both take the tokens `requests.send` takes, and a
 * `home-assistant` one, and call the same Requests service, on the caller's own
 * threads only (`thread.ts`). The stream carries each message from the moment
 * it opens, or each after `?after=<message id>`, and ends once its token is
 * gone. A missing or unknown token is a 401, another scope's a 403, a malformed
 * body a 400, and a request no coordinator got a 503.
 *
 * Files attached to a message, from home or to a session from the
 * chat, go over plain HTTP too, too big for the page's socket:
 * `POST requestFilesPath?name=` keeps the body in the thread the caller's
 * words go in, for `send`, `sessions.say` or `coordinators.freshSession` to
 * name, and `GET` of `<id>` reads one back, for who sent it, the dashboard, the
 * CLI, agents and the workers that put it where a session reads it. Another
 * light token's file is a 404, and one over the cap a 413. A worker sends the
 * pictures and videos a session's reply points at the same way, and
 * `sessions.recordMedia` puts them on the message.
 */
import { CurrentCaller } from "@upkeep/api/auth";
import {
  type Caller,
  type TokenScope,
  Unauthorized,
} from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import {
  maxAttachmentBytes,
  pictureTypes,
  RequestFile,
  RequestFileLink,
  requestFilesPath,
  videoTypes,
} from "@upkeep/api/files";
import { authHeader } from "@upkeep/api/protocol";
import { Message, Send } from "@upkeep/api/requests/Schema";
import { Service } from "@upkeep/api/requests/Service";
import {
  Clock,
  DateTime,
  Effect,
  Option,
  Schedule,
  Schema,
  Stream,
  Layer,
} from "effect";
import {
  Headers,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { authenticate } from "../tokens/Authenticated.ts";
import { refused, whileTokenKept } from "../tokens/plain.ts";
import { Files, isFileId, type Kept } from "./Files.ts";
import { askers } from "./Handlers.ts";
import { linkLasts, rangeOf, signed, signedFor } from "./playback.ts";
import { threadFor } from "./thread.ts";

export const requestsPath = "/api/requests";
export const requestEventsPath = `${requestsPath}/events`;

/** Who may send a request and follow its replies here: those `requests.send` takes, and Home Assistant's integration. */
const senders: ReadonlyArray<TokenScope> = [...askers, "home-assistant"];

/** The request's caller, or none when its token's scope isn't one of these. */
const callerAmong = (scopes: ReadonlyArray<TokenScope>) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;

    const caller = yield* authenticate(
      Option.getOrUndefined(Headers.get(request.headers, authHeader)),
    );

    return scopes.includes(caller.scope)
      ? Option.some<Caller>(caller)
      : Option.none<Caller>();
  });

const wrongScope = refused(403, "This token can't send requests");
const noSuchFile = refused(404, "No such file");

/** The status for a request that wasn't kept, by why. */
const notDelivered = { "no-file": 404, "too-big": 413, unreachable: 503 };

const send = HttpRouter.add(
  "POST",
  requestsPath,
  Effect.gen(function* () {
    const caller = yield* callerAmong(senders);

    if (Option.isNone(caller)) return wrongScope;

    const requests = yield* Service;
    const input = yield* HttpServerRequest.schemaBodyJson(Send);

    return yield* HttpServerResponse.schemaJson(Message)(
      yield* requests
        .send(input)
        .pipe(Effect.provideService(CurrentCaller, caller.value)),
    );
  }).pipe(
    Effect.catchTags({
      Unauthorized: (error) => Effect.succeed(refused(401, error.message)),
      SchemaError: () => Effect.succeed(refused(400, "Invalid request body")),
      HttpServerError: () =>
        Effect.succeed(refused(400, "Invalid request body")),
      NotDelivered: (error) =>
        Effect.succeed(
          refused(notDelivered[error.refused ?? "unreachable"], error.message),
        ),
    }),
    Effect.orDie,
  ),
);

const encoder = new TextEncoder();

const encodeMessage = Schema.encodeSync(Message);

const events = HttpRouter.add(
  "GET",
  requestEventsPath,
  Effect.gen(function* () {
    const caller = yield* callerAmong(senders);

    if (Option.isNone(caller)) return wrongScope;

    const requests = yield* Service;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const own = caller.value.token;
    const thread = threadFor(caller.value);

    const after = new URL(request.url, "http://upkeep").searchParams.get(
      "after",
    );

    // What a full token sends is in the user's thread, but what it has spoken
    // to a speaker is in its own, so it follows both
    const threads = thread === own ? [own] : [own, thread];

    // The service's stream starts with the whole thread, so what's there as
    // this one opens is left out
    const seen = new Set<string>(
      after === null
        ? (yield* Effect.forEach(threads, (each) =>
            requests.list({ thread: each }),
          ))
            .flat()
            .map((each) => each.id)
        : [],
    );

    const changes = threads
      .map((each) => requests.changes({ thread: each }))
      .reduce((all, next) =>
        Stream.merge(all, next, { haltStrategy: "either" }),
      );

    const messages = changes.pipe(
      Stream.filter((message) => {
        if (seen.has(message.id) || (after !== null && message.id <= after))
          return false;

        seen.add(message.id);

        return true;
      }),
      Stream.map(
        (message) =>
          `event: message\ndata: ${JSON.stringify(encodeMessage(message))}\n\n`,
      ),
    );

    const beats = Stream.fromSchedule(Schedule.spaced("25 seconds")).pipe(
      Stream.map(() => ": keep-alive\n\n"),
    );

    return HttpServerResponse.stream(
      yield* whileTokenKept(
        caller.value,
        Stream.make(": open\n\n").pipe(
          Stream.concat(
            Stream.merge(messages, beats, { haltStrategy: "left" }),
          ),
          Stream.map((text) => encoder.encode(text)),
        ),
      ),
      {
        contentType: "text/event-stream",
        headers: { "cache-control": "no-cache", "x-accel-buffering": "no" },
      },
    );
  }).pipe(
    Effect.catchTags({
      Unauthorized: (error) => Effect.succeed(refused(401, error.message)),
    }),
    Effect.orDie,
  ),
);

const uploaded = HttpRouter.add(
  "POST",
  requestFilesPath,
  Effect.gen(function* () {
    const caller = yield* callerAmong([...askers, "plugin", "worker"]);

    if (Option.isNone(caller)) return wrongScope;

    const request = yield* HttpServerRequest.HttpServerRequest;
    const files = yield* Files;

    const name =
      new URL(request.url, "http://upkeep").searchParams.get("name") ?? "";

    if (
      Number(
        Option.getOrElse(
          Headers.get(request.headers, "content-length"),
          () => "0",
        ),
      ) > maxAttachmentBytes
    )
      return refused(
        413,
        `A file holds at most ${maxAttachmentBytes / 1024 / 1024} MiB`,
      );

    // A plugin's upload is its own until a reply takes it, and a worker's until
    // it's recorded on its message: neither is the user's yet
    return yield* HttpServerResponse.schemaJson(RequestFile)(
      yield* files.write(
        {
          thread:
            caller.value.scope === "plugin" || caller.value.scope === "worker"
              ? caller.value.token
              : threadFor(caller.value),
          name,
          mime: Option.getOrElse(
            Headers.get(request.headers, "content-type"),
            () => "",
          ),
        },
        request.stream,
      ),
    );
  }).pipe(
    Effect.catchTags({
      Unauthorized: (error) => Effect.succeed(refused(401, error.message)),
      FileTooLarge: (error) => Effect.succeed(refused(413, error.message)),
      HttpServerError: () => Effect.succeed(refused(400, "Invalid file")),
    }),
    Effect.orDie,
  ),
);

/** A name for `Content-Disposition`, plain ASCII with the real one after it. */
const disposition = (name: string) => {
  const plain = name.replace(/[^ !#-[\]-~]/g, "_");

  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (found) => `%${found.charCodeAt(0).toString(16).toUpperCase()}`,
  );

  return `attachment; filename="${plain}"; filename*=UTF-8''${encoded}`;
};

/** Who may read files back: the server's own callers any, a light token its own. */
const readers: ReadonlyArray<TokenScope> = [...askers, "plugin", "worker"];

type Reader = Pick<Caller, "scope" | "token"> & {
  /** Asked through an address that saves the file, whatever it is. */
  readonly saves?: boolean;
};

/** The file, when this token may open it: another's reads as none at all, so its id says nothing. */
const openedBy = Effect.fnUntraced(function* (id: string, reader: Reader) {
  const kept = isFileId(id)
    ? yield* (yield* Files).read(id)
    : Option.none<Kept>();

  // A light token sees its own thread's, and none from before a start from scratch
  return Option.filter(
    kept,
    ({ thread, cleared }) =>
      reader.scope !== "light" || (thread === reader.token && !cleared),
  );
});

/** Whoever asks for a file: the request's token, or else the one its signed address was made for, while it's still a token. */
const readerOf = Effect.fnUntraced(function* (id: string) {
  const request = yield* HttpServerRequest.HttpServerRequest;

  const authorization = Option.getOrUndefined(
    Headers.get(request.headers, authHeader),
  );

  const query = new URL(request.url, "http://upkeep").searchParams;

  if (authorization !== undefined || !query.has("sig"))
    return yield* authenticate(authorization);

  const signedBy = signedFor(id, query, yield* Clock.currentTimeMillis);

  const token = (yield* (yield* Infra.Service).tokens()).find((each) =>
    Option.exists(signedBy, (address) => address.token === each.id),
  );

  if (token === undefined)
    return yield* new Unauthorized({
      message: "This address no longer works: make another",
    });

  return {
    token: token.id,
    scope: token.scope,
    saves: Option.exists(signedBy, (address) => address.saves),
  } satisfies Reader;
});

const linked = HttpRouter.add(
  "POST",
  `${requestFilesPath}/:id/link`,
  Effect.gen(function* () {
    const caller = yield* callerAmong(askers);

    if (Option.isNone(caller)) return wrongScope;

    const { id = "" } = yield* HttpRouter.params;

    if (Option.isNone(yield* openedBy(id, caller.value))) return noSuchFile;

    const expiresAt = DateTime.addDuration(yield* DateTime.now, linkLasts);

    const address = (saves: boolean) =>
      `${requestFilesPath}/${id}?${signed(id, caller.value.token, DateTime.toEpochMillis(expiresAt), saves)}`;

    return yield* HttpServerResponse.schemaJson(RequestFileLink)({
      url: address(false),
      download: address(true),
      expiresAt,
    });
  }).pipe(
    Effect.catchTags({
      Unauthorized: (error) => Effect.succeed(refused(401, error.message)),
    }),
    Effect.orDie,
  ),
);

const downloaded = HttpRouter.add(
  "GET",
  `${requestFilesPath}/:id`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const { id = "" } = yield* HttpRouter.params;
    const reader: Reader = yield* readerOf(id);

    if (!readers.includes(reader.scope)) return wrongScope;

    const kept = yield* openedBy(id, reader);

    if (Option.isNone(kept)) return noSuchFile;

    const { file, source } = kept.value;
    // Anything else is only ever downloaded, never shown as a page
    const shown = pictureTypes.has(file.mime) || videoTypes.has(file.mime);

    const headers = {
      "x-content-type-options": "nosniff",
      "cache-control": "private, no-store",
      "accept-ranges": "bytes",
      ...((!shown || reader.saves === true) && {
        "content-disposition": disposition(file.name),
      }),
    };

    const range = rangeOf(
      Option.getOrUndefined(Headers.get(request.headers, "range")),
      file.bytes,
    );

    if (range === "unsatisfiable")
      return HttpServerResponse.empty({
        status: 416,
        headers: { ...headers, "content-range": `bytes */${file.bytes}` },
      });

    const offset = range?.start ?? 0;

    const length =
      range === undefined ? file.bytes : range.end - range.start + 1;

    const options = {
      status: range === undefined ? 200 : 206,
      contentType: shown ? file.mime : "application/octet-stream",
      headers: {
        ...headers,
        ...(range !== undefined && {
          "content-range": `bytes ${range.start}-${range.end}/${file.bytes}`,
        }),
      },
    };

    return "path" in source
      ? yield* HttpServerResponse.file(source.path, {
          ...options,
          offset,
          bytesToRead: length,
        })
      : HttpServerResponse.uint8Array(
          source.bytes.subarray(offset, offset + length),
          options,
        );
  }).pipe(
    Effect.catchTags({
      Unauthorized: (error) => Effect.succeed(refused(401, error.message)),
    }),
    Effect.orDie,
  ),
);

export const routes = Layer.mergeAll(
  send,
  events,
  uploaded,
  linked,
  downloaded,
);
