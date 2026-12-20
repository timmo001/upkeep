/**
 * The Notifier service over SQL: phone and desktop pushes from the one pure
 * decider, `decide`. Targets are every phone subscription whose categories
 * include the notification's, and each connected machine that has
 * `notify-send`; phones get a web push, with a dead subscription (a 404 or
 * 410 from the push service) deleted on the spot and any other refusal
 * logged with the status and body the push service gave, and desktops are
 * asked through the worker channel, errors ignored. Keys of what was sent
 * are kept so the same key twice inside ten minutes sends once, and swept
 * daily.
 *
 * An urgent item Held opens notifies by itself, with an expiry and, for a
 * permission, Allow once and Deny buttons the service worker answers in
 * place; when the item is answered, withdrawn or superseded the push is taken
 * back. A device that opted into `live` also gets one Live Update while work
 * runs (from Live), at most once in a while, taken back when it's idle.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import type { Held as HeldItem } from "@upkeep/api/held/Schema";
import { Service as Live } from "@upkeep/api/live/Service";
import type { LiveItem } from "@upkeep/api/live/Schema";
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { decide } from "@upkeep/api/notifier/decide";
import {
  Category,
  Decision,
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
  Queue,
  Ref,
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
import {
  applyLive,
  categoryOfHeld,
  closePayload,
  defaultCategories,
  keyOf,
  liveTag,
  livePayload,
  payloadOf,
  runningOf,
  ttlSeconds,
  wants,
  worthShowingFor,
} from "./payload.ts";
import {
  type Delivery,
  type PushFailed,
  PushSender,
  type Vapid,
} from "./Push.ts";

interface SubscriptionRow {
  readonly id: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly label: string;
  readonly at: string;
  readonly categories: string | null;
}

const decodeCategories = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Category)),
);

/** A device's groups: what it chose, else every group but the opt-in ones. */
const categoriesOf = (row: SubscriptionRow): ReadonlyArray<Category> =>
  row.categories === null
    ? defaultCategories
    : Option.getOrElse(
        decodeCategories(row.categories),
        () => defaultCategories,
      );

const decodeSubscribed = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.NonEmptyString,
    label: Schema.String,
    at: Schema.DateTimeUtcFromString,
    categories: Schema.Array(Category),
  }),
);

const toSubscribed = (row: SubscriptionRow): Subscribed =>
  decodeSubscribed({
    id: row.id,
    label: row.label,
    at: row.at,
    categories: categoriesOf(row),
  });

const duplicateWindow = Duration.minutes(10);
const keysKeptFor = Duration.days(1);
const sweepEvery = Duration.hours(1);

/** Live Updates go out at most this often, so a busy hour isn't a notification a second. */
const liveEvery = Duration.seconds(15);
const liveTtl = Duration.minutes(1);

/** A refused push in a Log line: what the push service said, and what a 401 or 403 means for this server. */
const refusalText = (label: string, error: PushFailed) => {
  const said = error.body === "" ? "" : `: ${error.body}`;

  if (error.status === 401 || error.status === 403)
    return `A push to ${label} was refused (${error.status}): the push service doesn't accept this server's VAPID key for it, so the device needs to subscribe again${said}`;

  const status = error.status === undefined ? "" : ` (${error.status})`;

  return `A push to ${label} failed${status}: ${error.message}${said}`;
};

/** The buttons a push answers in place, taken from the item's own choices. */
const answerChoices = ["allow-once", "deny"];

const heldNotification = (item: HeldItem, now: DateTime.Utc): Notification => {
  const category = categoryOfHeld(item.kind);

  const actions = item.choices
    .filter(
      (choice) =>
        item.kind === "permission" && answerChoices.includes(choice.id),
    )
    .map((choice) => ({ id: choice.id, label: choice.label }));

  return {
    title: item.title,
    body: item.summary,
    coordinator: item.coordinator,
    held: item.id,
    key: `held:${item.id}`,
    urgent: true,
    active: false,
    category,
    expires: DateTime.addDuration(now, worthShowingFor(category)),
    ...(actions.length > 0 && { actions }),
  };
};

