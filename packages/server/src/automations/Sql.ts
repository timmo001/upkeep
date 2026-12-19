/**
 * The Automations service over the store: `layerSql`, the one
 * implementation. Each automation is a wiki file, `automations/<id>.md`;
 * this reads them from the wiki checkout (`ServerConfig.wikiDir`), validates
 * them with the pure `parseDefinition` and caches the last valid version of
 * each, with his on/off switch, the files that don't parse now, and the state
 * steps keep between runs. It never writes the wiki: `save` goes through the
 * Wiki's hook. A broken file shows in plain sight and keeps its last valid
 * definition running; a file that's gone takes its definition and switch with
 * it, but its step state stays for 30 days.
 */
import { parseDefinition } from "@upkeep/api/automations/definition";
import {
  Automation,
  type AutomationFilter,
  AutomationNotFound,
  type AutomationRef,
  Definition,
  InvalidDefinition,
  Issue,
  type Reloaded,
  type Save,
  SaveFailed,
  type SetEnabled,
  type SetState,
  StateNotFound,
  type StateOf,
  type StateRef,
  StepState,
  type TryIt,
  type Validate,
} from "@upkeep/api/automations/Schema";
import { Service } from "@upkeep/api/automations/Service";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { AutomationId, Json, WikiPath } from "@upkeep/api/ids";
import type { NewEntry } from "@upkeep/api/log/Schema";
import { Service as Log } from "@upkeep/api/log/Service";
import {
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Result,
  Schema,
  Semaphore,
} from "effect";
import { SqlClient } from "effect/sql";
import { ServerConfig } from "../store/Config.ts";
import { sha256HexText } from "../tokens/hash.ts";
import { AutomationHooks } from "./Hooks.ts";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

interface AutomationRow {
  readonly id: string;
  readonly path: string;
  readonly spec: string;
  readonly definition: string;
  readonly coordinator: string;
  readonly state_enabled: number | null;
}

interface StateRow {
  readonly automation: string;
  readonly key: string;
  readonly value: string;
  readonly updated_at: string;
}

interface IssuesRow {
  readonly path: string;
  readonly issues: string;
}

const definitionJson = Schema.fromJsonString(Definition);
const decodeDefinition = Schema.decodeUnknownSync(definitionJson);
const encodeDefinition = Schema.encodeSync(definitionJson);

const issuesJson = Schema.fromJsonString(Schema.Array(Issue));
const decodeIssues = Schema.decodeUnknownSync(issuesJson);
const encodeIssues = Schema.encodeSync(issuesJson);

const valueJson = Schema.fromJsonString(Json);
const decodeValue = Schema.decodeUnknownSync(valueJson);
const encodeValue = Schema.encodeSync(valueJson);

const decodeId = Schema.decodeUnknownSync(AutomationId);
const decodePath = Schema.decodeUnknownSync(WikiPath);
const decodeState = Schema.decodeUnknownSync(StepState);

const directory = "automations";
const reloadEvery = Duration.minutes(10);
const stateKeptFor = Duration.days(30);

const asDefinitionPath = /^automations\/[^/]+\.md$/;

const toState = (row: StateRow): StepState =>
  decodeState({
    automation: row.automation,
    key: row.key,
    value: decodeValue(row.value),
    updatedAt: row.updated_at,
  });

interface Examined {
  readonly path: WikiPath;
  readonly text: string;
  readonly spec: string;
  readonly result: Result.Result<Definition, ReadonlyArray<Issue>>;
}

