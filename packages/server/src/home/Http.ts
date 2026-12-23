/**
 * The status routes for a `home-assistant` token: the document once
 * (`/api/home/status`), and as server-sent events on connect and on each
 * change (`/api/home/events`), until the token is gone.
 */
import { Effect, Layer, Schedule, Stream } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { answerFor, whileTokenKept } from "../tokens/plain.ts";
import { events as documentEvents, reader } from "./Status.ts";

export const homeStatusPath = "/api/home/status";
export const homeEventsPath = "/api/home/events";

const encoder = new TextEncoder();

const status = HttpRouter.add(
  "GET",
  homeStatusPath,
  answerFor(["home-assistant"], () =>
    Effect.gen(function* () {
      return HttpServerResponse.jsonUnsafe(yield* yield* reader);
    }),
  ),
);

const events = HttpRouter.add(
  "GET",
  homeEventsPath,
  answerFor(["home-assistant"], (caller) =>
    Effect.gen(function* () {
      const documents = documentEvents(yield* reader);

      const beats = Stream.fromSchedule(Schedule.spaced("25 seconds")).pipe(
        Stream.map(() => ": keep-alive\n\n"),
      );

      return HttpServerResponse.stream(
        yield* whileTokenKept(
          caller,
          Stream.make(": open\n\n").pipe(
            Stream.concat(
              Stream.merge(documents, beats, { haltStrategy: "left" }),
            ),
            Stream.map((text) => encoder.encode(text)),
          ),
        ),
        {
          contentType: "text/event-stream",
          headers: { "cache-control": "no-cache", "x-accel-buffering": "no" },
        },
      );
    }),
  ),
);

export const routes = Layer.mergeAll(status, events);
