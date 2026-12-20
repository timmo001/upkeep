/**
 * The Notifier service over SQL: phone and desktop pushes from the one pure
 * decider, `decide`. Targets are every phone subscription and each connected
 * machine that has `notify-send`; phones get a web push, with a dead
 * subscription (a 404 or 410 from the push service) deleted on the spot, and
 * desktops are asked through the worker channel, errors ignored. Keys of
 * what was sent are kept so the same key twice inside ten minutes sends
 * once, and swept daily. An urgent item Held opens notifies by itself.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { decide } from "@upkeep/api/notifier/decide";
import {
  type Notification,
  type SetCategories,
  type Subscribed,
  type Subscription,
  SubscriptionNotFound,
  type SubscriptionRef,
  Target,
} from "@upkeep/api/notifier/Schema";
import { Service } from "@upkeep/api/notifier/Service";
import {
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  Schedule,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { Channel } from "../machines/Channel.ts";
import { WorkTimeCalendar } from "../runs/WorkTimeCalendar.ts";
import { ServerConfig } from "../store/Config.ts";
import { newId } from "../store/ids.ts";
import { PushSender, type Vapid } from "./Push.ts";

interface SubscriptionRow {
  readonly id: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly label: string;
  readonly at: string;
}

const decodeSubscribed = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.NonEmptyString,
    label: Schema.String,
    at: Schema.DateTimeUtcFromString,
  }),
);

const toSubscribed = (row: SubscriptionRow): Subscribed =>
  decodeSubscribed({ id: row.id, label: row.label, at: row.at });

const duplicateWindow = Duration.minutes(10);
const keysKeptFor = Duration.days(1);
const sweepEvery = Duration.hours(1);

const payloadOf = (notification: Notification) =>
  JSON.stringify({
    title: notification.title,
    body: notification.body,
    link: notification.url ?? "./",
    tag: notification.key,
    level: notification.urgent || notification.active ? "alert" : "passive",
  });

export const layerSql = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const held = yield* Held;
    const log = yield* Log;
    const machines = yield* Machines;
    const channel = yield* Channel;
    const calendar = yield* WorkTimeCalendar;
    const config = yield* ServerConfig;
    const sender = yield* PushSender;

    const gate = yield* Semaphore.make(1);

    const subscriptionRows =
      sql<SubscriptionRow>`SELECT * FROM push_subscriptions
      ORDER BY at DESC, id DESC`.pipe(Effect.orDie);

    const vapid = Effect.fn("Notifier.vapid")(function* () {
      const found = yield* sql<{
        readonly public_key: string;
        readonly private_key: string;
      }>`SELECT public_key, private_key FROM vapid WHERE id = 1`.pipe(
        Effect.orDie,
      );

      const first = found[0];

      if (first !== undefined)
        return {
          publicKey: first.public_key,
          privateKey: first.private_key,
        } satisfies Vapid;

      const made = yield* sender.generateKeys;

      yield* sql`INSERT OR IGNORE INTO vapid (id, public_key, private_key)
        VALUES (1, ${made.publicKey}, ${made.privateKey})`.pipe(Effect.orDie);

      const stored = yield* sql<{
        readonly public_key: string;
        readonly private_key: string;
      }>`SELECT public_key, private_key FROM vapid WHERE id = 1`.pipe(
        Effect.orDie,
      );

      const row = stored[0];

      if (row === undefined)
        return yield* Effect.die("The VAPID keys vanished after their insert");

      return {
        publicKey: row.public_key,
        privateKey: row.private_key,
      } satisfies Vapid;
    });

    const desktops = Effect.gen(function* () {
      const all = yield* machines.list();

      return all
        .filter(
          (machine) =>
            machine.connected &&
            machine.capabilities.tools.includes("notify-send"),
        )
        .map((machine) => machine.id);
    });

    const notify = Effect.fn("Notifier.notify")(function* (
      notification: Notification,
    ) {
      const now = yield* DateTime.now;

      const phones = yield* subscriptionRows;
      const machineIds = yield* desktops;

      const targets: ReadonlyArray<Target> = [
        ...phones.map((row) =>
          Target.cases.Phone.make({ subscription: row.id }),
        ),
        ...machineIds.map((machine) => Target.cases.Desktop.make({ machine })),
      ];

      const decision = yield* gate.withPermits(1)(
        Effect.gen(function* () {
          const recent = yield* sql<{
            readonly key: string;
          }>`SELECT key FROM notify_keys
            WHERE at > ${DateTime.formatIso(DateTime.subtractDuration(now, duplicateWindow))}`.pipe(
            Effect.orDie,
          );

          const status = yield* calendar.status;

          const decision = decide({
            notification,
            now: DateTime.setZone(now, config.zone),
            workTime: status.workTime,
            away: status.away,
            targets,
            recentKeys: recent.map((row) => row.key),
          });

          if (Predicate.isTagged(decision, "Sent"))
            yield* sql`INSERT INTO notify_keys (key, at)
              VALUES (${notification.key}, ${DateTime.formatIso(now)})
              ON CONFLICT (key) DO UPDATE SET at = excluded.at`.pipe(
              Effect.orDie,
            );

          return decision;
        }),
      );

      if (Predicate.isTagged(decision, "Quiet")) return decision;

      const keys = yield* vapid();
      const payload = payloadOf(notification);

      yield* Effect.forEach(
        phones,
        (row) =>
          sender
            .send(
              {
                endpoint: row.endpoint,
                keys: { p256dh: row.p256dh, auth: row.auth },
              },
              payload,
              keys,
            )
            .pipe(
              Effect.catchTag("PushGone", () =>
                sql`DELETE FROM push_subscriptions WHERE id = ${row.id}`.pipe(
                  Effect.orDie,
                ),
              ),
              Effect.catchTag("PushFailed", (error) =>
                log
                  .append({
                    kind: "system",
                    text: `A push to ${row.label} failed: ${error.message}`,
                    notable: false,
                    level: "warn",
                  })
                  .pipe(Effect.ignore),
              ),
            ),
        { concurrency: 4, discard: true },
      );

      yield* Effect.forEach(
        machineIds,
        (machine) =>
          channel.worker(machine).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.void,
                onSome: (client) =>
                  client["worker.notify"](notification).pipe(
                    Effect.ignoreCause,
                  ),
              }),
            ),
          ),
        { concurrency: 4, discard: true },
      );

      return decision;
    });

    const subscribe = Effect.fn("Notifier.subscribe")(function* (
      input: Subscription,
    ) {
      const id = yield* newId("sub");
      const at = DateTime.formatIso(yield* DateTime.now);

      yield* sql`INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, label, at)
        VALUES (${id}, ${input.endpoint}, ${input.keys.p256dh}, ${input.keys.auth}, ${input.label}, ${at})
        ON CONFLICT (endpoint) DO UPDATE SET
          p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label`.pipe(
        Effect.orDie,
      );

      const rows = yield* sql<SubscriptionRow>`SELECT * FROM push_subscriptions
        WHERE endpoint = ${input.endpoint}`.pipe(Effect.orDie);

      const row = rows[0];

      if (row === undefined)
        return yield* Effect.die(
          "A push subscription vanished after its upsert",
        );

      return toSubscribed(row);
    });

    const unsubscribe = Effect.fn("Notifier.unsubscribe")(function* (
      input: SubscriptionRef,
    ) {
      const removed = yield* sql<{
        readonly id: string;
      }>`DELETE FROM push_subscriptions WHERE id = ${input.id} RETURNING id`.pipe(
        Effect.orDie,
      );

      if (removed.length === 0)
        return yield* new SubscriptionNotFound({ id: input.id });
    });

    const subscriptions = Effect.fn("Notifier.subscriptions")(function* () {
      return (yield* subscriptionRows).map(toSubscribed);
    });

    const publicKey = Effect.fn("Notifier.publicKey")(function* () {
      return (yield* vapid()).publicKey;
    });

    // release-17: Part F stores the groups, filters `notify` by each device's
    // categories and sends `expires`, `actions` and `close` in the payload (3k)
    const setCategories = Effect.fn("Notifier.setCategories")(function* (
      _input: SetCategories,
    ) {
      return yield* Effect.die(
        "not built yet: Part F (notifier.setCategories)",
      );
    });

    const notified = new Set<string>();

    yield* held.changes().pipe(
      Stream.runForEach((item) =>
        item.state === "open" && item.urgent && !notified.has(item.id)
          ? Effect.sync(() => notified.add(item.id)).pipe(
              Effect.andThen(
                notify({
                  title: item.title,
                  body: item.summary,
                  coordinator: item.coordinator,
                  held: item.id,
                  key: `held:${item.id}`,
                  urgent: true,
                  active: false,
                }),
              ),
              Effect.catchCause((cause) =>
                Effect.logError("A held notification failed", cause),
              ),
            )
          : Effect.void,
      ),
      Effect.forkScoped,
    );

    yield* Effect.yieldNow;

    const sweep = Effect.gen(function* () {
      const cutoff = DateTime.subtractDuration(
        yield* DateTime.now,
        keysKeptFor,
      );

      yield* sql`DELETE FROM notify_keys WHERE at < ${DateTime.formatIso(cutoff)}`;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("The notification keys sweep failed", cause),
      ),
    );

    yield* sweep.pipe(
      Effect.repeat(Schedule.spaced(sweepEvery)),
      Effect.forkScoped,
    );

    return Service.of({
      notify,
      subscribe,
      unsubscribe,
      subscriptions,
      setCategories,
      publicKey,
    });
  }),
);
