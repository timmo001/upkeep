/**
 * Web Push persistence and delivery for the Groundwork push contract: loads or
 * generates the server's VAPID key pair on start, stores subscriptions in the
 * SQLite store tied to the admin token that registered them, and sends push
 * payloads at bounded concurrency while pruning 404/410 subscriptions.
 */
import type {
  PushClose,
  PushPayload,
  PushSubscription,
} from "@timmo001/groundwork-pwa/push";
import { Cause, Context, Effect, Layer, Option } from "effect";
import * as webPush from "web-push";
import { Store, type StoredPushSubscription } from "./Store";

const vapidSubject = "https://github.com/timmo001/upkeep";

/** Delivery options passed through to Web Push. */
export interface SendOptions {
  readonly urgency?: webPush.Urgency;
  readonly ttl?: number;
  /** Only the clients on these platforms, every client by default. */
  readonly platforms?: ReadonlyArray<
    StoredPushSubscription["client"]["platform"]
  >;
  /** Only these push client ids, every client by default. */
  readonly clients?: ReadonlyArray<string>;
}

/** Function that delivers one Web Push notification; overridable in tests. */
export type PushSender = (
  subscription: webPush.PushSubscription,
  payload: string,
  options: webPush.RequestOptions,
) => Promise<void>;

/** A push service answers 404 or 410 when a subscription is no longer valid. */
const isGone = ({ cause }: Cause.UnknownError) =>
  cause instanceof webPush.WebPushError &&
  (cause.statusCode === 404 || cause.statusCode === 410);

export class Push extends Context.Service<
  Push,
  {
    /** The server's base64url VAPID public key. */
    readonly publicKey: string;
    /** Save or update a client's push subscription. */
    readonly subscribe: (
      subscription: PushSubscription,
      tokenName: string | null,
    ) => Effect.Effect<void>;
    /** Remove a push subscription by endpoint. */
    readonly unsubscribe: (endpoint: string) => Effect.Effect<void>;
    /** All currently registered push subscriptions. */
    readonly subscriptions: Effect.Effect<
      ReadonlyArray<StoredPushSubscription>
    >;
    /** Send a push payload to all subscriptions, or those `opts` names, removing 404/410 ones. */
    readonly send: (
      payload: PushPayload | PushClose,
      opts?: SendOptions,
    ) => Effect.Effect<void>;
  }
>()("@upkeep/server/Push") {
  static readonly layerWith = (sender: PushSender) =>
    Layer.effect(
      Push,
      Effect.gen(function* () {
        const store = yield* Store;

        const existing = yield* store.pushVapid();

        const vapid = Option.isSome(existing)
          ? existing.value
          : yield* store.setPushVapid(webPush.generateVAPIDKeys());

        webPush.setVapidDetails(
          vapidSubject,
          vapid.publicKey,
          vapid.privateKey,
        );

        const subscribe = Effect.fn("Push.subscribe")(function* (
          subscription: PushSubscription,
          tokenName: string | null,
        ) {
          yield* store
            .upsertPushSubscription(subscription, tokenName)
            .pipe(Effect.orDie);
        });

        const unsubscribe = Effect.fn("Push.unsubscribe")(function* (
          endpoint: string,
        ) {
          yield* store.deletePushSubscription(endpoint).pipe(Effect.orDie);
        });

        const subscriptions = store.pushSubscriptions().pipe(Effect.orDie);

        const send = Effect.fn("Push.send")(function* (
          payload: PushPayload | PushClose,
          opts: SendOptions = {},
        ) {
          const { platforms, clients } = opts;

          const all = (yield* subscriptions).filter(
            ({ client }) =>
              (platforms === undefined ||
                platforms.includes(client.platform)) &&
              (clients === undefined || clients.includes(client.id)),
          );

          if (all.length === 0) return;

          const body = JSON.stringify(payload);

          const request: webPush.RequestOptions = {
            urgency: opts.urgency,
            TTL: opts.ttl,
          };

          const gone = yield* Effect.forEach(
            all,
            (subscription) =>
              Effect.tryPromise(() =>
                sender(
                  { endpoint: subscription.endpoint, keys: subscription.keys },
                  body,
                  request,
                ),
              ).pipe(
                Effect.as(Option.none<string>()),
                Effect.catch((error) =>
                  isGone(error)
                    ? Effect.succeed(Option.some(subscription.endpoint))
                    : Effect.logWarning(
                        `Push to ${subscription.client.name} failed`,
                      ).pipe(Effect.as(Option.none<string>())),
                ),
              ),
            { concurrency: 4 },
          ).pipe(Effect.map((results) => results.flatMap(Option.toArray)));

          if (gone.length > 0) {
            yield* Effect.forEach(gone, unsubscribe, {
              concurrency: 4,
              discard: true,
            });
          }
        });

        return Push.of({
          publicKey: vapid.publicKey,
          subscribe,
          unsubscribe,
          subscriptions,
          send,
        });
      }),
    );

  static readonly layer = Push.layerWith((subscription, payload, options) =>
    webPush.sendNotification(subscription, payload, options).then(() => {}),
  );
}
