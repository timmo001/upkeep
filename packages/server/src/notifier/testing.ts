/**
 * Test stand-ins for the Notifier: a push sender that records what it was
 * asked to send, and answers `PushGone` for an endpoint containing `gone`
 * (the 404 or 410 of a dead subscription), plus the Wave 2 siblings it reads,
 * a Machines with a fixed list, a Channel with no connections and a work-time
 * calendar with a fixed status. Everything else the tests use is real.
 */
import type { Machine } from "@upkeep/api/machines/Schema";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { Effect, Layer, Option, Stream } from "effect";
import type { DateTime } from "effect";
import { Channel } from "../machines/Channel.ts";
import { WorkTimeCalendar } from "../runs/WorkTimeCalendar.ts";
import { type Destination, PushGone, PushSender } from "./Push.ts";

const unused = () => Effect.die("Not used by this test");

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

export const fixedMachines = (machines: ReadonlyArray<Machine>) =>
  Layer.succeed(
    Machines,
    Machines.of({
      list: () => Effect.succeed(machines),
      get: unused,
      hello: unused,
      setPlacement: unused,
      place: unused,
      forget: unused,
    }),
  );

export const noChannel = Layer.succeed(
  Channel,
  Channel.of({
    connect: unused,
    worker: () => Effect.succeed(Option.none()),
    connected: Effect.succeed([]),
    changes: Stream.empty,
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
