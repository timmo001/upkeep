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

type Card = { id: number; title: string };

/**
 * A desktop as Omarchy's behaves: a notification service that counts ids from
 * 1 again when restarted, a bus that says who it is, and a shell that keeps a
 * card after CloseNotification, has no `dismissId`, and dismisses every card
 * whose title holds the text.
 */
const desktop = () => {
  const commands: Array<string> = [];
  const environments: Array<unknown> = [];
  const cards: Array<Card> = [];
  let id = 0;
  let owner = 1;
  let broken = false;
  let closing = true;

  const run = (words: ReadonlyArray<string>) => {
    const [command, ...args] = words;

    if (command === "notify-send") {
      const replaces = args.find((word) => word.startsWith("--replace-id="));
      const title = args.at(-2) ?? "";
      const old = cards.find((card) => `--replace-id=${card.id}` === replaces);

      if (old !== undefined) {
        old.title = title;

        return { code: 0, out: `${old.id}\n` };
      }

      id += 1;
      cards.push({ id, title });

      return { code: 0, out: `${id}\n` };
    }

    if (command === "gdbus") {
      const method = args
        .find((word) => word.startsWith("--method="))
        ?.split(".")
        .at(-1);

      if (method === "GetNameOwner")
        return { code: 0, out: `(':1.${owner}',)\n` };

      if (method === "GetConnectionUnixProcessID")
        return { code: 0, out: `(uint32 ${100 + owner},)\n` };

      if (!closing) return { code: 1, out: "" };

      // The shell keeps the card: only its own command takes it off
      return { code: 0, out: "()\n" };
    }

    if (broken || args[1] !== "dismiss") return { code: 1, out: "" };

    const text = args[2] ?? "";
    const found = cards.filter((card) => card.title.includes(text));

    for (const card of found) cards.splice(cards.indexOf(card), 1);

    return { code: 0, out: found.length === 0 ? "none\n" : "ok\n" };
  };

  const spawner = ChildProcessSpawner.make((command) =>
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

      if (
        words[0] === "omarchy-shell" &&
        ChildProcess.isStandardCommand(command)
      )
        environments.push(command.options.env?.["OMARCHY_PATH"]);

      const { code, out } = run(words);
      const bytes = Stream.make(new TextEncoder().encode(out));

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
        exitStatus: Effect.die("not used"),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: bytes,
        stderr: Stream.empty,
        all: bytes,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );

  return {
    spawner,
    commands,
    environments,
    cards,
    /** What has taken something off, or tried to. */
    closes: () =>
      commands.filter(
        (command) =>
          command.startsWith("omarchy-shell") ||
          command.includes("CloseNotification"),
      ),
    titles: () => cards.map((card) => card.title),
    /** Another app's card, from the same service. */
    other: (title: string) => {
      id += 1;
      cards.push({ id, title });
    },
    /** The service starts again: ids from 1, critical cards come back. */
    restart: () => {
      owner += 1;
      id = 0;

      for (const card of cards) card.id = ++id;
    },
    empty: () => {
      cards.length = 0;
    },
    breakShell: () => {
      broken = true;
    },
    refuseCloses: (refused: boolean) => {
      closing = !refused;
    },
  };
};

type Desktop = ReturnType<typeof desktop>;

const show = (key: string, title = key) => ({
  title,
  body: "",
  key,
  urgent: true,
  active: false,
});

const takeBack = (key: string) => ({ ...show(key), close: true });

type Setup = {
  omarchy?: boolean;
  omarchyPath?: string;
  unreadableBoot?: boolean;
};

const run = <A, E>(
  setup: Setup,
  body: (
    screen: Desktop,
    state: string,
  ) => Effect.Effect<
    A,
    E,
    | FileSystem.FileSystem
    | Path.Path
    | ChildProcessSpawner.ChildProcessSpawner
    | TestClock.TestClock
  >,
) => {
  const screen = desktop();

  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const state = yield* fs.makeTempDirectoryScoped();
    const bin = path.join(state, "bin");

    yield* fs.makeDirectory(bin);

    if (setup.omarchy !== false)
      yield* fs.writeFileString(path.join(bin, "omarchy-shell"), "");

    yield* body(screen, state).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        // Whatever this computer has, the stand-in one is an Omarchy install
        exists: (at) =>
          at === "/usr/share/omarchy" ? Effect.succeed(true) : fs.exists(at),
        readFileString: (at, encoding) =>
          fs.readFileString(
            setup.unreadableBoot === true && at.endsWith("boot_id")
              ? path.join(state, "no-boot-id")
              : at,
            encoding,
          ),
      }),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        screen.spawner,
      ),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            XDG_STATE_HOME: state,
            PATH: bin,
            OMARCHY_PATH: setup.omarchyPath ?? "",
          }),
        ),
      ),
    );

    return screen;
  }).pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.provide(BunServices.layer),
    Effect.runPromise,
  );
};

