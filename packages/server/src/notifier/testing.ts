/**
 * Test stand-ins for the Notifier: a push sender that records what it was
 * asked to send, and answers `PushGone` for an endpoint containing `gone`
 * (the 404 or 410 of a dead subscription); a work-time calendar with a fixed
 * status, so a test picks the hour's verdict; and `desktops`, a Machines and
 * Channel pair whose machines are in-memory RPC clients that record each
 * `worker.notify` they get (or die on it, for a machine named `broken`, and
 * take 85 seconds over it, for one named `slow`), so
 * a test needs no sockets. Everything else the tests use is real.
 */
import { WorkerRpcs } from "@upkeep/api/channel";
import { MachineId } from "@upkeep/api/ids";
import type { LiveChange, LiveItem } from "@upkeep/api/live/Schema";
import * as Live from "@upkeep/api/live/Service";
import type { Machine } from "@upkeep/api/machines/Schema";
import * as Machines from "@upkeep/api/machines/Service";
import {
  Context,
  DateTime,
  Effect,
  Layer,
  Match,
  Option,
  PubSub,
  Ref,
  Scope,
  Stream,
} from "effect";
import { RpcTest } from "effect/rpc";
import { Channel, type WorkerClient } from "../machines/Channel.ts";
import { WorkTimeCalendar } from "../runs/WorkTimeCalendar.ts";
import {
  type Delivery,
  type Destination,
  PushGone,
  PushSender,
} from "./Push.ts";

export interface Sent {
  readonly destination: Destination;
  readonly payload: string;
  readonly delivery: Delivery;
}

export const recordingSender = (sent: Array<Sent>) =>
  Layer.succeed(
    PushSender,
    PushSender.of({
      send: (destination, payload, _vapid, delivery) =>
        destination.endpoint.includes("gone")
          ? Effect.fail(new PushGone({ endpoint: destination.endpoint }))
          : Effect.sync(() => {
              sent.push({ destination, payload, delivery });
            }),
      generateKeys: Effect.succeed({
        publicKey: "public-key",
        privateKey: "private-key",
      }),
    }),
  );

/** Where a test says what Live changed: the feed behind `fakeLive`. */
export class LiveFeed extends Context.Service<
  LiveFeed,
  PubSub.PubSub<LiveChange>
>()("@upkeep/server/notifier/LiveFeed") {}

/**
 * A Live with a given snapshot whose changes are whatever a test publishes to
 * `LiveFeed`, so a test needs no Sessions, Runs or Checks.
 */
export const fakeLive = (snapshot: ReadonlyArray<LiveItem> = []) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const feed = yield* PubSub.unbounded<LiveChange>();

      return Context.make(
        Live.Service,
        Live.Service.of({
          snapshot: () => Effect.succeed(snapshot),
          changes: () => Stream.fromPubSub(feed),
          explain: () => Effect.die("Not used by the Notifier"),
        }),
      ).pipe(Context.add(LiveFeed, feed));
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
      status: Effect.yieldNow.pipe(Effect.as(status)),
    }),
  );

const unused = () => Effect.die("Not used by the Notifier");

const handlers = (machine: string, received: Ref.Ref<ReadonlyArray<string>>) =>
  WorkerRpcs.toLayer({
    "worker.describe": unused,
    "worker.nudge": unused,
    "worker.cancelRun": unused,
    "worker.followRun": () => Stream.die("not used by the Notifier"),
    "worker.startSession": unused,
    "worker.message": unused,
    "worker.catalog": unused,
    "worker.command": unused,
    "worker.transcript": unused,
    "worker.transcriptMessage": unused,
    "worker.followSession": () => Stream.die("not used by the Notifier"),
    "worker.compact": unused,
    "worker.stopSession": unused,
    "worker.stopLeft": unused,
    "worker.interruptSession": unused,
    "worker.stopScript": unused,
    "worker.renameSession": unused,
    "worker.focusSession": unused,
    "worker.models": unused,
    "worker.setSessionModel": unused,
    "worker.checkMove": unused,
    "worker.packSession": unused,
    "worker.unpackSession": unused,
    "worker.notify": (notification) =>
      Ref.update(received, (all) => [
        ...all,
        `${machine}:${notification.close === true ? "close " : ""}${notification.title}`,
      ]).pipe(
        Effect.andThen(
          Match.value(machine).pipe(
            Match.when("broken", () => Effect.die("The desktop fell over")),
            Match.when("slow", () => Effect.sleep("85 seconds")),
            Match.orElse(() => Effect.void),
          ),
        ),
      ),
    "worker.inboxSend": unused,
    "worker.inboxWithdraw": unused,
    "worker.selfUpdate": unused,
    "worker.scanRepos": unused,
    "worker.gatherPull": unused,
  } satisfies Parameters<typeof WorkerRpcs.toLayer>[0]);

/** A machine's name, the tools it advertises and whether it's connected, else yes. */
export interface Desktop {
  readonly machine: string;
  readonly tools: ReadonlyArray<string>;
  readonly connected?: boolean;
}

/**
 * Machines and a Channel over `desktops`, plus `received`, the
 * `machine:title` of each `worker.notify` any of them got (`machine:close
 * title` for a take-back), in order.
 */
export const desktops = (
  list: ReadonlyArray<Desktop>,
  received: Ref.Ref<ReadonlyArray<string>>,
) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const now = yield* DateTime.now;

      const clients = new Map<string, WorkerClient>();
      const records: Array<Machine> = [];

      for (const each of list) {
        clients.set(
          each.machine,
          yield* RpcTest.makeClient(WorkerRpcs).pipe(
            Effect.provide(handlers(each.machine, received)),
            Scope.provide(scope),
          ),
        );

        records.push({
          id: MachineId.make(each.machine),
          version: "0.0.0",
          protocol: 15,
          capabilities: {
            os: "linux",
            arch: "x64",
            runners: ["headless"],
            tools: each.tools,
            steps: [],
          },
          placement: {
            lanes: 1,
            takesRuns: true,
            takesSessions: true,
            herdrHome: false,
          },
          // Read each time, so a test can bring one back
          get connected() {
            return each.connected ?? true;
          },
          lastSeen: now,
          startedAt: now,
        });
      }

      const machines = Machines.Service.of({
        list: () => Effect.succeed(records),
        get: unused,
        hello: unused,
        setPlacement: unused,
        setName: unused,
        place: unused,
        release: unused,
        forget: unused,
        reportLoad: unused,
        changes: () => Stream.empty,
      });

      const channel = Channel.of({
        connect: unused,
        worker: (machine) =>
          Effect.succeed(Option.fromNullishOr(clients.get(machine))),
        connected: Effect.sync(() =>
          records.flatMap((each) => (each.connected ? [each.id] : [])),
        ),
        changes: Stream.empty,
      });

      return Context.make(Machines.Service, machines).pipe(
        Context.add(Channel, channel),
      );
    }),
  );
