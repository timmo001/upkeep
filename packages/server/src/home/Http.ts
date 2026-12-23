/**
 * The status routes for a `home-assistant` token: the document once
 * (`/api/home/status`), and as server-sent events on connect and on each
 * change (`/api/home/events`).
 */
import { Effect, Layer, Schedule, Stream } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { authorize } from "../tokens/Authenticated.ts";
import { events as documentEvents, reader } from "./Status.ts";

export const homeStatusPath = "/api/home/status";
export const homeEventsPath = "/api/home/events";

const encoder = new TextEncoder();

const allowed = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;

  yield* authorize(request.headers, "home-assistant");
});

const refused = Effect.catchTags({
  Unauthorized: (error: { readonly message: string }) =>
    Effect.succeed(
      HttpServerResponse.jsonUnsafe(
        { message: error.message },
        { status: 401 },
      ),
    ),
});

const status = HttpRouter.add(
  "GET",
  homeStatusPath,
  Effect.gen(function* () {
    yield* allowed;

    return HttpServerResponse.jsonUnsafe(yield* yield* reader);
  }).pipe(refused, Effect.orDie),
);

const events = HttpRouter.add(
  "GET",
  homeEventsPath,
  Effect.gen(function* () {
    yield* allowed;

    const documents = documentEvents(yield* reader);

    const beats = Stream.fromSchedule(Schedule.spaced("25 seconds")).pipe(
      Stream.map(() => ": keep-alive\n\n"),
    );

    return HttpServerResponse.stream(
      Stream.make(": open\n\n").pipe(
        Stream.concat(Stream.merge(documents, beats, { haltStrategy: "left" })),
        Stream.map((text) => encoder.encode(text)),
      ),
      {
        contentType: "text/event-stream",
        headers: { "cache-control": "no-cache", "x-accel-buffering": "no" },
      },
    );
  }).pipe(refused, Effect.orDie),
);

export const routes = Layer.mergeAll(status, events);
