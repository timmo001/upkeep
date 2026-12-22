/**
 * Requests from home over plain HTTP, for Home Assistant's speakers, so its
 * integration needn't speak Effect RPC: send one, and follow the replies as
 * server-sent events. Both take the tokens `requests.send` takes and call the
 * same Requests service, on the caller's own thread only. The stream carries
 * each message from the moment it opens, or each after `?after=<message id>`.
 * A missing or unknown token is a 401, another scope's a 403, a malformed
 * body a 400, and General out of reach a 503.
 */
import { CurrentCaller } from "@upkeep/api/auth";
import type { Caller } from "@upkeep/api/infra/Schema";
import { authHeader } from "@upkeep/api/protocol";
import { Message, Send } from "@upkeep/api/requests/Schema";
import { Service } from "@upkeep/api/requests/Service";
import { Effect, Option, Schedule, Schema, Stream, Layer } from "effect";
import {
  Headers,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { authenticate } from "../tokens/Authenticated.ts";
import { askers } from "./Handlers.ts";

export const requestsPath = "/api/requests";
export const requestEventsPath = `${requestsPath}/events`;

const refused = (status: number, message: string) =>
  HttpServerResponse.jsonUnsafe({ message }, { status });

/** The request's caller, or none when its token's scope may not ask. */
const asker = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  const caller = yield* authenticate(
    Option.getOrUndefined(Headers.get(request.headers, authHeader)),
  );

  return askers.some((scope) => scope === caller.scope)
    ? Option.some<Caller>(caller)
    : Option.none<Caller>();
});

const wrongScope = refused(403, "This token can't send requests");

const send = HttpRouter.add(
  "POST",
  requestsPath,
  Effect.gen(function* () {
    const caller = yield* asker;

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
      NotDelivered: (error) => Effect.succeed(refused(503, error.message)),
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
    const caller = yield* asker;

    if (Option.isNone(caller)) return wrongScope;

    const requests = yield* Service;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const thread = caller.value.token;

    const after = new URL(request.url, "http://upkeep").searchParams.get(
      "after",
    );

    // The service's stream starts with the whole thread, so what's there as
    // this one opens is left out
    const seen = new Set<string>(
      after === null
        ? (yield* requests.list({ thread })).map((each) => each.id)
        : [],
    );

    const messages = requests.changes({ thread }).pipe(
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
      Stream.make(": open\n\n").pipe(
        Stream.concat(Stream.merge(messages, beats, { haltStrategy: "left" })),
        Stream.map((text) => encoder.encode(text)),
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

export const routes = Layer.mergeAll(send, events);
