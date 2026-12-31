/**
 * Properties of why a worker is stopping: a reboot or shutdown in the system
 * manager's jobs beats whatever the unit's own job says, a reboot beats a
 * shutdown, and the unit's job is only read for this worker's own unit; a
 * worker that can't tell says nothing, so it reads as a restart.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Clock, ConfigProvider, Effect, FileSystem } from "effect";
import { jobsOf, stoppingFor, takePausedFor, unitOf } from "./Stopping.ts";

const job = (unit: string, type: string, state = "running") =>
  `${(unit.length + type.length) * 7} ${unit} ${type} ${state}`;

const own = "upkeep-worker.service";

test("a stop or restart job on the worker's own unit says stopped or restarting, and no other unit's job does", () => {
  const stopped = { unit: own, userJobs: job(own, "stop") };

  expect(stoppingFor(stopped)).toBe("stopped");

  expect(stoppingFor({ unit: own, userJobs: job(own, "restart") })).toBe(
    "restarting",
  );

  expect(stoppingFor({ unit: own, userJobs: job(own, "try-restart") })).toBe(
    "restarting",
  );

  expect(
    stoppingFor({
      unit: own,
      userJobs: `${job("upkeep-server.service", "stop")}\n${job(own, "restart")}`,
    }),
  ).toBe("restarting");

  expect(
    stoppingFor({ unit: own, userJobs: job("upkeep-server.service", "stop") }),
  ).toBeUndefined();

  expect(
    stoppingFor({ unit: own, userJobs: job(own, "start") }),
  ).toBeUndefined();
  expect(stoppingFor({ userJobs: job(own, "stop") })).toBeUndefined();
  expect(stoppingFor({ unit: own })).toBeUndefined();
  expect(stoppingFor({})).toBeUndefined();
});

/** A real runtime folder of its own, and the reason taken from it. */
const runtimeFolder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const runtime = yield* fs.makeTempDirectoryScoped();

  yield* fs.makeDirectory(`${runtime}/upkeep`);

  const take = takePausedFor.pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ XDG_RUNTIME_DIR: runtime }),
      ),
    ),
  );

  return { runtime, file: `${runtime}/upkeep/stopping`, take };
});

test("a link in the reason's place gives nothing and is removed, leaving what it points to", async () => {
  const taken = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { runtime, file, take } = yield* runtimeFolder;
    const target = `${runtime}/secret`;

    yield* fs.writeFileString(target, "a secret\n");
    yield* fs.symlink(target, file);

    return {
      reason: yield* take,
      // exists follows a link, and the target is still there
      left: yield* fs.exists(file),
      target: yield* fs.readFileString(target),
    };
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise);

  expect(taken).toEqual({
    reason: undefined,
    left: false,
    target: "a secret\n",
  });
});

test("only the start of a reason's file is read, however large the file or long its first line", async () => {
  const taken = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { file, take } = yield* runtimeFolder;

    yield* fs.writeFileString(file, "a game\n");
    yield* fs.truncate(file, 4 * 1024 ** 3);

    const sparse = yield* take;

    // The 4 KiB end falls inside a character
    yield* fs.writeFileString(file, `x${"é".repeat(3_000)}`);

    return { sparse, long: yield* take };
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise);

  expect(taken).toEqual({ sparse: "a game", long: `x${"é".repeat(79)}` });
});

test("a reason written for the stop is used once, and an old, empty or missing one gives nothing", async () => {
  const taken = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { file, take } = yield* runtimeFolder;

    const written = (text: string) =>
      fs.writeFileString(file, text).pipe(Effect.andThen(take));

    const fresh = yield* written(` an OpenCode\u0007 restart \r\nand more\n`);
    const again = yield* take;
    const long = yield* written("x".repeat(200));
    const empty = yield* written("\n");

    yield* fs.writeFileString(file, "a game");

    const before = new Date((yield* Clock.currentTimeMillis) - 61_000);

    yield* fs.utimes(file, before, before);

    const old = yield* take;

    return {
      fresh,
      again,
      long,
      empty,
      old,
      left: yield* fs.exists(file),
    };
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise);

  expect(taken).toEqual({
    fresh: "an OpenCode restart",
    again: undefined,
    long: "x".repeat(80),
    empty: undefined,
    old: undefined,
    left: false,
  });
});

test("a start job on a reboot target says rebooting, on a poweroff or halt target shutting down, and so does a system that says it is stopping", () => {
  expect(
    stoppingFor({ systemJobs: job("reboot.target", "start", "waiting") }),
  ).toBe("rebooting");

  expect(
    stoppingFor({ systemJobs: job("kexec.target", "start", "waiting") }),
  ).toBe("rebooting");

  expect(
    stoppingFor({ systemJobs: job("poweroff.target", "start", "waiting") }),
  ).toBe("shutting-down");

  expect(
    stoppingFor({ systemJobs: job("halt.target", "start", "waiting") }),
  ).toBe("shutting-down");

  expect(stoppingFor({ systemState: "stopping\n" })).toBe("shutting-down");
  expect(stoppingFor({ systemState: "running\n" })).toBeUndefined();

  // A target only being stopped isn't a reboot starting
  expect(
    stoppingFor({ systemJobs: job("reboot.target", "stop") }),
  ).toBeUndefined();
});

propTest(
  "a reboot beats a shutdown, a shutdown beats the unit's own job, and the unit's job is read from the user manager alone",
  property(
    gen.string({ maxLength: 12 }),
    gen.constantFrom("stop", "restart", "start"),
    (noise, type) => {
      const userJobs = `${noise}\n${job(own, type)}`;
      const reboot = job("reboot.target", "start", "waiting");
      const off = job("poweroff.target", "start", "waiting");

      expect(
        stoppingFor({ systemJobs: `${off}\n${reboot}`, userJobs, unit: own }),
      ).toBe("rebooting");

      expect(stoppingFor({ systemJobs: off, userJobs, unit: own })).toBe(
        "shutting-down",
      );

      expect(
        stoppingFor({ systemJobs: job(own, type), unit: own }),
      ).toBeUndefined();
    },
  ),
);

test("a job list's lines are read by their job id, unit and type, and anything else is skipped", () => {
  expect(
    jobsOf(
      "  6426 away-probe.service restart running\n\nno jobs here\n 12 a.target start waiting\n",
    ),
  ).toEqual([
    { unit: "away-probe.service", type: "restart" },
    { unit: "a.target", type: "start" },
  ]);

  expect(jobsOf(undefined)).toEqual([]);
});

test("a worker's own unit is the service at the end of its control group, and none when it runs from a terminal", () => {
  expect(
    unitOf(
      "0::/user.slice/user-1000.slice/user@1000.service/app.slice/upkeep-worker.service\n",
    ),
  ).toBe("upkeep-worker.service");

  expect(
    unitOf("0::/user.slice/user-1000.slice/user@1000.service/init.scope\n"),
  ).toBeUndefined();

  expect(
    unitOf("0::/user.slice/user-1000.slice/session-3.scope\n"),
  ).toBeUndefined();

  expect(unitOf("")).toBeUndefined();
});
