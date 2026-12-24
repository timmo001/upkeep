/**
 * The plugin's guard on a cut-off machine, over a real state folder and a
 * stand-in host: what holds a step or a tool call back, which both wait on
 * the same hold, and what doesn't.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- reads and writes the same real files the guard does */
import { expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { make } from "./cutoff";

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
      make<string>(
        {
          parentOf: (of) =>
            Effect.succeed(of === "ses_sub" ? "ses_root" : undefined),
          interrupt: (of) =>
            Effect.sync(() => {
              interrupted.push(of);
            }),
        },
        { XDG_STATE_HOME: state },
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

test("a held session is stopped however fresh the file", async () => {
  expect((await tried(kept({ held: ["ses_root"] }))).held).toBe(true);
});

test("unreadable counts as cut off only if it was read before", async () => {
  expect((await tried("half a f")).held).toBe(false);
  expect((await tried(kept({}), "ses_root", "half a f")).held).toBe(true);
});
