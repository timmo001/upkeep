/**
 * The desktop notifications `worker.notify` shows and takes back. What takes
 * each one shown back is kept in the worker's state folder, so a restarted
 * worker can still do it.
 */
import type { Notification } from "@upkeep/api/notifier/Schema";
import {
  Config,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Random,
  Ref,
  Schema,
  Semaphore,
  Stream,
  Types,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { folder } from "../cutoff/Guard.ts";

/** The text inside an AppleScript string literal. */
export const appleScriptEscape = (text: string) =>
  text.replaceAll("\\", "\\\\").replaceAll('"', String.raw`\"`);

/** How long a notification command may take before it's given up on. */
const notifyTimeout = Duration.seconds(5);

/** The server only takes a notification back within a day of sending it. */
const keptFor = Duration.days(1);

/**
 * The command that shows a notification on this platform, or takes back the
 * one showing as `shown`; none where there's nothing to run. On Linux the one
 * that shows prints the id the other closes it by.
 */
export const notifyCommand = (
  platform: string,
  notification: Pick<Notification, "title" | "body" | "urgent" | "close">,
  shown: Option.Option<string>,
) => {
  if (platform === "linux") {
    if (notification.close === true)
      return Option.map(shown, (id) =>
        ChildProcess.make("gdbus", [
          "call",
          "--session",
          "--dest=org.freedesktop.Notifications",
          "--object-path=/org/freedesktop/Notifications",
          "--method=org.freedesktop.Notifications.CloseNotification",
          id,
        ]),
      );

    return Option.some(
      ChildProcess.make("notify-send", [
        "--app-name=Upkeep",
        "--print-id",
        ...Option.match(shown, {
          onNone: () => [],
          onSome: (id) => [`--replace-id=${id}`],
        }),
        ...(notification.urgent ? ["--urgency=critical"] : []),
        notification.title,
        notification.body,
      ]),
    );
  }

  if (platform === "darwin" && notification.close !== true)
    return Option.some(
      ChildProcess.make("osascript", [
        "-e",
        `display notification "${appleScriptEscape(notification.body)}" with title "${appleScriptEscape(notification.title)}"`,
      ]),
    );

  return Option.none();
};

/** Asks the session bus about who is on it. */
const busCommand = (method: string, name: string) =>
  ChildProcess.make("gdbus", [
    "call",
    "--session",
    "--dest=org.freedesktop.DBus",
    "--object-path=/org/freedesktop/DBus",
    `--method=org.freedesktop.DBus.${method}`,
    name,
  ]);

/** Where Omarchy is installed; its commands need to be told. */
const omarchyHome = "/usr/share/omarchy";

/**
 * Omarchy's shell keeps a card on screen after its sender closes it, so its
 * own command takes it off. That takes off every card, of any app, whose title
 * holds the text, so it's only ever given a card's unseen tail.
 */
const dismissCommand = (tail: string, home: Option.Option<string>) =>
  ChildProcess.make(
    "omarchy-shell",
    ["notifications", "dismiss", tail],
    Option.match(home, {
      onNone: () => ({}),
      onSome: (path) => ({ env: { OMARCHY_PATH: path }, extendEnv: true }),
    }),
  );

/** Characters that take no room, so a tail made of them doesn't show. */
const unseen = ["\u200B", "\u200C", "\u200D", "\u2060"];

/** A tail for a card's title, telling it from every other card. */
const newTail = Effect.replicateEffect(
  Random.nextIntBetween(0, unseen.length - 1),
  24,
).pipe(Effect.map((picks) => picks.map((pick) => unseen[pick]).join("")));

/**
 * A notification shown here: what its title ends in, on Omarchy, and its id
 * with the notification service that gave it. Another service, or another
 * boot, gives the same id to another app's notification.
 */
const Popup = Schema.Struct({
  at: Schema.Int,
  tail: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
  owner: Schema.optionalKey(Schema.String),
});

type Popup = typeof Popup.Type;

const Kept = Schema.fromJsonString(
  Schema.Struct({
    boot: Schema.String,
    shown: Schema.Record(Schema.String, Popup),
  }),
);

const decodeKept = Schema.decodeUnknownOption(Kept);

const encodeKept = Schema.encodeSync(Kept);

/** The popup, when anything is left to take it back by. */
const takeable = (popup: Popup) =>
  popup.id === undefined && popup.tail === undefined
    ? Option.none<Popup>()
    : Option.some(popup);

const withoutId = ({ id: _id, owner: _owner, ...rest }: Popup) =>
  takeable(rest);

/** Shows a notification, or takes back the one with its key. */
export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* folder.pipe(Effect.orDie);
  const file = path.join(root, "popups.json");
  const linux = process.platform === "linux";

  const env = (name: string) =>
    Config.String(name).pipe(Config.withDefault(""), Effect.orDie);

  const exists = (at: string) =>
    fs.exists(at).pipe(Effect.orElseSucceed(() => false));

  const omarchy =
    linux &&
    (yield* Effect.forEach(
      (yield* env("PATH")).split(":").filter((dir) => dir !== ""),
      (dir) => exists(path.join(dir, "omarchy-shell")),
    )).includes(true);

  // A worker started before login may not have been told where Omarchy is
  const home =
    (yield* env("OMARCHY_PATH")) === "" && (yield* exists(omarchyHome))
      ? Option.some(omarchyHome)
      : Option.none<string>();

  const boot = yield* fs.readFileString("/proc/sys/kernel/random/boot_id").pipe(
    Effect.map((text) => text.trim()),
    Effect.orElseSucceed(() => ""),
  );

  const found = yield* fs.readFileString(file).pipe(
    Effect.map((text) => decodeKept(text)),
    Effect.orElseSucceed(() => Option.none()),
  );

  const popups = yield* Ref.make(
    new Map<string, Popup>(
      Option.match(found, {
        onNone: () => [],
        onSome: (kept) =>
          Object.entries(kept.shown).flatMap(([key, popup]) =>
            kept.boot === boot && boot !== ""
              ? [[key, popup] as const]
              : Option.toArray(withoutId(popup)).map(
                  (left) => [key, left] as const,
                ),
          ),
      }),
    ),
  );

  // One at a time, so a take-back right behind its push finds the id
  const turn = yield* Semaphore.make(1);

  const warned = yield* Ref.make(false);

  /** What a command printed, when it exited 0. */
  const output = (command: ChildProcess.Command) =>
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(command);

      const [out, code] = yield* Effect.all(
        [
          Stream.mkString(
            Stream.decodeText(Stream.drainFork(handle.stdout, handle.stderr)),
          ),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );

      return code === 0 ? Option.some(out.trim()) : Option.none<string>();
    }).pipe(Effect.scoped, Effect.timeout(notifyTimeout));

  /** The same, where a command that can't run is no worse than one that fails. */
  const answer = (command: ChildProcess.Command) =>
    output(command).pipe(Effect.orElseSucceed(() => Option.none<string>()));

  /** The notification service now: its name on the bus and its process. */
  const service = Effect.gen(function* () {
    const name = Option.getOrUndefined(
      yield* answer(
        busCommand("GetNameOwner", "org.freedesktop.Notifications"),
      ),
    )?.match(/'([^']+)'/)?.[1];

    if (name === undefined) return Option.none<string>();

    const pid = Option.getOrUndefined(
      yield* answer(busCommand("GetConnectionUnixProcessID", name)),
    )?.match(/uint32 (\d+)/)?.[1];

    return pid === undefined
      ? Option.none<string>()
      : Option.some(`${name} ${pid}`);
  });

  /** Takes it off the screen, and answers what is still to take back. */
  const takeBack = Effect.fnUntraced(function* (
    notification: Notification,
    popup: Popup,
  ) {
    if (omarchy && popup.tail !== undefined) {
      const said = yield* answer(dismissCommand(popup.tail, home));

      if (Option.exists(said, (word) => word === "ok" || word === "none"))
        return Option.none<Popup>();

      if (!(yield* Ref.getAndSet(warned, true)))
        yield* Effect.logWarning(
          "Omarchy's shell couldn't dismiss a notification",
        );
    }

    if (popup.id === undefined) return Option.some(popup);

    const owner = yield* service;

    // With no saying whose the id is now, it's left alone for another try
    if (Option.isNone(owner)) return Option.some(popup);

    if (owner.value !== popup.owner) return withoutId(popup);

    const command = notifyCommand(
      process.platform,
      notification,
      Option.some(popup.id),
    );

    const closed = Option.isSome(command)
      ? yield* answer(command.value)
      : Option.none();

    return Option.isSome(closed) ? Option.none<Popup>() : Option.some(popup);
  });

  /** Shows it, over the one before, and answers what takes it back. */
  const show = Effect.fnUntraced(function* (
    notification: Notification,
    before: Popup | undefined,
  ) {
    let replaces = Option.none<string>();

    if (before?.id !== undefined) {
      const owner = yield* service;

      if (Option.exists(owner, (now) => now === before.owner))
        replaces = Option.some(before.id);
    }

    const tail = omarchy ? (before?.tail ?? (yield* newTail)) : undefined;

    const command = notifyCommand(
      process.platform,
      {
        title: `${notification.title}${tail ?? ""}`,
        body: notification.body,
        urgent: notification.urgent,
      },
      replaces,
    );

    if (Option.isNone(command)) return Option.none<Popup>();

    const printed = yield* output(command.value);

    if (Option.isNone(printed))
      yield* Effect.logWarning("Couldn't show a notification: it failed");

    const id = Option.getOrElse(printed, () => "");

    // With nothing to show it on, notify-send prints 0, no id at all
    if (!linux || id === "" || id === "0") return Option.fromNullishOr(before);

    const owner = yield* service;

    const popup: Types.Mutable<Popup> = {
      at: DateTime.toEpochMillis(yield* DateTime.now),
    };

    if (tail !== undefined) popup.tail = tail;

    if (Option.isSome(owner)) {
      popup.id = id;
      popup.owner = owner.value;
    }

    return takeable(popup);
  });

  const write = Effect.gen(function* () {
    const next = `${file}.new`;
    const shown = Object.fromEntries(yield* Ref.get(popups));

    yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
    yield* fs.writeFileString(next, encodeKept({ boot, shown }), {
      mode: 0o600,
    });
    yield* fs.rename(next, file);
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning(`Couldn't write ${file}: ${error.message}`),
    ),
  );

  return Effect.fnUntraced(
    function* (notification: Notification) {
      const { key } = notification;
      const before = (yield* Ref.get(popups)).get(key);

      let left: Option.Option<Popup>;

      if (notification.close !== true) left = yield* show(notification, before);
      else if (before !== undefined)
        left = yield* takeBack(notification, before);
      else return;

      const now = DateTime.toEpochMillis(yield* DateTime.now);

      yield* Ref.update(popups, (all) => {
        const next = new Map(all);

        if (Option.isSome(left)) next.set(key, left.value);
        else next.delete(key);

        return new Map(
          [...next].filter(
            ([, popup]) => now - popup.at < Duration.toMillis(keptFor),
          ),
        );
      });

      yield* write;
    },
    Effect.catch((error) =>
      Effect.logWarning(`Couldn't show a notification: ${error.message}`),
    ),
    (effect) => turn.withPermit(effect),
  );
});
