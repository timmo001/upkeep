/**
 * Test helpers for Automations: its real `layerSql` over S1's `:memory:`
 * store, with the real Log, Coordinators (and the Work and Held it needs) and
 * a temporary wiki folder, on a test clock set before any layer starts so the
 * ten-minute reload isn't woken once per interval since 1970. `put` and
 * `remove` write the wiki's files as the Wiki would; the hooks' other side
 * (Runs and the Wiki) is filled in by the tests' own stand-ins.
 */
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem, Layer } from "effect";
import { TestClock } from "effect/testing";
import * as Coordinators from "../coordinators/Sql.ts";
import * as CoordinatorHooks from "../coordinators/Hooks.ts";
import * as HeldSql from "../held/Sql.ts";
import { layerSqlWithoutHousekeeping as logLayer } from "../log/Sql.ts";
import * as Config from "../store/Config.ts";
import * as Store from "../store/Store.ts";
import * as Work from "../work/Sql.ts";
import { layer as hooksLayer } from "./Hooks.ts";
import { layerSql } from "./Sql.ts";

/** When the test clock starts. */
export const start = Date.parse("2026-12-18T12:00:00.000Z");

export interface Options {
  readonly id: string;
  readonly title?: string;
  readonly coordinator?: string;
  readonly enabled?: boolean;
  readonly source?: string;
  readonly cron?: string;
}

/** A valid definition file, with its steps and triggers fixed. */
export const definitionText = (options: Options) =>
  [
    "---",
    `id: ${options.id}`,
    `title: ${options.title ?? options.id}`,
    "description: A test automation",
    `coordinator: ${options.coordinator ?? "upkeep"}`,
    `enabled: ${options.enabled ?? true}`,
    ...(options.source === undefined ? [] : [`source: ${options.source}`]),
    "when: any-time",
    "coalesce: none",
    "triggers:",
    `  - schedule: { cron: "${options.cron ?? "0 9 * * 1-5"}" }`,
    "  - by-hand: {}",
    "steps:",
    "  - noop: {}",
    "---",
    "",
    "Free Markdown for him.",
    "",
  ].join("\n");

const stack = (wikiDir: string) =>
  layerSql.pipe(
    Layer.provideMerge(hooksLayer),
    Layer.provideMerge(Coordinators.layerSql),
    Layer.provideMerge(CoordinatorHooks.layer),
    Layer.provideMerge(HeldSql.layerSql),
    Layer.provideMerge(Work.layerSql),
    Layer.provideMerge(logLayer),
    Layer.provideMerge(Store.layerMemory),
    Layer.provideMerge(Config.layerTest({ wikiDir })),
  );

/** The service over a fresh temporary wiki folder, with an empty `automations/`. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const wikiDir = yield* fs.makeTempDirectoryScoped();

    yield* fs.makeDirectory(`${wikiDir}/automations`, { recursive: true });

    return stack(wikiDir);
    // oxlint-disable-next-line timmo-effect/no-ordie-in-service-construction
  }).pipe(Effect.orDie),
).pipe(
  Layer.provideMerge(BunFileSystem.layer),
  Layer.provideMerge(Layer.effectDiscard(TestClock.setTime(start))),
  Layer.provideMerge(TestClock.layer()),
);

/** Writes `automations/<name>.md` in the wiki folder, as the Wiki's landing would. */
export const put = (name: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { wikiDir } = yield* Config.ServerConfig;

    yield* fs.writeFileString(`${wikiDir}/automations/${name}.md`, text);
  }).pipe(Effect.orDie);

/** Deletes `automations/<name>.md`. */
export const remove = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { wikiDir } = yield* Config.ServerConfig;

    yield* fs.remove(`${wikiDir}/automations/${name}.md`);
  }).pipe(Effect.orDie);
