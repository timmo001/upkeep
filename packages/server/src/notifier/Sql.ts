/**
 * The Notifier service over SQL: phone and desktop pushes from the one pure
 * decider, `decide`. Targets are every phone subscription whose categories
 * include the notification's, and each connected machine that has
 * `notify-send`; phones get a web push, with a dead subscription (a 404 or
 * 410 from the push service) deleted on the spot and any other refusal
 * logged with the status and body the push service gave, and desktops are
 * asked through the worker channel in the background, errors ignored: nothing
 * waits on a desktop. Keys of what was sent are kept so the same key twice
 * inside ten minutes sends once, and swept daily.
 *
 * An urgent item Held opens notifies by itself, with an expiry and, for a
 * permission, Allow once and Deny buttons the service worker answers in
 * place (the Android app opens Decisions for them instead, as does a tap);
 * when the item is answered, withdrawn or superseded the push is taken
 * back, from the devices it was sent to and no others, and the pop-up from
 * the desktops that can close one (those with `gdbus`). The key is forgotten
 * only once the phones are told, and each start takes back whatever is still
 * kept for a settled item, as changes aren't kept across a restart. A device
 * that opted into `live` also gets one Live Update while work runs (from
 * Live), at most once in a while, taken back from those devices when it's
 * idle.
 *
 * A subscription keeps the token that made it. A light token's phone, or a
 * revoked token's, gets none of the above, only what `TokenPush` sends to
 * that one token. `TokenPush` also sends a reply in the user's own thread to
 * the full phones.
 */
import { CurrentCaller } from "@upkeep/api/auth";
import { Service as Held } from "@upkeep/api/held/Service";
import type { Held as HeldItem } from "@upkeep/api/held/Schema";
import { permissionNotification } from "@upkeep/api/held/permission-format";
import { HeldId, type MachineId } from "@upkeep/api/ids";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { Service as Live } from "@upkeep/api/live/Service";
import type { LiveItem } from "@upkeep/api/live/Schema";
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { decide } from "@upkeep/api/notifier/decide";
import {
  Category,
  Decision,
  DeviceKind,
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
  Context,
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
import { TokenPush } from "./TokenPush.ts";

interface SubscriptionRow {
  readonly id: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly label: string;
  readonly at: string;
  readonly categories: string | null;
  readonly token: string | null;
}

const decodeCategories = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Category)),
);

const decodePhones = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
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

