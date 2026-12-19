/**
 * The events queue's poller: a scoped fiber on Cloudflare's HTTP pull
 * consumer for the queue the events Worker writes (`packages/events`). It
 * pulls up to 50 messages, decodes each body as `github.Event`, calls
 * `github.ingest`, then acknowledges them. A body that doesn't decode is
 * acknowledged and logged as a `warn` `system` row with its delivery id,
 * never retried forever; a message whose ingest failed isn't acknowledged,
 * so the queue offers it again (ingest is idempotent by delivery). It polls
 * every 5 seconds while messages come and backs off to 30 seconds when the
 * queue is empty; a failed pull retries on the schedule it was on. Without
 * the queue's configuration (the trial, tests) it doesn't start.
 */
import { Event } from "@upkeep/api/github/Schema";
import { Service as GitHub } from "@upkeep/api/github/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Duration, Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { GitHubConfig, type QueueConfig } from "./config.ts";

const busy = Duration.seconds(5);
const idle = Duration.seconds(30);
const batchSize = 50;

const Pulled = Schema.Struct({
  result: Schema.Struct({
    messages: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        lease_id: Schema.String,
        body: Schema.Json,
      }),
    ),
  }),
});

const api = (queue: QueueConfig, action: "pull" | "ack") =>
  `https://api.cloudflare.com/client/v4/accounts/${queue.account}/queues/${queue.queue}/messages/${action}`;

const decodeEvent = Schema.decodeUnknownOption(
  Schema.Union([Event, Schema.fromJsonString(Event)]),
);

const decodeDelivery = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ delivery: Schema.String }),
    Schema.fromJsonString(Schema.Struct({ delivery: Schema.String })),
  ]),
);

const deliveryOf = (body: Schema.Json, fallback: string) =>
  decodeDelivery(body).pipe(
    Option.map((found) => found.delivery),
    Option.getOrElse(() => fallback),
  );

/** One pull: ingests what decodes, drops what doesn't, acknowledges both. Returns how many messages came. */
export const pullOnce = (queue: QueueConfig) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient;
    const github = yield* GitHub;
    const log = yield* Log;

    const post = (action: "pull" | "ack", body: Schema.Json) =>
      HttpClientRequest.post(api(queue, action)).pipe(
        HttpClientRequest.bearerToken(Redacted.value(queue.token)),
        HttpClientRequest.bodyJsonUnsafe(body),
        http.execute,
        Effect.flatMap(HttpClientResponse.filterStatusOk),
      );

    const pulled = yield* post("pull", {
      batch_size: batchSize,
      visibility_timeout_ms: 60_000,
    }).pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Pulled)));

    const { messages } = pulled.result;

    if (messages.length === 0) return 0;

    const events: Array<Event> = [];
    const acks: Array<{ readonly lease_id: string }> = [];

    for (const message of messages) {
      const decoded = decodeEvent(message.body);

      if (Option.isSome(decoded)) events.push(decoded.value);
      else {
        yield* log
          .append({
            kind: "system",
            text: `A GitHub delivery didn't decode, so it was dropped: ${deliveryOf(message.body, message.id)}`,
            notable: false,
            level: "warn",
          })
          .pipe(Effect.ignore);

        acks.push({ lease_id: message.lease_id });
      }
    }

    if (events.length > 0) {
      yield* github.ingest({ events });

      for (const message of messages)
        if (!acks.some((each) => each.lease_id === message.lease_id))
          acks.push({ lease_id: message.lease_id });
    }

    yield* post("ack", { acks, retries: [] });

    return messages.length;
  });

/** The poller as a layer: forked in the layer's scope, absent without the queue's configuration. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* GitHubConfig;

    if (Option.isNone(config.queue)) return;

    const queue = config.queue.value;
    const http = yield* HttpClient.HttpClient;
    const github = yield* GitHub;
    const log = yield* Log;

    yield* Effect.gen(function* () {
      let delay = idle;

      while (true) {
        const count = yield* pullOnce(queue).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.provideService(GitHub, github),
          Effect.provideService(Log, log),
          Effect.catchCause((cause) =>
            Effect.logWarning("Pulling the events queue failed", cause).pipe(
              Effect.as(undefined),
            ),
          ),
        );

        if (count !== undefined) delay = count > 0 ? busy : idle;

        yield* Effect.sleep(delay);
      }
    }).pipe(Effect.forkScoped);
  }),
);
