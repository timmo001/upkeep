/**
 * A push to one token's own phones, such as General's reply to a light user.
 * It isn't an alert: no categories, quiet hours or desktops.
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
  }
>()("@upkeep/server/notifier/TokenPush") {}
