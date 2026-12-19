/**
 * What the events Worker does with one request: checks the delivery's
 * signature, slims what the automations trigger on and queues it for the
 * server to pull, answering well inside GitHub's 10 seconds. A bad or missing
 * signature is a 401 and nothing is queued. Duplicate deliveries are queued
 * as they come: the server de-duplicates by delivery id.
 */
import { Clock, Effect, Option } from "effect";
import { verify } from "./signature.ts";
import { slim } from "./slim.ts";
import { decodeTriggers, taken } from "./triggers.ts";

/** The queue binding, sending text so the server's HTTP pull reads it as is. */
export interface EventsQueue {
  send(body: string, options: { contentType: "text" }): Promise<void>;
}

export interface Env {
  readonly EVENTS: EventsQueue;
  /** The GitHub App's webhook secret. */
  readonly WEBHOOK_SECRET: string;
  /** The `GitHub` triggers' events and actions, as JSON: see `triggers.ts`. */
  readonly EVENT_TRIGGERS: string;
}

const reply = (
  status: number,
  text?: string,
  headers?: Record<string, string>,
) =>
  new Response(text === undefined ? null : `${text}\n`, {
    status,
    ...(headers !== undefined && { headers }),
  });

export const handle = Effect.fn("events.handle")(
  function* (request: Request, env: Env) {
    if (request.method !== "POST")
      return reply(405, "Upkeep's GitHub webhook takes POST requests", {
        allow: "POST",
      });

    const body = yield* Effect.promise(() => request.text());

    const signed = yield* Effect.promise(() =>
      verify(
        env.WEBHOOK_SECRET,
        body,
        request.headers.get("x-hub-signature-256"),
      ),
    );

    if (!signed) return reply(401, "Bad signature");

    const event = request.headers.get("x-github-event") ?? "";
    const id = request.headers.get("x-github-delivery") ?? "";

    if (event === "ping") return reply(204);

    if (event === "" || id === "") return reply(400, "Not a GitHub delivery");

    const receivedAt = yield* Clock.currentTimeMillis;
    const slimmed = slim({ id, event, body, receivedAt });

    if (Option.isNone(slimmed)) return reply(202, `Not taken: ${event}`);

    const triggers = yield* decodeTriggers(env.EVENT_TRIGGERS);

    if (!taken(triggers, event, slimmed.value.action))
      return reply(202, `Not taken: ${event}`);

    yield* Effect.tryPromise(() =>
      env.EVENTS.send(JSON.stringify(slimmed.value), { contentType: "text" }),
    );

    return reply(202);
  },
  Effect.catch(() => Effect.succeed(reply(500, "Not queued"))),
);
