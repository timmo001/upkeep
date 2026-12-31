/**
 * The plugin's guard on a cut-off machine, over a real state folder and a
 * stand-in host: what holds a step or a tool call back, which both wait on
 * the same hold, what doesn't, and the look between them.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- reads and writes the same real files the guard does */
import { expect, test } from "bun:test";
import { Effect, Logger, Option, Stream } from "effect";
import { TestClock } from "effect/testing";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { make, type Host } from "./cutoff";

const minutes = (count: number) => count * 60 * 1000;

interface Given {
  readonly age?: number;
  readonly byHand?: boolean;
  readonly covered?: ReadonlyArray<string>;
  readonly held?: ReadonlyArray<string>;
}

const kept = (given: Given) =>
  JSON.stringify({
    heard: Date.now() - (given.age ?? 0),
    stopAfter: minutes(4),
    byHand: given.byHand ?? false,
    armed: true,
    covered: given.covered ?? ["ses_root"],
    held: given.held ?? [],
  });

/** A host where `ses_sub` is a subagent of `ses_root` and `ses_lost` can't be looked up. */
const hostOf = (interrupted: Array<string>): Host<string> => ({
  parentOf: (of) =>
    of === "ses_lost"
      ? Effect.fail("no answer")
      : Effect.succeed(of === "ses_sub" ? "ses_root" : undefined),
  interrupt: (of) =>
    Effect.sync(() => {
      interrupted.push(of);
    }),
  ended: Stream.never,
});

/** Whether a step or tool call of this session is held back, with the file as given. */
const tried = async (
  file: string | undefined,
  session = "ses_root",
  after?: string,
) => {
  const state = await mkdtemp(join(tmpdir(), "upkeep-guard-"));
  const path = join(state, "upkeep", "worker-cutoff.json");
  const interrupted: Array<string> = [];

  try {
    const hold = await Effect.runPromise(
      Effect.scoped(
        make(hostOf(interrupted), {
          XDG_STATE_HOME: state,
        }),
      ),
    );

    await mkdir(join(state, "upkeep"), { recursive: true });

    if (file !== undefined) await writeFile(path, file);

    const call = async () =>
      Option.isNone(
        await Effect.runPromise(
          hold(session).pipe(Effect.timeoutOption("200 millis")),
        ),
      );

    if (after !== undefined) {
      await call();
      await writeFile(path, after);
    }

    return {
      held: await call(),
      interrupted: new Set(interrupted),
      marked: await readdir(join(state, "upkeep", "plugin-stopped")).catch(
        () => [],
      ),
    };
  } finally {
    await rm(state, { recursive: true, force: true });
  }
};

test("a stale file holds back a step or a tool call", async () => {
  expect(await tried(kept({ age: minutes(5) }))).toEqual({
    held: true,
    interrupted: new Set(["ses_root"]),
    marked: ["ses_root"],
  });
});

test("a subagent of a covered session is held back too", async () => {
  const stale = await tried(kept({ age: minutes(5) }), "ses_sub");

  expect(stale.held).toBe(true);
  expect(stale.marked).toEqual(["ses_sub"]);
});

test("fresh, missing, stopped by hand and uncovered hold nothing back", async () => {
  const free = await Promise.all([
    tried(kept({ age: minutes(1) })),
    tried(undefined),
    tried(kept({ age: minutes(60), byHand: true })),
    tried(kept({ age: minutes(60) }), "ses_other"),
  ]);

  expect(free.map(({ held }) => held)).toEqual([false, false, false, false]);
});

test("a failed parent lookup stops the agent, but only when cut off or something is held", async () => {
  const stale = await tried(kept({ age: minutes(5) }), "ses_lost");

  expect(stale).toEqual({
    held: true,
    interrupted: new Set(["ses_lost"]),
    marked: ["ses_lost"],
  });
  expect((await tried(kept({ held: ["ses_other"] }), "ses_lost")).held).toBe(
    true,
  );
  expect((await tried(kept({}), "ses_lost")).held).toBe(false);
});

