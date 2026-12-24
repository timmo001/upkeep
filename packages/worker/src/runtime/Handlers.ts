/**
 * The `WorkerRpcs` handlers: what the server asks of this machine over the
 * channel. Runs and the log are the runtime's own; sessions go to the
 * runner port and the Inbox to the door port; a notification goes to the
 * desktop; a repository scan reads git on the machine's checkouts; a
 * self-update runs the configured command, then drains, and so
 * does a SIGHUP.
 */
import { type InboxSent, UpdateFailed, WorkerRpcs } from "@upkeep/api/channel";
import { protocol } from "@upkeep/api/protocol";
import type { Stopping } from "@upkeep/api/machines/Schema";
import type { Notification } from "@upkeep/api/notifier/Schema";
import {
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Queue,
  Ref,
  Semaphore,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { WorkerConfig } from "./Config.ts";
import { Executor, handBackWithin } from "./Executor.ts";
import { Hello, Identity } from "./Hello.ts";
import { installed } from "./Installed.ts";
import { Lanes } from "./Lanes.ts";
import { Door, SessionMover, SessionRunner } from "./Ports.ts";
import { RunLog } from "./RunLog.ts";
import * as Scan from "./Scan.ts";
import { stopping } from "./Stopping.ts";
import { Cutoff } from "../cutoff/Cutoff.ts";
import { type StopReason, Worker } from "./Worker.ts";

/** The most `worker.inboxSend` keys remembered. */
export const sentKeys = 1_000;

/**
 * A worker that's draining to restart lets the runs not in an agent step
 * finish for this long, then hands them back too: an agent run is handed back
 * at once, since its session carries on without the worker.
 */
export const drainFor = Duration.minutes(2);

/** The text inside an AppleScript string literal. */
export const appleScriptEscape = (text: string) =>
  text.replaceAll("\\", "\\\\").replaceAll('"', String.raw`\"`);

/** How long a notification command may take before it's given up on. */
const notifyTimeout = Duration.seconds(5);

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

const lastLine = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .at(-1);

export const layer = WorkerRpcs.toLayer(
  Effect.gen(function* () {
    const { machine, version } = yield* Identity;
    const executor = yield* Executor;
    const lanes = yield* Lanes;
    const hello = yield* Hello;
    const cutoff = yield* Cutoff;
    const log = yield* RunLog;
    const runner = yield* SessionRunner;
    const door = yield* Door;
    const mover = yield* SessionMover;
    const config = yield* WorkerConfig;
    const worker = yield* Worker;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const files = yield* FileSystem.FileSystem;
    const scan = yield* Scan.make;
    const scope = yield* Effect.scope;
    const sent = yield* Ref.make<ReadonlyMap<string, InboxSent>>(new Map());
    const draining = yield* Ref.make(false);
    const escalated = yield* Deferred.make<void>();

    /** Tells the server the worker is stopping: onto what version it restarts when the installed binary says, and why when `why` can tell. */
    const tell = (
      why: Effect.Effect<
        Stopping | undefined,
        never,
        FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
      >,
    ) =>
      Effect.all(
        [
          // Its own limit, so a slow one leaves time for the reason to go out
          installed.pipe(
            Effect.timeoutOption("1 second"),
            Effect.map(Option.flatten),
          ),
          why,
        ],
        { concurrency: "unbounded" },
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, files),
        Effect.flatMap(([version, reason]) =>
          cutoff.goingDown(reason, (said) =>
            hello.restarting(Option.getOrUndefined(version), said),
          ),
        ),
        Effect.timeoutOption("3 seconds"),
        Effect.ignore,
      );

    // A drain is a restart
    const announce = tell(Effect.undefined);

    // A SIGTERM is whatever systemd says it is, a restart when it can't tell
    const announceStop = tell(stopping);

    const describe = Effect.gen(function* () {
      return {
        machine,
        version,
        protocol,
        freeLanes: yield* lanes.freeLanes,
        runs: yield* executor.running,
        sessions: yield* runner.sessions(),
      };
    });

    /** The id of each notification shown here, by its key, so it can be taken back. */
    const popups = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

    // One at a time, so a take-back right behind its push finds the id
    const popupTurn = yield* Semaphore.make(1);

    const notify = Effect.fnUntraced(
      function* (notification: Notification) {
        const { key } = notification;
        const shown = Option.fromNullishOr((yield* Ref.get(popups)).get(key));
        const command = notifyCommand(process.platform, notification, shown);

        if (Option.isNone(command)) return;

        const id = (yield* spawner
          .string(command.value)
          .pipe(Effect.timeout(notifyTimeout))).trim();

        yield* Ref.update(popups, (all) => {
          const next = new Map(all);

          // With nothing to show it on, notify-send prints 0, no id at all
          if (notification.close === true) next.delete(key);
          else if (id !== "" && id !== "0") next.set(key, id);

          return next;
        });
      },
      Effect.catch((error) =>
        Effect.logWarning(`Couldn't show a notification: ${error.message}`),
      ),
      (effect) => popupTurn.withPermit(effect),
    );

    const inboxSend = Effect.fnUntraced(function* (
      input: Parameters<Door["Service"]["send"]>[0],
    ) {
      const earlier = (yield* Ref.get(sent)).get(input.key);

      if (earlier !== undefined) return earlier;

      const result = yield* door.send(input);

      yield* Ref.update(sent, (all) => {
        const next = new Map(all).set(input.key, result);

        for (const key of next.keys()) {
          if (next.size <= sentKeys) break;

          next.delete(key);
        }

        return next;
      });

      return result;
    });

    const drain = (reason: StopReason) =>
      Effect.gen(function* () {
        yield* executor.beginDrain;
        yield* executor.handBack("agents");
        const announced = yield* Effect.forkIn(announce, scope);

        // The runs left finish, up to the cap, or until another SIGHUP says
        // to restart now; a claim in flight is waited for too
        yield* Effect.all(
          [lanes.drain.pipe(Effect.timeoutOption("1 minute")), executor.idle],
          { concurrency: 2, discard: true },
        ).pipe(
          Effect.timeoutOption(drainFor),
          Effect.raceFirst(Deferred.await(escalated)),
        );

        yield* executor.handBack("all");
        yield* executor.idle.pipe(Effect.timeoutOption(handBackWithin));

        // A drain with nothing in hand is over in a moment: the server
        // still hears the restart before the link goes
        yield* Fiber.join(announced);
        yield* worker.stop(reason);
      });

    const begin = (reason: StopReason) =>
      Ref.getAndSet(draining, true).pipe(
        Effect.flatMap((already) => (already ? Effect.void : drain(reason))),
      );

    // A worker told to stop (SIGTERM, a service stop or restart, a shutdown)
    // tells the server the same way a drain does, while its link is still up,
    // unless a drain already has
    yield* Effect.addFinalizer(() =>
      Ref.getAndSet(draining, true).pipe(
        Effect.flatMap((already) => (already ? Effect.void : announceStop)),
      ),
    );

    // The first SIGHUP drains and each later one cuts the wait short, so a
    // restart never waits behind anything: the worker comes back on whatever
    // is installed by then
    yield* Effect.gen(function* () {
      yield* Queue.take(worker.hangups);
      yield* Effect.logInfo(
        "Asked to drain: handing back the runs in an agent step and finishing the rest for up to 2 minutes, then restarting",
      );
      yield* Effect.forkIn(begin("hangup"), scope);

      while (true) {
        yield* Queue.take(worker.hangups);
        yield* Effect.logInfo(
          "Asked to drain again: handing back every run and restarting now",
        );
        yield* Deferred.succeed(escalated, undefined);
        yield* Effect.forkIn(announce, scope);
      }
    }).pipe(Effect.forkIn(scope));

    const update = Effect.fnUntraced(function* (newVersion: string) {
      const command = config.selfUpdate;

      if (Option.isNone(command))
        return yield* new UpdateFailed({
          message: "No self-update command is set on this worker",
        });

      const [program, ...args] = command.value.map((part) =>
        part.replaceAll("{version}", newVersion),
      );

      if (program === undefined)
        return yield* new UpdateFailed({
          message: "The self-update command is empty",
        });

      const [code, stderr] = yield* Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(ChildProcess.make(program, args));

          return yield* Effect.all(
            [
              handle.exitCode,
              Stream.mkString(Stream.decodeText(handle.stderr)),
              Stream.runDrain(handle.stdout),
            ],
            { concurrency: 3 },
          );
        }),
      ).pipe(
        Effect.mapError(
          (error) => new UpdateFailed({ message: error.message }),
        ),
      );

      if (code !== 0)
        return yield* new UpdateFailed({
          message: lastLine(stderr) ?? `The update exited with code ${code}`,
        });

      yield* Effect.forkIn(begin("update"), scope);
    });

    return WorkerRpcs.of({
      "worker.describe": () => describe,
      "worker.nudge": () =>
        Effect.forkIn(lanes.nudge, scope).pipe(Effect.asVoid),
      "worker.cancelRun": ({ run }) => executor.cancel(run),
      "worker.followRun": ({ run }) =>
        Stream.map(log.follow(run), (line) => ({ run, line })),
      "worker.startSession": (input) => runner.start(input),
      "worker.message": (input) => runner.message(input),
      "worker.catalog": (input) => runner.catalog(input),
      "worker.command": (input) => runner.command(input),
      "worker.transcript": (input) => runner.transcript(input),
      "worker.followSession": (input) => runner.follow(input),
      "worker.compact": (input) => runner.compact(input),
      "worker.stopSession": (input) => runner.stop(input),
      "worker.interruptSession": (input) => runner.interrupt(input),
      "worker.renameSession": (input) => runner.rename(input),
      "worker.focusSession": (input) => runner.focus(input),
      "worker.models": () => runner.models(),
      "worker.setSessionModel": (input) => runner.setModel(input),
      "worker.checkMove": (input) => mover.check(input),
      "worker.packSession": (input) => mover.pack(input),
      "worker.unpackSession": (input) => mover.unpack(input),
      "worker.notify": notify,
      "worker.inboxSend": inboxSend,
      "worker.inboxWithdraw": (input) => door.withdraw(input),
      "worker.selfUpdate": ({ version: newVersion }) => update(newVersion),
      "worker.scanRepos": scan,
    });
  }),
);
