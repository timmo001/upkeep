/**
 * The plugin's guard on a cut-off machine, over a real state folder and a
 * stand-in host: what holds a step or a tool call back, which both wait on
 * the same hold, what doesn't, and the look between them.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- reads and writes the same real files the guard does */
import { expect, test } from "bun:test";
import { Effect, Option, Stream } from "effect";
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

test("the machine's own service marks the guard by its pid", async () => {
  const state = await mkdtemp(join(tmpdir(), "upkeep-guard-"));

  try {
    await mkdir(join(state, "opencode"));
    await writeFile(
      join(state, "opencode", "service.json"),
      JSON.stringify({ pid: process.pid }),
    );
    await Effect.runPromise(
      Effect.scoped(make(hostOf([]), { XDG_STATE_HOME: state })),
    );

    expect(
      await Bun.file(join(state, "upkeep", "plugin-guard.json")).text(),
    ).toBe(JSON.stringify({ pid: process.pid }));
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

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
