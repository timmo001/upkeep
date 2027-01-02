/**
 * Settings answer their defaults without writing them, what's set reads
 * back, and a change writes one notable `system` log row. The profiles map
 * starts as the approved models table.
 */
import { expect, test } from "bun:test";
import { CoordinatorId, MachineId, RepoSlug } from "@upkeep/api/ids";
import type { Recommendations } from "@upkeep/api/infra/Recommendations";
import type { LoadLimits, Settings } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import * as Log from "@upkeep/api/log/Service";
import { Profile } from "@upkeep/api/sessions/Schema";
import { DateTime, Effect, Fiber, Schema, Stream, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { layerMemory } from "./testing.ts";

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    Infra.Service | Log.Service | SqlClient.SqlClient
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(layerMemory)));

/** The rows written to the Log so far, oldest first, as they were given. */
const logged = Effect.gen(function* () {
  const log = yield* Log.Service;
  const page = yield* log.read({ limit: 50 });

  return page.entries.toReversed().map(({ kind, text, notable, level }) => ({
    kind,
    text,
    notable,
    level,
  }));
});

test("with no row, settings are the defaults and nothing is written", async () => {
  const [settings, stored, rows] = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const sql = yield* SqlClient.SqlClient;

      return [
        yield* infra.settings(),
        yield* sql<{
          readonly total: number;
        }>`SELECT count(*) AS total FROM settings`,
        yield* logged,
      ] as const;
    }),
  );

  expect(settings.decisionCheck).toEqual({ enabled: true, cron: "0 8 * * 1" });
  expect(settings.wikiBatch).toEqual({ entries: 10, hours: 24 });
  expect(settings.workTime).toEqual({
    days: ["mon", "tue", "wed", "thu", "fri"],
    start: "07:00",
    end: "22:00",
  });
  expect(settings.backupsKept).toBe(7);
  expect(settings.freshSessionDays).toBe(7);
  expect(stored[0]?.total).toBe(0);
  expect(rows).toEqual([]);
});

test("settings read back as set, and a change writes one notable system row naming what differs", async () => {
  const changed = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const before = yield* infra.settings();

      const next: Settings = Struct.assign(before, {
        backupsKept: 3,
        freshSessionDays: 3,
      });

      const stored = yield* infra.setSettings(next);

      return {
        next,
        stored,
        again: yield* infra.settings(),
        rows: yield* logged,
      };
    }),
  );

  expect(changed.stored).toEqual(changed.next);
  expect(changed.again).toEqual(changed.next);
  expect(changed.rows).toEqual([
    {
      kind: "system",
      text: "Settings changed: backupsKept, freshSessionDays",
      notable: true,
      level: "info",
    },
  ]);
});

test("a save that leaves out who answers, where coordinators run, the load limits, the marks or what GitHub runs keeps them, and null clears them", async () => {
  const loadLimits = {
    full: { memory: 60, swap: 40 },
    stressed: { memory: 80, swap: 70 },
    processorWaiting: 50,
  };

  const marks = {
    "acme/kettle": { icon: "kettle", colour: "teal" as const },
    general: { logo: "art/mark.svg" },
  };

  const ciChecks = { "acme/kettle": { CI: ["mise run check"] } };

  const saved = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const before = yield* infra.settings();

      yield* infra.setSettings(
        Struct.assign(before, {
          homeCoordinator: CoordinatorId.make("upkeep"),
          coordinatorMachine: MachineId.make("desk"),
          loadLimits,
          marks,
          ciChecks,
        }),
      );

      // As a client that predates them saves
      const kept = yield* infra.setSettings(before);

      const cleared = yield* infra.setSettings(
        Struct.assign(before, {
          homeCoordinator: null,
          coordinatorMachine: null,
          loadLimits: null,
          marks: null,
          ciChecks: null,
        }),
      );

      return { before, kept, cleared };
    }),
  );

  expect(saved.kept).toMatchObject({
    homeCoordinator: "upkeep",
    coordinatorMachine: "desk",
    loadLimits,
    marks,
    ciChecks,
  });
  expect(saved.cleared).toEqual(saved.before);
});

test("limits, general and a machine's own, are refused outside their ranges, and a save without them keeps them", async () => {
  const older = {
    full: { memory: 70, swap: 50 },
    stressed: { memory: 85, swap: 75 },
    processorWaiting: 30,
  };

  const laptop = MachineId.make("laptop");

  const newer = {
    ...older,
    opencodeAnswerSeconds: 1.5,
    minFreeDiskGb: 0,
    machines: { [laptop]: { inUse: { memory: 60, processorWaiting: 8 } } },
  };

  const saved = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const settings = yield* infra.settings();

      const save = (loadLimits: LoadLimits) =>
        infra.setSettings(Struct.assign(settings, { loadLimits }));

      yield* save(newer);

      const refused = yield* Effect.forEach(
        [
          { machines: { [laptop]: { inUse: { memory: 9 } } } },
          { machines: { [laptop]: { inUse: { memory: 71 } } } },
          { machines: { [laptop]: { inUse: { processorWaiting: 31 } } } },
          { machines: { [laptop]: { stressed: { memory: 69 } } } },
          { minFreeDiskGb: -1 },
        ],
        (bad) => Effect.flip(save({ ...newer, ...bad })),
      );

      return {
        refused: refused.map((error) => error._tag),
        kept: (yield* save(older)).loadLimits,
      };
    }),
  );

  expect(saved.refused).toEqual(Array(5).fill("SettingsRefused"));
  expect(saved.kept).toEqual(newer);
});

