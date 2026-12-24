/**
 * How a web push leaves the server, behind one small service so the Notifier
 * doesn't care what carries it: `layerWebPush` is `web-push` with the VAPID
 * keys (`layerWebPushWith` takes an agent, so a test can trust a local push
 * service's certificate), and other tests provide a recording sender. A 404
 * or 410 from the push service is `PushGone`: that subscription is dead and
 * gets deleted, unless it was turned on in the last minute, when the Notifier
 * tries it again. Any other refusal is `PushFailed` with the status and body
 * the push service answered, so a log can say why, not only that it did; no
 * answer in 30 seconds is one too.
 */
import type * as https from "node:https";
import { Context, Effect, Layer, Schema } from "effect";
import * as webPush from "web-push";

export class PushGone extends Schema.TaggedError<PushGone>()("PushGone", {
  endpoint: Schema.String,
}) {}

export class PushFailed extends Schema.TaggedError<PushFailed>()("PushFailed", {
  endpoint: Schema.String,
  message: Schema.String,
  /** What the push service answered, when it answered at all. */
  status: Schema.optionalKey(Schema.Int),
  body: Schema.String,
}) {}

export interface Vapid {
  readonly publicKey: string;
  readonly privateKey: string;
}

export interface Destination {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

/** How long the push service may hold the push for an offline device, and how urgent it is. */
export interface Delivery {
  readonly ttlSeconds: number;
  readonly urgent: boolean;
}

export class PushSender extends Context.Service<
  PushSender,
  {
    readonly send: (
      destination: Destination,
      payload: string,
      vapid: Vapid,
      delivery: Delivery,
    ) => Effect.Effect<void, PushGone | PushFailed>;
    /** A new VAPID key pair, made the first time the public key is asked for. */
    readonly generateKeys: Effect.Effect<Vapid>;
  }
>()("@upkeep/server/notifier/PushSender") {}

const subject = "https://github.com/timmo001/upkeep";

/** What the push service said is read back in a log line, so keep it to a line's worth. */
const bodyLimit = 300;

/** How long the push service has to answer before the push counts as failed. */
const answerWithinMs = 30_000;

/** `web-push` with the VAPID keys; `agent` lets a test trust a local push service's certificate. */
export const layerWebPushWith = (agent?: https.Agent) =>
  Layer.succeed(
    PushSender,
    PushSender.of({
      send: (destination, payload, vapid, delivery) =>
        Effect.tryPromise({
          try: () =>
            webPush.sendNotification(destination, payload, {
              vapidDetails: { subject, ...vapid },
              TTL: delivery.ttlSeconds,
              urgency: delivery.urgent ? "high" : "normal",
              // Closes the socket of a service that never answers
              timeout: answerWithinMs,
              agent,
            }),
          catch: (error) => {
            if (error instanceof webPush.WebPushError) {
              if (error.statusCode === 404 || error.statusCode === 410)
                return new PushGone({ endpoint: destination.endpoint });

              return new PushFailed({
                endpoint: destination.endpoint,
                message: error.message,
                status: error.statusCode,
                body: error.body.slice(0, bodyLimit),
              });
            }

            return new PushFailed({
              endpoint: destination.endpoint,
              message: error instanceof Error ? error.message : String(error),
              body: "",
            });
          },
        }).pipe(
          Effect.asVoid,
          // Bun doesn't run `web-push`'s timeout until the TLS handshake is done
          Effect.timeoutOrElse({
            duration: answerWithinMs,
            orElse: () =>
              Effect.fail(
                new PushFailed({
                  endpoint: destination.endpoint,
                  message: "Socket timeout",
                  body: "",
                }),
              ),
          }),
        ),
      generateKeys: Effect.sync(() => webPush.generateVAPIDKeys()),
    }),
  );

export const layerWebPush = layerWebPushWith();
