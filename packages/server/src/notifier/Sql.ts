/**
 * The Notifier service over SQL: phone and desktop pushes from the one pure
 * decider, `decide`. Targets are every phone subscription whose categories
 * include the notification's, and each connected machine that has
 * `notify-send` and isn't turned off or out of that group; phones get a web
 * push, with a dead subscription (a 404 or 410 from the push service) deleted
 * on the spot and any other refusal logged with the status and body the push
 * service gave, and desktops are asked through the worker channel in the
 * background, errors ignored: nothing waits on a desktop. Keys of what was
 * sent are kept so the same key twice inside ten minutes sends once, and
 * swept daily.
 *
 * A push service can refuse a new address for a few seconds, so one turned on
 * less than a minute ago isn't deleted on a 404 or 410. The notification or
 * take-back it refused is tried again in the background 5, 15, 30 and 60
 * seconds after it was turned on, and it's deleted if the last is refused too.
 * A notification isn't tried again once it has been taken back, has expired,
 * its item is settled or the device's token is revoked. Live Updates aren't
 * tried again. A restart loses the pending tries, never the subscription.
 *
 * Pushes go out four at a time. A device whose push hasn't left when the
 * notification is taken back is never sent it, nor a close unless an earlier
 * push under the key may still show; one whose push is on its way is closed
 * once it lands.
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
import { MachineNotFound } from "@upkeep/api/machines/Schema";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { decide } from "@upkeep/api/notifier/decide";
import {
  Category,
  type Computer,
  computerCategories,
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
  /** When it was last turned on; `at` stays the first time. */
  readonly renewed_at: string | null;
}

/** A computer someone chose for: one with no row is on, with every group. */
interface ComputerRow {
  readonly machine: string;
  readonly enabled: number;
  readonly categories: string;
}

/** What a push came to: `refused` is a 404 or 410 to an address too new to drop. */
type Pushed = "sent" | "refused" | "dropped" | "failed";