const closeOnBus = (id: number) =>
  `gdbus call --session --dest=org.freedesktop.Notifications --object-path=/org/freedesktop/Notifications --method=org.freedesktop.Notifications.CloseNotification ${id}`;

const unseen = /^(?:\u200B|\u200C|\u200D|\u2060){24}$/;

const linux = test.skipIf(process.platform !== "linux");

linux(
  "on Omarchy each title ends in an unseen tail of its own, which alone takes its card off, after a restart too",
  async () => {
    const screen = await run({}, (screen) =>
      Effect.gen(function* () {
        screen.other("Approve the merge");

        const before = yield* Popups.make;

        yield* before(show("held:a", "Approve the merge"));
        yield* before(show("held:b", "Approve the merge"));

        const titles = screen.titles();
        const [a, b] = titles.slice(1).map((title) => title.slice(17));

        expect(a).toMatch(unseen);
        expect(b).toMatch(unseen);
        expect(a).not.toBe(b);

        const after = yield* Popups.make;

        // A push that replaces a card keeps that card's tail
        yield* after(show("held:b", "Approve the merge"));
        expect(screen.titles()).toEqual(titles);

        yield* after(takeBack("held:a"));
        expect(screen.titles()).toEqual(titles.filter((_, at) => at !== 1));

        // Taken back, so there is nothing left to take
        yield* (yield* Popups.make)(takeBack("held:a"));
      }),
    );

    expect(screen.commands.join("\n")).toContain("--replace-id=3");
    expect(screen.closes()).toHaveLength(1);
    expect(screen.closes()[0]).toStartWith(
      "omarchy-shell notifications dismiss ",
    );
    expect(screen.closes()[0]?.split(" ").at(-1)).toMatch(unseen);
  },
);

linux(
  "a restarted service that gave our id to another app is left alone, and the card that came back goes by its tail",
  async () => {
    const screen = await run({}, (screen) =>
      Effect.gen(function* () {
        const popups = yield* Popups.make;

        yield* popups(show("held:a"));
        screen.restart();
        screen.empty();
        screen.restart();
        screen.other("held:a");

        yield* popups(show("held:a"));
        expect(screen.commands.join("\n")).not.toContain("--replace-id");

        screen.restart();
        yield* popups(takeBack("held:a"));
      }),
    );

    expect(screen.titles()).toEqual(["held:a"]);
    expect(screen.closes().join("\n")).not.toContain("CloseNotification");
  },
);

linux(
  "when Omarchy's shell can't dismiss, the card is closed on the bus, and it stays kept until that works",
  async () => {
    const screen = await run({}, (screen) =>
      Effect.gen(function* () {
        const popups = yield* Popups.make;

        yield* popups(show("held:a"));
        screen.breakShell();
        screen.refuseCloses(true);
        yield* popups(takeBack("held:a"));
        screen.refuseCloses(false);
        yield* popups(takeBack("held:a"));
        yield* popups(takeBack("held:a"));
      }),
    );

    expect(screen.closes().map((command) => command.split(" ")[0])).toEqual([
      "omarchy-shell",
      "gdbus",
      "omarchy-shell",
      "gdbus",
    ]);
  },
);

linux(
  "without omarchy-shell titles stay as they are, and only an id from the same service is used",
  async () => {
    const screen = await run({ omarchy: false }, (screen) =>
      Effect.gen(function* () {
        const popups = yield* Popups.make;

        yield* popups(show("held:a"));
        yield* popups(show("held:b"));
        expect(screen.titles()).toEqual(["held:a", "held:b"]);

        yield* popups(takeBack("held:a"));
        screen.restart();
        yield* popups(takeBack("held:b"));
        yield* popups(show("held:b"));
      }),
    );

    expect(screen.closes()).toEqual([closeOnBus(1)]);
    expect(screen.commands.join("\n")).not.toContain("--replace-id");
  },
);

linux("omarchy-shell is told where Omarchy is", async () => {
  const told = async (omarchyPath: string) =>
    (
      await run({ omarchyPath }, () =>
        Effect.gen(function* () {
          const popups = yield* Popups.make;

          yield* popups(show("held:a"));
          yield* popups(takeBack("held:a"));
        }),
      )
    ).environments;

  expect(await told("")).toEqual(["/usr/share/omarchy"]);
  // One it was given already is the one it keeps
  expect(await told("/opt/omarchy")).toEqual([undefined]);
});

linux("ids older than a day, or from another boot, are dropped", async () => {
  const screen = await run({ omarchy: false }, (_, state) =>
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

  expect(screen.closes()).toEqual([]);
});

linux("an unreadable boot id never matches", async () => {
  const screen = await run({ omarchy: false, unreadableBoot: true }, () =>
    Effect.gen(function* () {
      yield* (yield* Popups.make)(show("held:a"));
      yield* (yield* Popups.make)(takeBack("held:a"));
    }),
  );

  expect(screen.closes()).toEqual([]);
});
