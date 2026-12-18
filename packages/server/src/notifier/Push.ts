/**
 * How a web push leaves the server, behind one small service so the Notifier
 * doesn't care what carries it: `layerWebPush` is `web-push` with the VAPID
 * keys, and a test provides a sender that posts to a local HTTP endpoint
 * standing in for the push service. A 404 or 410 from the push service is
 * `PushGone`: that subscription is dead and gets deleted.
 */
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

export const layerWebPush = Layer.succeed(
  PushSender,
  PushSender.of({
    send: (destination, payload, vapid) =>
      Effect.tryPromise({
        try: () =>
          webPush.sendNotification(destination, payload, {
            vapidDetails: { subject, ...vapid },
          }),
        catch: (error) =>
          error instanceof webPush.WebPushError &&
          (error.statusCode === 404 || error.statusCode === 410)
            ? new PushGone({ endpoint: destination.endpoint })
            : new PushFailed({
                endpoint: destination.endpoint,
                message: error instanceof Error ? error.message : String(error),
              }),
      }).pipe(Effect.asVoid),
    generateKeys: Effect.sync(() => webPush.generateVAPIDKeys()),
  }),
);
