/**
 * A push that answers someone, to their own phones: General's reply to a light
 * user, or to the user. It isn't an alert: no categories, quiet hours or
 * desktops.
 */
import type { Notification } from "@upkeep/api/notifier/Schema";
import { Context, type Effect } from "effect";

export class TokenPush extends Context.Service<
  TokenPush,
  {
    /** How many phones it went to. */
    readonly send: (input: {
      readonly token: string;
      readonly notification: Notification;
    }) => Effect.Effect<number>;
    /** To every full device's phone, whichever one asked; how many. */
    readonly sendToUser: (input: {
      readonly notification: Notification;
    }) => Effect.Effect<number>;
  }
>()("@upkeep/server/notifier/TokenPush") {}
