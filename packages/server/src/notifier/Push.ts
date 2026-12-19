/**
 * How a web push leaves the server, behind one small service so the Notifier
 * doesn't care what carries it: `layerWebPush` is `web-push` with the VAPID
 * keys (`layerWebPushWith` takes an agent, so a test can trust a local push
 * service's certificate), and other tests provide a recording sender. A 404
 * or 410 from the push service is `PushGone`: that subscription is dead and
 * gets deleted.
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
}) {}

export interface Vapid {
  readonly publicKey: string;
  readonly privateKey: string;
}

export interface Destination {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

export class PushSender extends Context.Service<
  PushSender,
  {
    readonly send: (
      destination: Destination,
      payload: string,
      vapid: Vapid,
    ) => Effect.Effect<void, PushGone | PushFailed>;
    /** A new VAPID key pair, made the first time the public key is asked for. */
    readonly generateKeys: Effect.Effect<Vapid>;
  }
>()("@upkeep/server/notifier/PushSender") {}

const subject = "https://github.com/timmo001/upkeep";

/** `web-push` with the VAPID keys; `agent` lets a test trust a local push service's certificate. */
export const layerWebPushWith = (agent?: https.Agent) =>
  Layer.succeed(
    PushSender,
    PushSender.of({
      send: (destination, payload, vapid) =>
        Effect.tryPromise({
          try: () =>
            webPush.sendNotification(destination, payload, {
              vapidDetails: { subject, ...vapid },
              agent,
            }),
          catch: (error) =>
            error instanceof webPush.WebPushError &&
            (error.statusCode === 404 || error.statusCode === 410)
              ? new PushGone({ endpoint: destination.endpoint })
              : new PushFailed({
                  endpoint: destination.endpoint,
                  message:
                    error instanceof Error ? error.message : String(error),
                }),
        }).pipe(Effect.asVoid),
      generateKeys: Effect.sync(() => webPush.generateVAPIDKeys()),
    }),
  );

export const layerWebPush = layerWebPushWith();
