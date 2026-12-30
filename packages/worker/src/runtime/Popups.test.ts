/**
 * The pop-ups a worker shows, over stand-ins for the commands: nothing here
 * reaches a notification service. Each `make` over one state folder is a
 * worker started again.
 */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import {
  ConfigProvider,
  Effect,
  FileSystem,
  Path,
  Predicate,
  Redacted,
  Sink,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import * as Popups from "./Popups.ts";

/** Records each command run; `notify-send` prints the next id. */
const standIn = (commands: Array<string>) => {
  let id = 0;

  return ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const words = ChildProcess.isStandardCommand(command)
        ? [
            command.command,
            ...command.args.map((word) =>
              Predicate.isString(word) ? word : Redacted.value(word),
            ),
          ]
        : [];

      commands.push(words.join(" "));

      if (words[0] === "notify-send") id += 1;

      const out = new TextEncoder().encode(
        words[0] === "notify-send" ? `${id}\n` : "",
      );

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.die("not used"),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.make(out),
        stderr: Stream.empty,
        all: Stream.make(out),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
};

const show = (key: string) => ({
  title: key,
  body: "",
  key,
  urgent: true,
  active: false,
});

const takeBack = (key: string) => ({ ...show(key), close: true });

const run = <A, E>(
  body: (
    state: string,
    commands: Array<string>,
  ) => Effect.Effect<
    A,
    E,
    | FileSystem.FileSystem
    | Path.Path
    | ChildProcessSpawner.ChildProcessSpawner
    | TestClock.TestClock
  >,
) => {
  const commands: Array<string> = [];

  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const state = yield* fs.makeTempDirectoryScoped();

    yield* body(state, commands).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        standIn(commands),
      ),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ XDG_STATE_HOME: state }),
        ),
      ),
    );

    return commands;
  }).pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.provide(BunServices.layer),
    Effect.runPromise,
  );
};

const closes = (commands: ReadonlyArray<string>) =>
  commands.filter((command) => !command.startsWith("notify-send"));

const close = (id: number) => [
  `omarchy-shell -q notifications dismissId ${id}`,
  `gdbus call --session --dest=org.freedesktop.Notifications --object-path=/org/freedesktop/Notifications --method=org.freedesktop.Notifications.CloseNotification ${id}`,
];

test.skipIf(process.platform !== "linux")(
  "a worker started again takes back what it showed before, and replaces it under the same key",
  async () => {
    const commands = await run(() =>
      Effect.gen(function* () {
        const before = yield* Popups.make;

        yield* before(show("held:a"));
        yield* before(show("held:b"));

        const after = yield* Popups.make;

        yield* after(show("held:b"));
        yield* after(takeBack("held:a"));

        // Taken back, so there is nothing left to close
        yield* (yield* Popups.make)(takeBack("held:a"));
      }),
    );

    expect(commands[2]).toContain("--replace-id=2");
    expect(closes(commands)).toEqual(close(1));
  },
);

test.skipIf(process.platform !== "linux")(
  "ids older than a day, or from another boot, are dropped",
  async () => {
    const commands = await run((state) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const file = path.join(state, "upkeep", "popups.json");
        const before = yield* Popups.make;

        yield* before(show("held:old"));
        yield* TestClock.adjust("25 hours");
        yield* before(show("held:new"));

        yield* (yield* Popups.make)(takeBack("held:old"));

        const kept = yield* fs.readFileString(file);

        yield* fs.writeFileString(
          file,
          kept.replace(/"boot":"[^"]*"/, '"boot":"another"'),
        );

        yield* (yield* Popups.make)(takeBack("held:new"));
      }),
    );

    expect(closes(commands)).toEqual([]);
  },
);
