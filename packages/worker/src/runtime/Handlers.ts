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
import {
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Path,
  Queue,
  Ref,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { WorkerConfig } from "./Config.ts";
import { Executor, handBackWithin } from "./Executor.ts";
import { Hello, Identity } from "./Hello.ts";
import { installed } from "./Installed.ts";
import { Lanes } from "./Lanes.ts";
import * as Popups from "./Popups.ts";
import { Door, SessionMover, SessionRunner } from "./Ports.ts";
import { RunLog } from "./RunLog.ts";
import * as Scan from "./Scan.ts";
import { stopping, takePausedFor } from "./Stopping.ts";
import { Cutoff } from "../cutoff/Cutoff.ts";
import { gather } from "../checkouts/pull.ts";
import { GitHubAccess } from "./GitHub.ts";
import { type StopReason, Worker } from "./Worker.ts";

/** The most `worker.inboxSend` keys remembered. */
export const sentKeys = 1_000;

/**
 * A worker that's draining to restart lets the runs not in an agent step
 * finish for this long, then hands them back too: an agent run is handed back
 * at once, since its session carries on without the worker.
 */
export const drainFor = Duration.minutes(2);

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
    const github = yield* GitHubAccess;
    const path = yield* Path.Path;
    const scope = yield* Effect.scope;
    const sent = yield* Ref.make<ReadonlyMap<string, InboxSent>>(new Map());
    const draining = yield* Ref.make(false);
    const escalated = yield* Deferred.make<void>();

    // A reason left from before this process is for an earlier stop
    yield* takePausedFor;

    /** Tells the server the worker is stopping: onto what version it restarts when the installed binary says, why when `why` can tell, and for a stop by hand what `what` says it's for. */
    const tell = (
      why: Effect.Effect<
        Stopping | undefined,
        never,
        FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
      >,
      what: Effect.Effect<
        string | undefined,
        never,
        FileSystem.FileSystem
      > = Effect.undefined,
    ) =>
      Effect.all(
        [
          // Its own limit, so a slow one leaves time for the reason to go out
          installed.pipe(
            Effect.timeoutOption("1 second"),
            Effect.map(Option.flatten),
          ),
          why,
          what,
        ],
        { concurrency: "unbounded" },
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, files),
        Effect.flatMap(([version, reason, pausedFor]) =>
          cutoff.goingDown(reason, (said) =>
            hello.restarting(
              Option.getOrUndefined(version),
              said,
              said === "stopped" ? pausedFor : undefined,
            ),
          ),
        ),
        Effect.timeoutOption("3 seconds"),
        Effect.ignore,
      );

    // A drain is a restart
    const announce = tell(Effect.undefined);

    // A SIGTERM is whatever systemd says it is, a restart when it can't tell
    const announceStop = tell(stopping, takePausedFor);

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

    const notify = yield* Popups.make;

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
      "worker.transcriptMessage": (input) => runner.transcriptMessage(input),
      "worker.followSession": (input) => runner.follow(input),
      "worker.compact": (input) => runner.compact(input),
      "worker.stopSession": (input) => runner.stop(input),
      "worker.stopLeft": (input) => runner.stopLeft(input),
      "worker.interruptSession": (input) => runner.interrupt(input),
      "worker.stopScript": (input) => runner.stopScript(input),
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
      "worker.gatherPull": (ask) =>
        gather(ask).pipe(
          Effect.provideService(GitHubAccess, github),
          Effect.provideService(FileSystem.FileSystem, files),
          Effect.provideService(Path.Path, path),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            spawner,
          ),
        ),
    });
  }),
);