/** What a device is still owed under one key. */
interface Owed {
  readonly key: string;
  /** The notification it has yet to be shown; nothing once it's owed the take-back. */
  show: Notification | undefined;
  /** An earlier push under the key may still show, so it's closed even if this one never leaves. */
  readonly shownBefore: boolean;
  takenBack: boolean;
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

const toComputer = (
  machine: MachineId,
  row: ComputerRow | undefined,
): Computer => ({
  machine,
  on: row === undefined || row.enabled === 1,
  categories:
    row === undefined
      ? computerCategories
      : Option.getOrElse(
          decodeCategories(row.categories),
          () => computerCategories,
        ),
});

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

/**
 * A push service can refuse a new address for a few seconds, so one turned on
 * this recently isn't dropped, and what it refused is tried again at these
 * ages.
 */
const newFor = Duration.toMillis(Duration.minutes(1));

const retryAt = [5, 15, 30, 60].map((seconds) =>
  Duration.toMillis(Duration.seconds(seconds)),
);

/** How long ago an address was last turned on, in milliseconds. */
const ageOf = (row: SubscriptionRow, now: DateTime.Utc) =>
  DateTime.toEpochMillis(now) - Date.parse(row.renewed_at ?? row.at);

const slotOf = (id: string, key: string) => `${id} ${key}`;

const showDelivery = (
  notification: Notification,
  now: DateTime.Utc,
): Delivery => ({
  ttlSeconds: ttlSeconds(notification, now),
  urgent: notification.urgent,
});

const closeDelivery = {
  ttlSeconds: Duration.toSeconds(Duration.days(1)),
  urgent: true,
} satisfies Delivery;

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
        item.kind === "permission" &&
        item.permission?.pull !== true &&
        answerChoices.includes(choice.id),
    )
    .map((choice) => ({ id: choice.id, label: choice.label }));

  const words =
    item.kind === "permission"
      ? permissionWords(item)
      : { title: item.title, body: item.summary };

  return {
    ...words,
    ...(item.passedOn !== undefined && {
      body: `${item.passedOn.reason}\n${words.body}`,
    }),
    coordinator: item.coordinator,
    held: item.id,
    key: `held:${item.id}`,
    // A pull request is only answered on its card
    url:
      item.permission?.pull === true ||
      (item.kind === "review" &&
        item.about.subject?.startsWith("pull:") === true)
        ? `./?sheet=review&held=${item.id}`
        : "./?sheet=decisions",
    urgent: true,
    active: false,
    category,
    expires: DateTime.addDuration(now, worthShowingFor(category)),
    ...(actions.length > 0 && { actions }),
    // The server takes an answer to the user's list only from their own sign-in
    ...(item.permission?.required === true && { signedInOnly: true }),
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

    const computerRows = sql<ComputerRow>`SELECT * FROM notify_computers`.pipe(
      Effect.orDie,
      Effect.map((rows) => new Map(rows.map((row) => [row.machine, row]))),
    );

    /** The connected computers to show a notification in this group on. */
    const desktopsFor = Effect.fnUntraced(function* (
      category: Category | undefined,
    ) {
      const chosen = yield* computerRows;

      return (yield* desktopsWith("notify-send")).filter((machine) => {
        const row = chosen.get(machine);

        // A computer nobody chose for gets everything
        if (row === undefined) return true;

        const computer = toComputer(machine, row);

        return computer.on && wants(computer.categories, category);
      });
    });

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

    const rowById = (id: string) =>
      sql<SubscriptionRow>`SELECT * FROM push_subscriptions WHERE id = ${id}`.pipe(
        Effect.orDie,
        Effect.map((rows) => rows[0]),
      );

    const logWarning = (text: string) =>
      log
        .append({ kind: "system", text, notable: false, level: "warn" })
        .pipe(Effect.ignore);

    /** New addresses refused and not yet taken, so dropping one is logged. */
    const refusedNew = new Set<string>();

    /** A 404 or 410: the subscription is dead and deleted, unless it was only just turned on. */
    const gone = Effect.fnUntraced(function* (row: SubscriptionRow) {
      const cutoff = DateTime.formatIso(
        DateTime.subtractDuration(yield* DateTime.now, newFor),
      );

      const removed = yield* sql`DELETE FROM push_subscriptions
        WHERE id = ${row.id} AND COALESCE(renewed_at, at) <= ${cutoff}
        RETURNING id`.pipe(Effect.orDie);

      if (removed.length === 0 && (yield* rowById(row.id)) !== undefined) {
        refusedNew.add(row.id);

        return "refused";
      }

      if (removed.length > 0 && refusedNew.delete(row.id))
        yield* logWarning(
          `${row.label} was dropped: the push service still refused its new address a minute after notifications were turned on`,
        );

      return "dropped";
    });

    /** One push to one device: any refusal but a 404 or 410 is logged with what the service said. */
    const push = (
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
          Effect.map((): Pushed => {
            refusedNew.delete(row.id);

            return "sent";
          }),
          Effect.catchTag("PushGone", () => gone(row)),
          Effect.catchTag("PushFailed", (error) =>
            logWarning(refusalText(row.label, error)).pipe(
              Effect.as<Pushed>("failed"),
            ),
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
            push(row, payload, delivery, keys).pipe(
              Effect.map((pushed) =>
                pushed === "sent" || pushed === "dropped" ? [] : [row],
              ),
            ),
          { concurrency: 4 },
        );

        return missed.flat();
      });

    /** The subscription ids a send recorded in its `notify_keys` row. */
    const recipientsOf = (stored: string | null | undefined) =>
      Option.getOrElse(decodePhones(stored), (): ReadonlyArray<string> => []);

    /** Records that a device was shown the notification with this key. */
    const record = (key: string, id: string) =>
      sql`UPDATE notify_keys
        SET phones = json_insert(COALESCE(phones, '[]'), '$[#]', ${id})
        WHERE key = ${key} AND NOT EXISTS (
          SELECT 1 FROM json_each(COALESCE(notify_keys.phones, '[]')) WHERE value = ${id}
        )`.pipe(Effect.orDie);

    /** Records that a device has nothing to close under this key. */
    const unrecord = (key: string, id: string) =>
      sql`UPDATE notify_keys SET phones = (
          SELECT json_group_array(value)
          FROM json_each(COALESCE(notify_keys.phones, '[]')) WHERE value <> ${id}
        ) WHERE key = ${key}`.pipe(Effect.orDie);

    /** Forgets a taken-back key once no device is left to tell. */
    const forgetTold = (key: string) =>
      sql`DELETE FROM notify_keys
        WHERE key = ${key} AND COALESCE(phones, '[]') = '[]'`.pipe(
        Effect.orDie,
      );

    /** What devices are still owed, by device and key; a restart loses it. */
    const owed = new Map<string, Owed>();

    /**
     * Marks each device as owed the notification, or its take-back, before any
     * try starts, so a take-back knows of those still queued behind others.
     */
    const owing = (
      rows: ReadonlyArray<SubscriptionRow>,
      key: string,
      show: Notification | undefined,
      shownBefore: ReadonlyArray<string> = [],
    ) =>
      rows.map((row) => {
        const entry: Owed = {
          key,
          show,
          shownBefore: shownBefore.includes(row.id),
          takenBack: show === undefined,
        };

        owed.set(slotOf(row.id, key), entry);

        return [row, entry] as const;
      });

    /** A request on the user's list has buttons only where the sign-in can answer it; elsewhere a tap opens the card, which says why. */
    const shownTo = Effect.fnUntraced(function* (
      row: SubscriptionRow,
      show: Notification,
    ) {
      if (show.signedInOnly !== true) return show;

      const token = (yield* infra.tokens()).find(
        (each) => each.id === row.token,
      );

      if (token?.approves === true) return show;

      const { actions: _actions, ...plain } = show;

      return plain;
    });

    /** Keeps a take-back from landing between a try's answer and what it records. */
    const ledger = yield* Semaphore.make(1);

    /** One try at what a device is owed: `now` when a take-back overtook the notification, `later` when refused. */
    const attempt = Effect.fnUntraced(function* (
      row: SubscriptionRow,
      entry: Owed,
    ) {
      const { key } = entry;
      const slot = slotOf(row.id, key);
      const keys = yield* vapid();
      const now = yield* DateTime.now;
      const { show } = entry;

      const instead = yield* ledger.withPermits(1)(
        Effect.gen(function* () {
          // A later push under the same key took its place
          if (owed.get(slot) !== entry) return "done";

          if (show === undefined) return undefined;

          if (!entry.takenBack) {
            // Listed while it's on its way, so a take-back meanwhile leaves this device to the try
            yield* record(key, row.id);

            return undefined;
          }

          if (entry.shownBefore) {
            entry.show = undefined;

            return "now";
          }

          // Taken back before it left: never shown, so nothing to send or close
          yield* unrecord(key, row.id);
          yield* forgetTold(key);
          owed.delete(slot);

          return "done";
        }),
      );

      if (instead !== undefined) return instead;

      const pushed = yield* show === undefined
        ? push(row, closePayload(key), closeDelivery, keys)
        : push(
            row,
            payloadOf(yield* shownTo(row, show)),
            showDelivery(show, now),
            keys,
          );

      return yield* ledger.withPermits(1)(
        Effect.gen(function* () {
          // A later push under the same key took its place
          if (owed.get(slot) !== entry) return "done";

          if (show !== undefined && entry.takenBack && pushed === "sent") {
            entry.show = undefined;

            return "now";
          }

          if (show === undefined) {
            if (pushed === "refused") return "later";

            // One that failed otherwise is kept for the next start to take back
            if (pushed !== "failed") yield* unrecord(key, row.id);
          } else if (
            pushed !== "sent" &&
            (pushed !== "failed" || entry.takenBack)
          ) {
            yield* unrecord(key, row.id);

            if (pushed === "refused" && !entry.takenBack) return "later";
          }

          if (entry.takenBack) yield* forgetTold(key);

          owed.delete(slot);

          return "done";
        }),
      );
    });

    /** Whether a notification is no longer worth showing this device: taken back, its token revoked, expired, or about an item that's settled. */
    const isStale = Effect.fnUntraced(function* (
      row: SubscriptionRow,
      entry: Owed,
    ) {
      const { show } = entry;

      // A take-back is owed until it lands
      if (show === undefined) return false;

      if (entry.takenBack) return true;

      if (Predicate.isTagged((yield* deviceKinds)(row), "Revoked")) return true;

      if (
        show.expires !== undefined &&
        DateTime.isLessThanOrEqualTo(show.expires, yield* DateTime.now)
      )
        return true;

      if (show.held === undefined) return false;

      return yield* held.get({ held: show.held }).pipe(
        Effect.map((item) => item.state !== "open"),
        Effect.catchTag("HeldNotFound", () => Effect.succeed(true)),
      );
    });

    /** Tries again at each of the address's retry ages, until it's taken, dropped or stale. */
    const keepTrying = Effect.fnUntraced(function* (
      first: SubscriptionRow,
      entry: Owed,
    ) {
      const slot = slotOf(first.id, entry.key);
      let row = first;

      while (true) {
        const age = ageOf(row, yield* DateTime.now);
        const next = retryAt.find((at) => at > age) ?? newFor;

        yield* Effect.sleep(Duration.millis(Math.max(0, next - age)));

        if (owed.get(slot) !== entry) return;

        const current = yield* rowById(row.id);

        if (current === undefined) {
          yield* unrecord(entry.key, row.id);

          if (entry.takenBack) yield* forgetTold(entry.key);
          owed.delete(slot);

          return;
        }

        if (yield* isStale(current, entry)) {
          owed.delete(slot);

          return;
        }

        row = current;

        let tried = yield* attempt(row, entry);

        if (tried === "now") tried = yield* attempt(row, entry);

        if (tried === "done") return;
      }
    });

    /** Makes the first try at once; the rest wait in the background, so nothing waits for them. */
    const owe = Effect.fnUntraced(function* (
      row: SubscriptionRow,
      entry: Owed,
    ) {
      let tried = yield* attempt(row, entry);

      if (tried === "now") tried = yield* attempt(row, entry);

      if (tried === "later")
        yield* keepTrying(row, entry).pipe(
          Effect.catchCause((cause) =>
            Effect.logError("Trying a push again failed", cause),
          ),
          Effect.forkIn(scope),
        );
    });

    /** Sends each device what it's owed, four at a time. */
    const oweAll = (sends: ReturnType<typeof owing>) =>
      Effect.forEach(sends, ([row, entry]) => owe(row, entry), {
        concurrency: 4,
        discard: true,
      });

    /**
     * Tells the devices that were sent the notification with this key to close
     * it, and no others: a device that showed nothing has nothing to close, and
     * a push that shows nothing costs the site its push in some browsers. The
     * key is kept, with the phones still to tell, until every one is told.
     */
    const takeBack = Effect.fn("Notifier.takeBack")(
      function* (notification: Notification) {
        const { key } = notification;

        const found = yield* ledger.withPermits(1)(
          Effect.gen(function* () {
            // What a device is still owed isn't shown now, and a try on its way closes it once it lands
            for (const entry of owed.values())
              if (entry.key === key) entry.takenBack = true;

            const kept = yield* sql<{
              readonly phones: string | null;
            }>`SELECT phones FROM notify_keys WHERE key = ${key}`.pipe(
              Effect.orDie,
            );

            if (kept[0] === undefined) return undefined;

            const sentTo = recipientsOf(kept[0].phones);

            const phones = (yield* subscriptionRows).filter((row) =>
              sentTo.includes(row.id),
            );

            // Those with a try still owed are told by it
            const telling = phones.filter(
              (row) => !owed.has(slotOf(row.id, key)),
            );

            const now = yield* DateTime.now;
            const old = telling.filter((row) => ageOf(row, now) >= newFor);

            // Owed under this permit, so a later send under the key takes the close's place
            const fresh = owing(
              telling.filter((row) => ageOf(row, now) < newFor),
              key,
              undefined,
            );

            return { sentTo, phones, old, fresh };
          }),
        );

        if (found === undefined)
          return Decision.cases.Quiet.make({ reason: "muted" });

        const { sentTo, phones, old, fresh } = found;

        // A worker that doesn't offer `gdbus` would show a take-back as a new pop-up
        const machineIds = yield* desktopsWith("notify-send", "gdbus");

        yield* popUp(machineIds, notification);

        yield* oweAll(fresh);

        const missed =
          old.length === 0
            ? []
            : yield* deliverAll(old, closePayload(key), closeDelivery);

        const left = new Set(
          [...phones.filter((row) => !old.includes(row)), ...missed].map(
            (row) => row.id,
          ),
        );

        yield* ledger.withPermits(1)(
          Effect.forEach(
            sentTo.filter((id) => !left.has(id)),
            (id) => unrecord(key, id),
            { discard: true },
          ).pipe(Effect.andThen(forgetTold(key))),
        );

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

      const machineIds = yield* desktopsFor(notification.category);

      const targets: ReadonlyArray<Target> = [
        ...phones.map((row) =>
          Target.cases.Phone.make({ subscription: row.id }),
        ),
        ...machineIds.map((machine) => Target.cases.Desktop.make({ machine })),
      ];

      const { decision, sends } = yield* gate.withPermits(1)(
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

          if (!Predicate.isTagged(decision, "Sent"))
            return { decision, sends: [] };

          // One step to a take-back: it finds every device both listed and owed
          const sends = yield* ledger.withPermits(1)(
            Effect.gen(function* () {
              const earlier = yield* sql<{
                readonly phones: string | null;
              }>`SELECT phones FROM notify_keys WHERE key = ${notification.key}`.pipe(
                Effect.orDie,
              );

              const before = recipientsOf(earlier[0]?.phones);

              const sentTo = JSON.stringify([
                ...new Set([...before, ...phones.map((row) => row.id)]),
              ]);

              yield* sql`INSERT INTO notify_keys (key, at, phones)
                VALUES (${notification.key}, ${DateTime.formatIso(now)}, ${sentTo})
                ON CONFLICT (key) DO UPDATE SET at = excluded.at, phones = excluded.phones`.pipe(
                Effect.orDie,
              );

              return owing(phones, notification.key, notification, before);
            }),
          );

          return { decision, sends };
        }),
      );

      if (Predicate.isTagged(decision, "Quiet")) return decision;

      yield* oweAll(sends);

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

      yield* sql`INSERT INTO push_subscriptions (id, endpoint, p256dh, auth, label, at, categories, token, renewed_at)
        VALUES (${id}, ${input.endpoint}, ${input.keys.p256dh}, ${input.keys.auth}, ${input.label}, ${at}, ${categories}, ${token}, ${at})
        ON CONFLICT (endpoint) DO UPDATE SET
          p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label,
          categories = COALESCE(excluded.categories, push_subscriptions.categories),
          token = excluded.token, renewed_at = excluded.renewed_at`.pipe(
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

    const computers = Effect.fn("Notifier.computers")(function* () {
      const chosen = yield* computerRows;

      return (yield* machines.list())
        .filter((machine) => machine.capabilities.tools.includes("notify-send"))
        .map((machine) => toComputer(machine.id, chosen.get(machine.id)));
    });

    const setComputer = Effect.fn("Notifier.setComputer")(function* (
      input: Computer,
    ) {
      const { machine } = input;

      if (!(yield* machines.list()).some((each) => each.id === machine))
        return yield* new MachineNotFound({ machine });

      const categories = JSON.stringify([...new Set(input.categories)]);

      yield* sql`INSERT INTO notify_computers (machine, enabled, categories)
        VALUES (${machine}, ${input.on ? 1 : 0}, ${categories})
        ON CONFLICT (machine) DO UPDATE SET enabled = excluded.enabled, categories = excluded.categories`.pipe(
        Effect.orDie,
      );

      return toComputer(machine, (yield* computerRows).get(machine));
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
        // A permission a coordinator has isn't the user's yet
        if (
          !item.urgent ||
          item.withCoordinator !== undefined ||
          notified.has(item.id)
        )
          return;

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
      yield* oweAll(owing(phones, notification.key, notification));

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
        computers,
        setComputer,
        publicKey,
      }),
    ).pipe(Context.add(TokenPush, tokenPush));
  }),
);