export const layerSql = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const config = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const log = yield* Log;
    const coordinators = yield* Coordinators;
    const hooks = yield* AutomationHooks;

    const lock = yield* Semaphore.make(1);

    /** The same checks for a reload and for `validate`: the file parses, and its coordinator exists. */
    const examine = Effect.fn("Automations.examine")(function* (
      path: WikiPath,
      text: string,
    ): Effect.fn.Return<Examined> {
      const spec = yield* sha256HexText(text).pipe(Effect.orDie);

      if (!asDefinitionPath.test(path))
        return {
          path,
          text,
          spec,
          result: Result.fail([
            { path: "", message: "An automation lives at automations/<id>.md" },
          ]),
        };

      const parsed = parseDefinition({ path, text });

      if (Result.isFailure(parsed) || parsed.success.coordinator === "by-repo")
        return { path, text, spec, result: parsed };

      const owner = yield* coordinators
        .get({ coordinator: parsed.success.coordinator })
        .pipe(Effect.option);

      return {
        path,
        text,
        spec,
        result: Option.isSome(owner)
          ? parsed
          : Result.fail([
              {
                path: "coordinator",
                message: `There is no coordinator ${parsed.success.coordinator}`,
              },
            ]),
      };
    });

    const toAutomation = Effect.fn("Automations.toAutomation")(function* (
      row: AutomationRow,
    ) {
      const definition = decodeDefinition(row.definition);
      const times = yield* hooks.times(definition.id);

      const enabled =
        row.state_enabled === null
          ? definition.enabled && definition.source === undefined
          : row.state_enabled === 1;

      const automation: Mutable<Automation> = {
        definition,
        path: decodePath(row.path),
        spec: row.spec,
        enabled,
      };

      if (times.lastRun !== undefined) automation.lastRun = times.lastRun;

      if (times.nextRun !== undefined) automation.nextRun = times.nextRun;

      return automation;
    });

    const selectRows = (id?: string) =>
      sql<AutomationRow>`SELECT a.id, a.path, a.spec, a.definition, a.coordinator, s.enabled AS state_enabled
        FROM automations a LEFT JOIN automation_state s ON s.id = a.id
        WHERE ${id === undefined ? sql`1 = 1` : sql`a.id = ${id}`} ORDER BY a.id`.pipe(
        Effect.orDie,
      );

    const find = (id: string) =>
      selectRows(id).pipe(Effect.map((found) => found[0]));

    const get = Effect.fn("Automations.get")(function* (input: AutomationRef) {
      const row = yield* find(input.automation);

      if (row === undefined)
        return yield* new AutomationNotFound({ automation: input.automation });

      return yield* toAutomation(row);
    });

    const list = Effect.fn("Automations.list")(function* (
      input: AutomationFilter,
    ) {
      const found = yield* selectRows();

      const kept: Array<Automation> = [];

      for (const row of found) {
        if (
          input.coordinator !== undefined &&
          row.coordinator !== input.coordinator
        )
          continue;

        const automation = yield* toAutomation(row);

        if (input.enabled !== undefined && automation.enabled !== input.enabled)
          continue;

        kept.push(automation);
      }

      return kept;
    });

    /** Every `*.md` file in the wiki's `automations/`, or nothing when the folder can't be read. */
    const listFiles = Effect.gen(function* () {
      const names = yield* fs.readDirectory(`${config.wikiDir}/${directory}`);

      const files: Array<{ readonly path: WikiPath; readonly text?: string }> =
        [];

      for (const name of [...names].sort()) {
        if (!name.endsWith(".md") || name.slice(0, -3).length === 0) continue;

        const path = decodePath(`${directory}/${name}`);

        const text = yield* fs
          .readFileString(`${config.wikiDir}/${directory}/${name}`)
          .pipe(Effect.option);

        files.push(Option.isSome(text) ? { path, text: text.value } : { path });
      }

      return files;
    }).pipe(Effect.option);

    const broken = Effect.fn("Automations.broken")(function* () {
      const found =
        yield* sql<IssuesRow>`SELECT path, issues FROM automation_issues ORDER BY path`.pipe(
          Effect.orDie,
        );

      return found.map((row) => ({
        path: decodePath(row.path),
        issues: decodeIssues(row.issues),
      }));
    });

    const reloadNow = Effect.fn("Automations.reload")(
      function* (): Effect.fn.Return<{
        readonly reloaded: Reloaded;
        readonly changed: ReadonlyArray<AutomationId>;
      }> {
        const files = yield* listFiles;

        if (Option.isNone(files)) {
          const cached = yield* sql<{
            readonly total: number;
          }>`SELECT count(*) AS total FROM automations`.pipe(Effect.orDie);

          return {
            reloaded: {
              loaded: cached[0]?.total ?? 0,
              invalid: yield* broken(),
            },
            changed: [],
          };
        }

        const examined: Array<Examined> = [];

        for (const file of files.value) {
          if (file.text !== undefined)
            examined.push(yield* examine(file.path, file.text));
        }

        const now = DateTime.formatIso(yield* DateTime.now);
        const listed = new Set(files.value.map((file) => file.path));
        const notes: Array<NewEntry> = [];
        const changed: Array<AutomationId> = [];

        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const knownIssues = new Set(
                (yield* sql<{
                  readonly path: string;
                }>`SELECT path FROM automation_issues`).map((row) => row.path),
              );

              const knownSpecs = new Map(
                (yield* sql<{
                  readonly id: string;
                  readonly spec: string;
                }>`SELECT id, spec FROM automations`).map((row) => [
                  row.id,
                  row.spec,
                ]),
              );

              changed.length = 0;

              for (const each of examined) {
                if (Result.isSuccess(each.result)) {
                  const definition = each.result.success;

                  if (knownSpecs.get(definition.id) !== each.spec)
                    changed.push(definition.id);

                  yield* sql`INSERT INTO automations (id, path, spec, definition, coordinator)
                  VALUES (${definition.id}, ${each.path}, ${each.spec}, ${encodeDefinition(definition)}, ${definition.coordinator})
                  ON CONFLICT (id) DO UPDATE SET path = excluded.path, spec = excluded.spec,
                    definition = excluded.definition, coordinator = excluded.coordinator`;

                  yield* sql`DELETE FROM automation_issues WHERE path = ${each.path}`;

                  continue;
                }

                const issues = each.result.failure;

                yield* sql`INSERT INTO automation_issues (path, issues, at)
                VALUES (${each.path}, ${encodeIssues(issues)}, ${now})
                ON CONFLICT (path) DO UPDATE SET issues = excluded.issues`;

                if (!knownIssues.has(each.path))
                  notes.push({
                    kind: "system",
                    text: `${each.path} doesn't parse: ${issues[0]?.message ?? "unknown"}`,
                    notable: true,
                    level: "warn",
                  });
              }

              const cached =
                yield* sql<AutomationRow>`SELECT id, path, spec, definition, coordinator, NULL AS state_enabled FROM automations`;

              for (const row of cached) {
                if (listed.has(decodePath(row.path))) continue;

                yield* sql`DELETE FROM automations WHERE id = ${row.id}`;
                yield* sql`DELETE FROM automation_state WHERE id = ${row.id}`;

                notes.push({
                  kind: "system",
                  text: `${decodeDefinition(row.definition).title} is gone from the wiki`,
                  notable: true,
                  level: "warn",
                  automation: decodeId(row.id),
                });
              }

              const stale = yield* sql<{
                readonly path: string;
              }>`SELECT path FROM automation_issues`;

              for (const row of stale) {
                if (!listed.has(decodePath(row.path)))
                  yield* sql`DELETE FROM automation_issues WHERE path = ${row.path}`;
              }

              const cutoff = DateTime.formatIso(
                DateTime.subtractDuration(yield* DateTime.now, stateKeptFor),
              );

              yield* sql`DELETE FROM automation_step_state
              WHERE updated_at < ${cutoff}
                AND automation NOT IN (SELECT id FROM automations)`;
            }),
          )
          .pipe(Effect.orDie);

        for (const note of notes) yield* log.append(note);

        return {
          reloaded: {
            loaded: examined.filter((each) => Result.isSuccess(each.result))
              .length,
            invalid: yield* broken(),
          },
          changed,
        };
      },
    );

    const reload = Effect.fn("Automations.reloadLocked")(function* () {
      const { reloaded, changed } = yield* lock.withPermit(reloadNow());

      // A loosened `when` lets the runs it deferred go, as a save does
      for (const automation of changed) yield* hooks.reevaluate(automation);

      return reloaded;
    });

    const validate = Effect.fn("Automations.validate")(function* (
      input: Validate,
    ) {
      const examined = yield* examine(input.path, input.text);

      if (Result.isFailure(examined.result))
        return yield* new InvalidDefinition({
          path: input.path,
          issues: examined.result.failure,
        });

      return examined.result.success;
    });

    const save = Effect.fn("Automations.save")(function* (input: Save) {
      const definition = yield* validate(input);

      yield* hooks.write(input);

      yield* reload();

      const saved = yield* find(definition.id);

      if (saved === undefined)
        return yield* new SaveFailed({
          path: input.path,
          message: "The wiki landed the file but it didn't load",
        });

      yield* log.append({
        kind: "run",
        text: `Saved ${definition.title}`,
        notable: true,
        level: "info",
        automation: definition.id,
      });

      return yield* toAutomation(saved);
    });

    const setEnabled = Effect.fn("Automations.setEnabled")(function* (
      input: SetEnabled,
    ) {
      const row = yield* find(input.automation);

      if (row === undefined)
        return yield* new AutomationNotFound({ automation: input.automation });

      const now = DateTime.formatIso(yield* DateTime.now);

      yield* sql`INSERT INTO automation_state (id, enabled, set_at)
        VALUES (${input.automation}, ${input.enabled ? 1 : 0}, ${now})
        ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled, set_at = excluded.set_at`.pipe(
        Effect.orDie,
      );

      yield* log.append({
        kind: "run",
        text: `Turned ${decodeDefinition(row.definition).title} ${input.enabled ? "on" : "off"}`,
        notable: true,
        level: "info",
        automation: input.automation,
      });

      return yield* get({ automation: input.automation });
    });

    const tryIt = Effect.fn("Automations.tryIt")(function* (input: TryIt) {
      const row = yield* find(input.automation);

      if (row === undefined)
        return yield* new AutomationNotFound({ automation: input.automation });

      return yield* hooks.tryIt(input);
    });

    const state = Effect.fn("Automations.state")(function* (input: StateRef) {
      const found = yield* sql<StateRow>`SELECT * FROM automation_step_state
        WHERE automation = ${input.automation} AND key = ${input.key}`.pipe(
        Effect.orDie,
      );

      const row = found[0];

      if (row === undefined)
        return yield* new StateNotFound({
          automation: input.automation,
          key: input.key,
        });

      return toState(row);
    });

    const states = Effect.fn("Automations.states")(function* (input: StateOf) {
      const found = yield* sql<StateRow>`SELECT * FROM automation_step_state
        WHERE automation = ${input.automation} ORDER BY key`.pipe(Effect.orDie);

      const prefix = input.prefix ?? "";

      return found.filter((row) => row.key.startsWith(prefix)).map(toState);
    });

    const setState = Effect.fn("Automations.setState")(function* (
      input: SetState,
    ) {
      const known = yield* find(input.automation);

      if (known === undefined)
        return yield* new AutomationNotFound({ automation: input.automation });

      const at = DateTime.formatIso(input.at ?? (yield* DateTime.now));

      yield* sql`INSERT INTO automation_step_state (automation, key, value, updated_at)
        VALUES (${input.automation}, ${input.key}, ${encodeValue(input.value)}, ${at})
        ON CONFLICT (automation, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`.pipe(
        Effect.orDie,
      );

      return decodeState({
        automation: input.automation,
        key: input.key,
        value: input.value,
        updatedAt: at,
      });
    });

    const clearState = Effect.fn("Automations.clearState")(function* (
      input: StateRef,
    ) {
      yield* sql`DELETE FROM automation_step_state
        WHERE automation = ${input.automation} AND key = ${input.key}`.pipe(
        Effect.orDie,
      );
    });

    const safeReload = reload().pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logError("The automations reload failed", cause),
      ),
    );

    yield* safeReload;

    yield* Effect.sleep(reloadEvery).pipe(
      Effect.andThen(safeReload),
      Effect.forever,
      Effect.forkScoped,
    );

    return Service.of({
      list,
      get,
      reload,
      validate,
      save,
      setEnabled,
      tryIt,
      state,
      states,
      setState,
      clearState,
    });
  }),
);