/** Loads the guard over a made-up state folder, and gives back its marks and warnings. */
const loaded = async (
  env: Readonly<Record<string, string>>,
  registration: { readonly pid: number; readonly id?: string } | undefined,
) => {
  const state = await mkdtemp(join(tmpdir(), "upkeep-guard-"));
  const warnings: Array<string> = [];

  try {
    await mkdir(join(state, "upkeep"));
    await mkdir(join(state, "opencode"));
    await writeFile(join(state, "upkeep", "plugin-guard.json"), "the user's");

    if (registration !== undefined)
      await writeFile(
        join(state, "opencode", "service.json"),
        JSON.stringify(registration),
      );

    await Effect.runPromise(
      make(hostOf([]), { XDG_STATE_HOME: state, ...env }).pipe(
        Effect.scoped,
        Effect.provide(
          Logger.layer([
            Logger.make(({ message }) => {
              warnings.push(String(message));
            }),
          ]),
        ),
      ),
    );

    const marks = await Promise.all(
      (await readdir(join(state, "upkeep")))
        .sort()
        .map(async (name) => [
          name,
          await Bun.file(join(state, "upkeep", name)).text(),
        ]),
    );

    return { marks: Object.fromEntries(marks), warnings };
  } finally {
    await rm(state, { recursive: true, force: true });
  }
};

const registered = { pid: process.pid, id: "made-up-id" };

test("the machine's own service marks the guard by its pid", async () => {
  expect((await loaded({}, registered)).marks).toEqual({
    "plugin-guard.json": JSON.stringify({ pid: process.pid }),
  });
});

test("the runs server marks the guard apart, by its registration's id", async () => {
  expect(await loaded({ UPKEEP_RUNS_SERVER: "1" }, registered)).toEqual({
    marks: {
      "plugin-guard-runs.json": JSON.stringify({ id: "made-up-id" }),
      "plugin-guard.json": "the user's",
    },
    warnings: [],
  });
});

test.each([
  ["has no id", { pid: process.pid }],
  ["has an empty id", { pid: process.pid, id: "" }],
  ["can't be read", undefined],
])(
  "the runs server writes no mark, with a warning, when service.json %s",
  async (_, registration) => {
    const found = await loaded({ UPKEEP_RUNS_SERVER: "1" }, registration);

    expect(found.marks).toEqual({ "plugin-guard.json": "the user's" });
    expect(found.warnings).toEqual([
      expect.stringContaining("couldn't mark the guard as loaded"),
    ]);
  },
);

test("a long tool call is interrupted without waiting for it to end", async () => {
  const state = await mkdtemp(join(tmpdir(), "upkeep-guard-"));
  const interrupted: Array<string> = [];

  try {
    await mkdir(join(state, "upkeep"));
    await mkdir(join(state, "opencode"));
    await writeFile(
      join(state, "opencode", "service.json"),
      JSON.stringify({ pid: process.pid }),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const file = join(state, "upkeep", "worker-cutoff.json");

        const write = (text: string) =>
          Effect.promise(() => writeFile(file, text));

        yield* TestClock.setTime(Date.now());

        const hold = yield* make(hostOf(interrupted), {
          XDG_STATE_HOME: state,
        });

        yield* write(kept({}));
        // The tool call starts, and nothing else of this session asks again
        yield* hold("ses_root");
        yield* write(kept({ age: minutes(5) }));

        // The look reads a real file, which the test clock doesn't wait for
        for (let tries = 0; tries < 50 && interrupted.length === 0; tries++) {
          yield* TestClock.adjust("15 seconds");
          yield* Effect.promise(() => Bun.sleep(10));
        }
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );

    expect(new Set(interrupted)).toEqual(new Set(["ses_root"]));
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test("the session events are listened for again once they stop", async () => {
  const state = await mkdtemp(join(tmpdir(), "upkeep-guard-"));
  let listened = 0;

  try {
    await mkdir(join(state, "opencode"));
    await writeFile(
      join(state, "opencode", "service.json"),
      JSON.stringify({ pid: process.pid }),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* make(
          {
            ...hostOf([]),
            ended: Stream.suspend(() => {
              listened++;

              return Stream.fail("gone");
            }),
          },
          { XDG_STATE_HOME: state },
        );

        yield* TestClock.adjust("5 seconds");
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );

    expect(listened).toBe(2);
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test("a held session is stopped however fresh the file", async () => {
  expect((await tried(kept({ held: ["ses_root"] }))).held).toBe(true);
});

test("unreadable counts as cut off only if it was read before", async () => {
  expect((await tried("half a f")).held).toBe(false);
  expect((await tried(kept({}), "ses_root", "half a f")).held).toBe(true);
});