export const layerSql = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const held = yield* Held;
    const live = yield* Live;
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

    /** One push to one device: a dead subscription is deleted, any other refusal is logged with what the service said. */
    const deliver = (
      row: SubscriptionRow,
      payload: string,
      delivery: Delivery,
      keys: Vapid,
    ) =>
      sender
        .send(
          {
            endpoint: row.endpoint,
            keys: { p256dh: row.p256dh, auth: row.auth },
          },
          payload,
          keys,
          delivery,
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
                text: refusalText(row.label, error),
                notable: false,
                level: "warn",
              })
              .pipe(Effect.ignore),
          ),
        );

    const deliverAll = (
      rows: ReadonlyArray<SubscriptionRow>,
      payload: string,
      delivery: Delivery,
    ) =>
      Effect.gen(function* () {
        const keys = yield* vapid();

        yield* Effect.forEach(
          rows,
          (row) => deliver(row, payload, delivery, keys),
          { concurrency: 4, discard: true },
        );
      });

    /** Tells every phone to close the notification with this key; the ones it never reached ignore it. */
    const takeBack = Effect.fn("Notifier.takeBack")(function* (key: string) {
      const phones = yield* subscriptionRows;

      if (phones.length === 0)
        return Decision.cases.Quiet.make({ reason: "muted" });

      yield* deliverAll(phones, closePayload(key), {
        ttlSeconds: Duration.toSeconds(Duration.days(1)),
        urgent: true,
      });

      return Decision.cases.Sent.make({
        targets: phones.map((row) =>
          Target.cases.Phone.make({ subscription: row.id }),
        ),
      });
    });

    const notify = Effect.fn("Notifier.notify")(function* (
      notification: Notification,
    ) {
      if (notification.close === true) return yield* takeBack(notification.key);

      const now = yield* DateTime.now;

      const phones = (yield* subscriptionRows).filter((row) =>
        wants(categoriesOf(row), notification.category),
      );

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

      yield* deliverAll(phones, payloadOf(notification), {
        ttlSeconds: ttlSeconds(notification, now),
        urgent: notification.urgent,
      });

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

    /** Work running, as Live last said, and what the opted-in devices were last shown of it. */
    const liveItems = yield* Ref.make<ReadonlyMap<string, LiveItem>>(new Map());
    const liveShown = yield* Ref.make("");
    const liveSignal = yield* Queue.sliding<void>(1);

    const askLive = Queue.offer(liveSignal, undefined);

    /** Forgets what devices were shown, so the work running now reaches whoever opted in since. */
    const refreshLive = Ref.set(liveShown, "").pipe(Effect.andThen(askLive));

    const liveDelivery = {
      ttlSeconds: Duration.toSeconds(liveTtl),
      urgent: false,
    } satisfies Delivery;

    /** Shows each opted-in device the work running now, or takes the update back when it's idle. */
    const liveUpdate = Effect.gen(function* () {
      const running = runningOf((yield* Ref.get(liveItems)).values());
      const status = running?.status ?? "";

      if (status === (yield* Ref.get(liveShown))) return;

      yield* Ref.set(liveShown, status);

      const phones = yield* subscriptionRows;

      if (phones.length === 0) return;

      if (running === undefined)
        return yield* deliverAll(phones, closePayload(liveTag), liveDelivery);

      yield* deliverAll(
        phones.filter((row) => wants(categoriesOf(row), "live")),
        livePayload(running),
        liveDelivery,
      );
    });

    const subscribe = Effect.fn("Notifier.subscribe")(function* (
      input: Subscription,
    ) {
      const id = yield* newId("sub");
      const at = DateTime.formatIso(yield* DateTime.now);

      const categories =
        input.categories === undefined
          ? null
          : JSON.stringify(input.categories);

      yield* sql`INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, label, at, categories)
        VALUES (${id}, ${input.endpoint}, ${input.keys.p256dh}, ${input.keys.auth}, ${input.label}, ${at}, ${categories})
        ON CONFLICT (endpoint) DO UPDATE SET
          p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label,
          categories = COALESCE(excluded.categories, push_subscriptions.categories)`.pipe(
        Effect.orDie,
      );

      const rows = yield* sql<SubscriptionRow>`SELECT * FROM push_subscriptions
        WHERE endpoint = ${input.endpoint}`.pipe(Effect.orDie);

      const row = rows[0];

      if (row === undefined)
        return yield* Effect.die(
          "A push subscription vanished after its upsert",
        );

      yield* refreshLive;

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

    const setCategories = Effect.fn("Notifier.setCategories")(function* (
      input: SetCategories,
    ) {
      const rows = yield* sql<SubscriptionRow>`UPDATE push_subscriptions
        SET categories = ${JSON.stringify([...new Set(input.categories)])}
        WHERE id = ${input.id} RETURNING *`.pipe(Effect.orDie);

      const row = rows[0];

      if (row === undefined)
        return yield* new SubscriptionNotFound({ id: input.id });

      // A device that just opted out stops showing the update, and one that just opted in gets the work running now
      if (
        (yield* Ref.get(liveShown)) !== "" &&
        !categoriesOf(row).includes("live")
      )
        yield* deliverAll([row], closePayload(liveTag), liveDelivery);

      yield* refreshLive;

      return toSubscribed(row);
    });

    const notified = new Set<string>();

    const sentBefore = (key: string) =>
      sql<{
        readonly key: string;
      }>`SELECT key FROM notify_keys WHERE key = ${key}`.pipe(
        Effect.orDie,
        Effect.map((rows) => rows.length > 0),
      );

    const onHeld = Effect.fn("Notifier.onHeld")(function* (item: HeldItem) {
      const key = `held:${item.id}`;

      if (item.state === "open") {
        if (!item.urgent || notified.has(item.id)) return;

        notified.add(item.id);
        yield* notify(heldNotification(item, yield* DateTime.now));

        return;
      }

      if (!(yield* sentBefore(key))) return;

      // Once it's taken back a second change to the closed item has nothing to close
      yield* sql`DELETE FROM notify_keys WHERE key = ${key}`.pipe(Effect.orDie);

      yield* notify({
        title: item.title,
        body: "",
        held: item.id,
        key,
        urgent: false,
        active: false,
        close: true,
      });
    });

    yield* held.changes().pipe(
      Stream.runForEach((item) =>
        onHeld(item).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("A held notification failed", cause),
          ),
        ),
      ),
      Effect.forkScoped,
    );

    yield* live.changes({}).pipe(
      Stream.runForEach((change) =>
        Ref.update(liveItems, (items) => applyLive(items, change)).pipe(
          Effect.andThen(askLive),
        ),
      ),
      Effect.forkScoped,
    );

    yield* Effect.yieldNow;

    yield* Ref.set(
      liveItems,
      new Map((yield* live.snapshot({})).map((item) => [keyOf(item), item])),
    );
    yield* askLive;

    yield* Queue.take(liveSignal).pipe(
      Effect.andThen(liveUpdate),
      Effect.catchCause((cause) =>
        Effect.logError("A Live Update failed", cause),
      ),
      Effect.andThen(Effect.sleep(liveEvery)),
      Effect.forever,
      Effect.forkScoped,
    );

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
