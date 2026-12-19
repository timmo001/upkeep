/**
 * Test stand-ins for the Notifier: a push sender that records what it was
 * asked to send, and answers `PushGone` for an endpoint containing `gone`
 * (the 404 or 410 of a dead subscription), and a work-time calendar with a
 * fixed status, so a test picks the hour's verdict. Everything else the
 * tests use is real.
 */
import { Effect, Layer } from "effect";
import type { DateTime } from "effect";
import { WorkTimeCalendar } from "../runs/WorkTimeCalendar.ts";
import { type Destination, PushGone, PushSender } from "./Push.ts";

export interface Sent {
  readonly destination: Destination;
  readonly payload: string;
}

export const recordingSender = (sent: Array<Sent>) =>
  Layer.succeed(
    PushSender,
    PushSender.of({
      send: (destination, payload) =>
        destination.endpoint.includes("gone")
          ? Effect.fail(new PushGone({ endpoint: destination.endpoint }))
          : Effect.sync(() => {
              sent.push({ destination, payload });
            }),
      generateKeys: Effect.succeed({
        publicKey: "public-key",
        privateKey: "private-key",
      }),
    }),
  );

export const fixedCalendar = (status: {
  readonly workTime: boolean;
  readonly away: boolean;
  readonly changesAt: DateTime.Utc;
}) =>
  Layer.succeed(
    WorkTimeCalendar,
    WorkTimeCalendar.of({
      current: Effect.die("Not used by this test"),
      status: Effect.succeed(status),
    }),
  );