test("the settings stream gives them as they are, then after each save", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const before = yield* infra.settings();

      const following = yield* infra
        .changes()
        .pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );

      yield* infra.setSettings(
        Struct.assign(before, {
          homeCoordinator: CoordinatorId.make("upkeep"),
        }),
      );

      return yield* Fiber.join(following);
    }),
  );

  expect(seen.map((each) => each.homeCoordinator)).toEqual([
    undefined,
    CoordinatorId.make("upkeep"),
  ]);
});

test("emptying a filled list of tracked repositories is refused", async () => {
  const refused = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const settings = yield* infra.settings();

      yield* infra.setSettings(
        Struct.assign(settings, {
          repos: [RepoSlug.make("acme/widgets")],
        }),
      );

      const error = yield* Effect.flip(infra.setSettings(settings));

      return { error: error._tag, repos: (yield* infra.settings()).repos };
    }),
  );

  expect(refused).toEqual({
    error: "SettingsRefused",
    repos: [RepoSlug.make("acme/widgets")],
  });
});

// Every server upgraded from before has one
test("stored settings that still name the old summary switch read without it", async () => {
  const read = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const sql = yield* SqlClient.SqlClient;
      const defaults = yield* infra.settings();

      const older = Struct.assign(defaults, {
        dailySummary: { enabled: false, at: "21:30" },
      });

      yield* sql`INSERT INTO settings (key, value) VALUES ('settings', ${JSON.stringify(older)})`;

      return yield* infra.settings();
    }),
  );

  expect(read).not.toHaveProperty("dailySummary");
});

test("profiles start as the approved table and a change replaces the map and writes a row", async () => {
  const [seed, stored, rows] = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const seed = yield* infra.profiles();

      yield* infra.setProfiles(
        Struct.assign(seed, {
          roles: Struct.assign(seed.roles, {
            builder: [
              Schema.decodeUnknownSync(Profile)(
                "github-copilot/claude-haiku-5.5#high",
              ),
            ] as const,
          }),
          repos: {
            [RepoSlug.make("home-assistant/core")]: {
              reviewer: [
                Schema.decodeUnknownSync(Profile)("claude-agent/opus#high"),
              ] as const,
            },
          },
        }),
      );

      return [seed, yield* infra.profiles(), yield* logged] as const;
    }),
  );

  expect(Object.keys(seed.roles).toSorted()).toEqual([
    "builder",
    "coordinator",
    "investigator",
    "quick",
    "researcher",
    "reviewer",
  ]);
  expect<ReadonlyArray<string>>(seed.roles.reviewer).toEqual([
    "github-copilot/gemini-4-neon#medium",
    "github-copilot/gpt-6.3-astra#medium",
  ]);
  expect<ReadonlyArray<string>>(seed.roles.builder).toEqual([
    "github-copilot/claude-sonnet-5.6#high",
    "github-copilot/claude-opus-5.6#high",
  ]);
  expect<ReadonlyArray<string>>(stored.roles.builder).toEqual([
    "github-copilot/claude-haiku-5.5#high",
  ]);
  expect<ReadonlyArray<string>>(
    stored.repos[RepoSlug.make("home-assistant/core")]?.reviewer ?? [],
  ).toEqual(["claude-agent/opus#high"]);
  expect(rows.map((row) => row.text)).toEqual([
    "Model profiles changed: roles.builder, repos.home-assistant/core",
  ]);
});

test("a stored map in the old shape still reads, as lists of one", async () => {
  const stored = await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const infra = yield* Infra.Service;

      yield* sql`INSERT INTO settings (key, value) VALUES ('profiles', ${JSON.stringify(
        {
          roles: {
            coordinator: "github-copilot/claude-opus-5.5#high",
            researcher: "github-copilot/gemini-4-neon#high",
            investigator: "github-copilot/claude-opus-5.5#high",
            builder: "github-copilot/claude-sonnet-5.5#high",
            reviewer: "github-copilot/gemini-4-neon#medium",
            quick: "github-copilot/claude-sonnet-5.5#high",
          },
          coordinators: { "home-assistant": "claude-agent/opus#xhigh" },
        },
      )})`;

      return yield* infra.profiles();
    }),
  );

  expect<ReadonlyArray<string>>(stored.roles.quick).toEqual([
    "github-copilot/claude-sonnet-5.5#high",
  ]);
  expect<ReadonlyArray<string> | undefined>(
    stored.coordinators[CoordinatorId.make("home-assistant")]?.coordinator,
  ).toEqual(["claude-agent/opus#xhigh"]);
  expect(stored.repos).toEqual({});
});

test("recommendations start empty, read back as written, and writing them leaves no log row", async () => {
  const written: Recommendations = {
    checkedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 21)),
    sources: [
      {
        id: "livebench",
        label: "LiveBench 2.0",
        url: "https://livebench.ai",
        date: "2026-12-16",
        checkedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 21)),
      },
    ],
    roles: [],
    unmapped: [{ source: "arena-agent", name: "MiniMax-M4", rank: 9 }],
  };

  const [before, stored, again, rows] = await run(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const before = yield* infra.recommendations();
      const stored = yield* infra.setRecommendations(written);

      return [
        before,
        stored,
        yield* infra.recommendations(),
        yield* logged,
      ] as const;
    }),
  );

  expect(before).toEqual({ sources: [], roles: [], unmapped: [] });
  expect(stored).toEqual(written);
  expect(again).toEqual(written);
  expect(rows).toEqual([]);
});
