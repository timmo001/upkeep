/**
 * The desktop notifications `worker.notify` shows and takes back. The id of
 * each one shown is kept in the worker's state folder, so a restarted worker
 * can still take it back.
 */
import type { Notification } from "@upkeep/api/notifier/Schema";
import {
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Ref,
  Schema,
  Semaphore,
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

/**
 * Omarchy's shell keeps a card on screen after its sender closes it, so its
 * own command takes it off. It only finds a card its sender hasn't closed, so
 * it runs before `CloseNotification`. Other desktops don't have it.
 */
const dismissCommand = (id: string) =>
  ChildProcess.make("omarchy-shell", ["-q", "notifications", "dismissId", id]);

/** Ids start again with each boot, so ones from another are another app's. */
const Kept = Schema.fromJsonString(
  Schema.Struct({
    boot: Schema.String,
    shown: Schema.Record(
      Schema.String,
      Schema.Struct({ id: Schema.String, at: Schema.Int }),
    ),
  }),
);

const decodeKept = Schema.decodeUnknownOption(Kept);

const encodeKept = Schema.encodeSync(Kept);

/** Shows a notification, or takes back the one with its key. */
export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* folder.pipe(Effect.orDie);
  const file = path.join(root, "popups.json");

  const boot = yield* fs.readFileString("/proc/sys/kernel/random/boot_id").pipe(
    Effect.map((text) => text.trim()),
    Effect.orElseSucceed(() => ""),
  );

  const found = yield* fs.readFileString(file).pipe(
    Effect.map((text) => decodeKept(text)),
    Effect.orElseSucceed(() => Option.none()),
  );

  const popups = yield* Ref.make(
    new Map(
      Option.match(found, {
        onNone: () => [],
        onSome: (kept) =>
          kept.boot === boot ? Object.entries(kept.shown) : [],
      }),
    ),
  );

  // One at a time, so a take-back right behind its push finds the id
  const turn = yield* Semaphore.make(1);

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

      const shown = Option.fromNullishOr((yield* Ref.get(popups)).get(key)?.id);

      const command = notifyCommand(process.platform, notification, shown);

      if (Option.isNone(command)) return;

      if (notification.close === true && Option.isSome(shown))
        yield* spawner
          .string(dismissCommand(shown.value))
          .pipe(Effect.timeout(notifyTimeout), Effect.ignore);

      const id = (yield* spawner
        .string(command.value)
        .pipe(Effect.timeout(notifyTimeout))).trim();

      const now = DateTime.toEpochMillis(yield* DateTime.now);

      yield* Ref.update(popups, (all) => {
        const next = new Map(
          [...all].filter(
            ([, popup]) => now - popup.at < Duration.toMillis(keptFor),
          ),
        );

        // With nothing to show it on, notify-send prints 0, no id at all
        if (notification.close === true) next.delete(key);
        else if (id !== "" && id !== "0") next.set(key, { id, at: now });

        return next;
      });

      yield* write;
    },
    Effect.catch((error) =>
      Effect.logWarning(`Couldn't show a notification: ${error.message}`),
    ),
    (effect) => turn.withPermit(effect),
  );
});
