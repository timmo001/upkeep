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
import type { Notification } from "@upkeep/api/notifier/Schema";
import { Duration, Effect, Option, Ref, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { WorkerConfig } from "./Config.ts";
import { Executor } from "./Executor.ts";
import { Identity } from "./Hello.ts";
import { Lanes } from "./Lanes.ts";
import { Door, SessionMover, SessionRunner } from "./Ports.ts";
import { RunLog } from "./RunLog.ts";
import * as Scan from "./Scan.ts";
import { type StopReason, Worker } from "./Worker.ts";

/** The most `worker.inboxSend` keys remembered. */
export const sentKeys = 1_000;

/** How long a self-update waits for running runs before interrupting the rest. */
export const drainFor = Duration.minutes(30);

/** The text inside an AppleScript string literal. */
export const appleScriptEscape = (text: string) =>
  text.replaceAll("\\", "\\\\").replaceAll('"', String.raw`\"`);

/** The command that shows a notification on this platform; none where there's nothing to run. */
export const notifyCommand = (
  platform: string,
  notification: Pick<Notification, "title" | "body" | "urgent">,
) => {
  if (platform === "linux")
    return Option.some(
      ChildProcess.make("notify-send", [
        "--app-name=Upkeep",
        ...(notification.urgent ? ["--urgency=critical"] : []),
        notification.title,
        notification.body,
      ]),
    );

  if (platform === "darwin")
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
    const log = yield* RunLog;
    const runner = yield* SessionRunner;
    const door = yield* Door;
    const mover = yield* SessionMover;
    const config = yield* WorkerConfig;
    const worker = yield* Worker;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const scan = yield* Scan.make;
    const scope = yield* Effect.scope;
    const sent = yield* Ref.make<ReadonlyMap<string, InboxSent>>(new Map());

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

    const notify = (notification: Notification) =>
      Option.match(notifyCommand(process.platform, notification), {
        onNone: () => Effect.void,
        onSome: (command) =>
          spawner.exitCode(command).pipe(
            Effect.catch((error) =>
              Effect.logWarning(
                `Couldn't show a notification: ${error.message}`,
              ),
            ),
            Effect.asVoid,
          ),
      });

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
        yield* lanes.drain.pipe(Effect.timeoutOption("1 minute"));
        yield* executor.idle.pipe(Effect.timeoutOption(drainFor));
        yield* executor.interruptAll;
        yield* executor.idle.pipe(Effect.timeoutOption("1 minute"));
        yield* worker.stop(reason);
      });

    // The first SIGHUP drains: the runs in hand finish, this one among them
    // when it's what sent the signal, then the worker ends to restart on the
    // new binary
    yield* worker.hungUp.pipe(
      Effect.andThen(
        Effect.logInfo(
          "Asked to drain: finishing the runs in hand, then restarting",
        ),
      ),
      Effect.andThen(drain("hangup")),
      Effect.forkIn(scope),
    );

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

      yield* Effect.forkIn(drain("update"), scope);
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