const toSubscribed = (row: SubscriptionRow, kind: DeviceKind): Subscribed => ({
  ...decodeSubscribed({
    id: row.id,
    label: row.label,
    at: row.at,
    categories: categoriesOf(row),
  }),
  kind,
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

/** A permission's words, short and plain: a push has room for a few lines, and its payload a few kilobytes. */
const permissionWords = (item: HeldItem) => {
  if (item.permission !== undefined)
    return permissionNotification(item.permission);

  // One an older worker held: its command, without the line that names its prompt
  const [command = ""] = item.summary
    .replace(/(?:^|\n)Permission \S+\s*$/, "")
    .split("\n");

  return {
    title: item.title.split("\n")[0]?.slice(0, 100) ?? "",
    body: command.slice(0, 200),
  };
};

const heldNotification = (item: HeldItem, now: DateTime.Utc): Notification => {
  const category = categoryOfHeld(item.kind);

  const actions = item.choices
    .filter(
      (choice) =>
        item.kind === "permission" && answerChoices.includes(choice.id),
    )
    .map((choice) => ({ id: choice.id, label: choice.label }));

  const words =
    item.kind === "permission"
      ? permissionWords(item)
      : { title: item.title, body: item.summary };

  return {
    ...words,
    coordinator: item.coordinator,
    held: item.id,
    key: `held:${item.id}`,
    url: "./?sheet=decisions",
    urgent: true,
    active: false,
    category,
    expires: DateTime.addDuration(now, worthShowingFor(category)),
    ...(actions.length > 0 && { actions }),
  };
};

export const layerSql = Layer.effectContext(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const held = yield* Held;
    const infra = yield* Infra;
    const live = yield* Live;
    const log = yield* Log;
    const machines = yield* Machines;
    const channel = yield* Channel;
    const calendar = yield* WorkTimeCalendar;
    const config = yield* ServerConfig;
    const sender = yield* PushSender;
    const scope = yield* Effect.scope;

    const gate = yield* Semaphore.make(1);

    // Take-backs one at a time, so the start's check and a live change never both send the same one
    const withdrawing = yield* Semaphore.make(1);

    const subscriptionRows =
      sql<SubscriptionRow>`SELECT * FROM push_subscriptions
      ORDER BY at DESC, id DESC`.pipe(Effect.orDie);

    /** What each device is sent, by the tokens there are now. */
    const deviceKinds = Effect.gen(function* () {
      const tokens = new Map(
        (yield* infra.tokens()).map((token) => [token.id, token]),
      );

      return (row: SubscriptionRow): DeviceKind => {
        // A subscription made before tokens were recorded is a full one's
        if (row.token === null) return DeviceKind.cases.Full.make({});

        const token = tokens.get(row.token);

        if (token === undefined) return DeviceKind.cases.Revoked.make({});

        return token.scope === "light"
          ? DeviceKind.cases.Light.make({ name: token.name })
          : DeviceKind.cases.Full.make({});
      };
    });

    /** The devices Upkeep's own alerts may go to: the full ones. */
    const alertRows = Effect.gen(function* () {
      const rows = yield* subscriptionRows;
      const kindOf = yield* deviceKinds;

      return rows.filter((row) => Predicate.isTagged(kindOf(row), "Full"));
    });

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

    /** The connected machines with every one of these tools. */
    const desktopsWith = (...tools: ReadonlyArray<string>) =>
      machines
        .list()
        .pipe(
          Effect.map((all) =>
            all
              .filter(
                (machine) =>
                  machine.connected &&
                  tools.every((tool) =>
                    machine.capabilities.tools.includes(tool),
                  ),
              )
              .map((machine) => machine.id),
          ),
        );

    /** Asks each desktop in the background: one with no notification service can take over a minute to answer. */
    const popUp = (
      machineIds: ReadonlyArray<MachineId>,
      notification: Notification,
    ) =>
      Effect.forEach(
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
            Effect.forkIn(scope),
          ),
        { discard: true },
      );

    /** One push to one device, and whether it's done with: a dead subscription is deleted, any other refusal is logged with what the service said. */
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
          Effect.as(true),
          Effect.catchTag("PushGone", () =>
            sql`DELETE FROM push_subscriptions WHERE id = ${row.id}`.pipe(
              Effect.orDie,
              Effect.as(true),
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
              .pipe(Effect.ignore, Effect.as(false)),
          ),
        );

    /** Pushes to each device, and answers those the push didn't reach. */
    const deliverAll = (
      rows: ReadonlyArray<SubscriptionRow>,
      payload: string,
      delivery: Delivery,
    ) =>
      Effect.gen(function* () {
        const keys = yield* vapid();

        const missed = yield* Effect.forEach(
          rows,
          (row) =>
            deliver(row, payload, delivery, keys).pipe(
              Effect.map((done) => (done ? [] : [row])),
            ),
          { concurrency: 4 },
        );

        return missed.flat();
      });

    /** The subscription ids a send recorded in its `notify_keys` row. */
    const recipientsOf = (stored: string | null | undefined) =>
      Option.getOrElse(decodePhones(stored), (): ReadonlyArray<string> => []);

    /**
     * Tells the devices that were sent the notification with this key to close
     * it, and no others: a device that showed nothing has nothing to close, and
     * a push that shows nothing costs the site its push in some browsers. The
     * key is kept, with the phones still to tell, until every one is told.
     */
    const takeBack = Effect.fn("Notifier.takeBack")(
      function* (notification: Notification) {
        const { key } = notification;

        const kept = yield* sql<{
          readonly phones: string | null;
        }>`SELECT phones FROM notify_keys WHERE key = ${key}`.pipe(
          Effect.orDie,
        );

        if (kept[0] === undefined)
          return Decision.cases.Quiet.make({ reason: "muted" });

        const sentTo = recipientsOf(kept[0].phones);

        const phones = (yield* subscriptionRows).filter((row) =>
          sentTo.includes(row.id),
        );

        // A worker that doesn't offer `gdbus` would show a take-back as a new pop-up
        const machineIds = yield* desktopsWith("notify-send", "gdbus");

        yield* popUp(machineIds, notification);

        const missed =
          phones.length === 0
            ? []
            : yield* deliverAll(phones, closePayload(key), {
                ttlSeconds: Duration.toSeconds(Duration.days(1)),
                urgent: true,
              });

        yield* (
          missed.length === 0
            ? sql`DELETE FROM notify_keys WHERE key = ${key}`
            : sql`UPDATE notify_keys SET phones = ${JSON.stringify(missed.map((row) => row.id))} WHERE key = ${key}`
        ).pipe(Effect.orDie);

        const targets: ReadonlyArray<Target> = [
          ...phones.map((row) =>
            Target.cases.Phone.make({ subscription: row.id }),
          ),
          ...machineIds.map((machine) =>
            Target.cases.Desktop.make({ machine }),
          ),
        ];

        return targets.length === 0
          ? Decision.cases.Quiet.make({ reason: "muted" })
          : Decision.cases.Sent.make({ targets });
      },
      (effect) => withdrawing.withPermits(1)(effect),
    );

    const notify = Effect.fn("Notifier.notify")(function* (
      notification: Notification,
    ) {
      if (notification.close === true) return yield* takeBack(notification);

      const now = yield* DateTime.now;

      const phones = (yield* alertRows).filter((row) =>
        wants(categoriesOf(row), notification.category),
      );

      const machineIds = yield* desktopsWith("notify-send");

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

          if (Predicate.isTagged(decision, "Sent")) {
            const earlier = yield* sql<{
              readonly phones: string | null;
            }>`SELECT phones FROM notify_keys WHERE key = ${notification.key}`.pipe(
              Effect.orDie,
            );

            const sentTo = JSON.stringify([
              ...new Set([
                ...recipientsOf(earlier[0]?.phones),
                ...phones.map((row) => row.id),
              ]),
            ]);

            yield* sql`INSERT INTO notify_keys (key, at, phones)
              VALUES (${notification.key}, ${DateTime.formatIso(now)}, ${sentTo})
              ON CONFLICT (key) DO UPDATE SET at = excluded.at, phones = excluded.phones`.pipe(
              Effect.orDie,
            );
          }

          return decision;
        }),
      );

      if (Predicate.isTagged(decision, "Quiet")) return decision;

      yield* deliverAll(phones, payloadOf(notification), {
        ttlSeconds: ttlSeconds(notification, now),
        urgent: notification.urgent,
      });

      yield* popUp(machineIds, notification);

      return decision;
    });

    /** Work running, as Live last said, and what the opted-in devices were last shown of it. */
    const liveItems = yield* Ref.make<ReadonlyMap<string, LiveItem>>(new Map());

    /** The status the devices were last shown, and which devices were sent it, so only they are told to close it. */
    const liveShown = yield* Ref.make<{
      readonly status: string;
      readonly devices: ReadonlyArray<string>;
    }>({ status: "", devices: [] });

    const liveSignal = yield* Queue.sliding<void>(1);

    const askLive = Queue.offer(liveSignal, undefined);

    /** Forgets what status was shown, so the work running now reaches whoever opted in since. */
    const refreshLive = Ref.update(liveShown, (shown) => ({
      ...shown,
      status: "",
    })).pipe(Effect.andThen(askLive));

    const liveDelivery = {
      ttlSeconds: Duration.toSeconds(liveTtl),
      urgent: false,
    } satisfies Delivery;

    /** Shows each opted-in device the work running now, or takes the update back from the devices that were shown it when it's idle. */
    const liveUpdate = Effect.gen(function* () {
      const running = runningOf((yield* Ref.get(liveItems)).values());
      const status = running?.status ?? "";
      const shown = yield* Ref.get(liveShown);

      if (
        status === shown.status &&
        (running !== undefined || shown.devices.length === 0)
      )
        return;

      const phones = yield* subscriptionRows;

      const targets =
        running === undefined
          ? []
          : (yield* alertRows).filter((row) =>
              wants(categoriesOf(row), "live"),
            );

      const stale = phones.filter(
        (row) =>
          shown.devices.includes(row.id) &&
          !targets.some((target) => target.id === row.id),
      );

      yield* Ref.set(liveShown, {
        status,
        devices: targets.map((row) => row.id),
      });

      if (stale.length > 0)
        yield* deliverAll(stale, closePayload(liveTag), liveDelivery);

      if (running !== undefined && targets.length > 0)
        yield* deliverAll(targets, livePayload(running), liveDelivery);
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

      const caller = yield* Effect.serviceOption(CurrentCaller);
      const token = Option.isSome(caller) ? caller.value.token : null;

      yield* sql`INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, label, at, categories, token)
        VALUES (${id}, ${input.endpoint}, ${input.keys.p256dh}, ${input.keys.auth}, ${input.label}, ${at}, ${categories}, ${token})
        ON CONFLICT (endpoint) DO UPDATE SET
          p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label,
          categories = COALESCE(excluded.categories, push_subscriptions.categories),
          token = excluded.token`.pipe(Effect.orDie);

      const rows = yield* sql<SubscriptionRow>`SELECT * FROM push_subscriptions
        WHERE endpoint = ${input.endpoint}`.pipe(Effect.orDie);

      const row = rows[0];

      if (row === undefined)
        return yield* Effect.die(
          "A push subscription vanished after its upsert",
        );

      yield* refreshLive;

      return toSubscribed(row, (yield* deviceKinds)(row));
    });

    const unsubscribe = Effect.fn("Notifier.unsubscribe")(function* (
      input: SubscriptionRef,
    ) {
      const caller = yield* Effect.serviceOption(CurrentCaller);

      // A light token takes away only what it subscribed itself
      const own =
        Option.isSome(caller) && caller.value.scope === "light"
          ? caller.value.token
          : null;

      const removed = yield* sql<{
        readonly id: string;
      }>`DELETE FROM push_subscriptions WHERE id = ${input.id}
        AND (${own} IS NULL OR token = ${own}) RETURNING id`.pipe(Effect.orDie);

      if (removed.length === 0)
        return yield* new SubscriptionNotFound({ id: input.id });
    });

    const subscriptions = Effect.fn("Notifier.subscriptions")(function* () {
      const rows = yield* subscriptionRows;
      const kindOf = yield* deviceKinds;

      return rows.map((row) => toSubscribed(row, kindOf(row)));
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
      const shown = yield* Ref.get(liveShown);

      if (
        shown.devices.includes(row.id) &&
        !categoriesOf(row).includes("live")
      ) {
        yield* Ref.set(liveShown, {
          ...shown,
          devices: shown.devices.filter((id) => id !== row.id),
        });

        yield* deliverAll([row], closePayload(liveTag), liveDelivery);
      }

      yield* refreshLive;

      return toSubscribed(row, (yield* deviceKinds)(row));
    });

    const notified = new Set<string>();

    const sentBefore = (key: string) =>
      sql<{
        readonly key: string;
      }>`SELECT key FROM notify_keys WHERE key = ${key}`.pipe(
        Effect.orDie,
        Effect.map((rows) => rows.length > 0),
      );

    const withdraw = (id: HeldId, title: string) =>
      notify({
        title,
        body: "",
        held: id,
        key: `held:${id}`,
        urgent: false,
        active: false,
        close: true,
      });

    const onHeld = Effect.fn("Notifier.onHeld")(function* (item: HeldItem) {
      if (item.state === "open") {
        if (!item.urgent || notified.has(item.id)) return;

        notified.add(item.id);

        // It may have been settled while this change waited its turn
        const current = yield* held.get({ held: item.id });

        if (current.state === "open")
          yield* notify(heldNotification(current, yield* DateTime.now));

        return;
      }

      // Taking it back forgets the key, so a second change to the closed item has nothing to close
      if (yield* sentBefore(`held:${item.id}`))
        yield* withdraw(item.id, item.title);
    });

    /** Takes back what's still kept for a settled item: its change may have gone with a restart, or its take-back may have failed. */
    const withdrawSettled = Effect.gen(function* () {
      const rows = yield* sql<{
        readonly key: string;
      }>`SELECT key FROM notify_keys WHERE key LIKE 'held:%'`.pipe(
        Effect.orDie,
      );

      yield* Effect.forEach(
        rows,
        ({ key }) => {
          const id = HeldId.make(key.slice("held:".length));

          return held.get({ held: id }).pipe(
            Effect.flatMap((item) =>
              item.state === "open" ? Effect.void : onHeld(item),
            ),
            Effect.catchTag("HeldNotFound", () => withdraw(id, "Upkeep")),
            Effect.catchCause((cause) =>
              Effect.logError("A held notification failed", cause),
            ),
          );
        },
        { discard: true },
      );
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

    // After subscribing, so nothing settles unseen in between
    yield* withdrawSettled.pipe(
      Effect.catchCause((cause) =>
        Effect.logError("Taking back settled notifications failed", cause),
      ),
      Effect.forkScoped,
    );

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

    const answer = Effect.fnUntraced(function* (
      phones: ReadonlyArray<SubscriptionRow>,
      notification: Notification,
    ) {
      if (phones.length > 0)
        yield* deliverAll(phones, payloadOf(notification), {
          ttlSeconds: ttlSeconds(notification, yield* DateTime.now),
          urgent: notification.urgent,
        });

      return phones.length;
    });

    const tokenPush = TokenPush.of({
      send: Effect.fn("Notifier.sendToToken")(function* ({
        token,
        notification,
      }) {
        return yield* answer(
          (yield* subscriptionRows).filter((row) => row.token === token),
          notification,
        );
      }),
      sendToUser: Effect.fn("Notifier.sendToUser")(function* ({
        notification,
      }) {
        return yield* answer(yield* alertRows, notification);
      }),
    });

    return Context.make(
      Service,
      Service.of({
        notify,
        subscribe,
        unsubscribe,
        subscriptions,
        setCategories,
        publicKey,
      }),
    ).pipe(Context.add(TokenPush, tokenPush));
  }),
);
