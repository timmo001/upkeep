/**
 * Automations on its real `layerSql` over S1's `:memory:` store, the real
 * Log and Coordinators, a temporary wiki folder and a test clock: reload
 * loads valid files and lists broken ones, a file broken after it was valid
 * keeps its last valid definition, a removed file disappears, an import lands
 * off and his switch survives a reload, Try it and save go through the hooks
 * Runs and the Wiki fill in (stood in for here), and step state round-trips
 * by key and prefix without one automation's keys meeting another's.
 */
import { expect, test } from "bun:test";
import {
  AutomationNotFound,
  InvalidDefinition,
  SaveFailed,
  StateNotFound,
} from "@upkeep/api/automations/Schema";
import { Service } from "@upkeep/api/automations/Service";
import {
  AutomationId,
  CoordinatorId,
  RepoSlug,
  WikiPath,
} from "@upkeep/api/ids";
import { Service as Log } from "@upkeep/api/log/Service";
import { GateDecision } from "@upkeep/api/runs/Schema";
import type { Queued } from "@upkeep/api/runs/Schema";
import {
  Cause,
  DateTime,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Ref,
  type Scope,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { ServerConfig } from "../store/Config.ts";
import { AutomationHooks } from "./Hooks.ts";
import { definitionText, layer, put, remove, start } from "./testing.ts";

const id = (value: string) => AutomationId.make(value);
const path = (name: string) => WikiPath.make(`automations/${name}.md`);

const day = 24 * 60 * 60 * 1000;

const queued: Queued = { decision: GateDecision.cases.Queued.make({}) };

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

const run = <A, E>(
  effect: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof layer>>,
) => Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(layer)));

const notableTexts = Effect.gen(function* () {
  const log = yield* Log;
  const page = yield* log.read({ notableOnly: true, limit: 200 });

  return page.entries.map((entry) => entry.text);
});

/** Waits in real time, since the test clock only moves when told to. */
const realMillis = (millis: number) =>
  Effect.promise(() => new Promise((resolve) => setTimeout(resolve, millis)));

test("reload loads valid files, lists the broken ones, and ignores what isn't an automation file", async () => {
  await run(
    Effect.gen(function* () {
      const automations = yield* Service;
      const fs = yield* FileSystem.FileSystem;
      const { wikiDir } = yield* ServerConfig;

      yield* put("labels", definitionText({ id: "labels", title: "Labels" }));
      yield* put("broken", "No front matter here.");
      yield* put("elsewhere", definitionText({ id: "other" }));

      yield* put(
        "nobody",
        definitionText({ id: "nobody", coordinator: "nobody" }),
      );

      yield* fs.writeFileString(`${wikiDir}/automations/notes.txt`, "x");

      const reloaded = yield* automations.reload();

      expect(reloaded.loaded).toBe(1);
      expect(reloaded.invalid.map((each) => each.path)).toEqual([
        path("broken"),
        path("elsewhere"),
        path("nobody"),
      ]);

      expect(
        reloaded.invalid.map((each) => each.issues.map((issue) => issue.path)),
      ).toEqual([[""], ["id"], ["coordinator"]]);

      const all = yield* automations.list({});

      expect(all.map((each) => each.definition.id)).toEqual([id("labels")]);

      const labels = yield* automations.get({ automation: id("labels") });

      expect(labels.path).toBe(path("labels"));
      expect(labels.enabled).toBe(true);
      expect(labels.spec).toMatch(/^[0-9a-f]{64}$/);

      const missing = yield* Effect.flip(
        automations.get({ automation: id("broken") }),
      );

      expect(missing).toEqual(
        new AutomationNotFound({ automation: id("broken") }),
      );

      const texts = yield* notableTexts;

      expect(
        texts.filter((text) => text.includes("doesn't parse")),
      ).toHaveLength(3);
    }),
  );
});

test("a by-repo definition loads without a coordinator lookup, and list filters by the definition's own", async () => {
  await run(
    Effect.gen(function* () {
      const automations = yield* Service;

      yield* put("ci", definitionText({ id: "ci", coordinator: "by-repo" }));
      yield* put("labels", definitionText({ id: "labels" }));
      yield* automations.reload();

      const routed = yield* automations.list({ coordinator: "by-repo" });

      const owned = yield* automations.list({
        coordinator: CoordinatorId.make("upkeep"),
      });

      expect(routed.map((each) => each.definition.id)).toEqual([id("ci")]);
      expect(owned.map((each) => each.definition.id)).toEqual([id("labels")]);
    }),
  );
});

test("a file broken after it was valid keeps its last valid definition, and is reported once", async () => {
  await run(
    Effect.gen(function* () {
      const automations = yield* Service;
      const good = definitionText({ id: "labels", title: "Labels" });

      yield* put("labels", good);
      yield* automations.reload();

      const before = yield* automations.get({ automation: id("labels") });

      yield* put("labels", good.replace("  - noop: {}", "  - frobnicate: {}"));

      const first = yield* automations.reload();
      const second = yield* automations.reload();

      expect(first.loaded).toBe(0);
      expect(first.invalid.map((each) => each.path)).toEqual([path("labels")]);
      expect(second.invalid).toEqual(first.invalid);

      const kept = yield* automations.get({ automation: id("labels") });

      expect(kept).toEqual(before);

      expect(
        (yield* notableTexts).filter((text) => text.includes("doesn't parse")),
      ).toHaveLength(1);

      const fixed = good.replace("A test automation", "Changed");

      yield* put("labels", fixed);

      const third = yield* automations.reload();
      const changed = yield* automations.get({ automation: id("labels") });

      expect(third).toEqual({ loaded: 1, invalid: [] });
      expect(changed.definition.description).toBe("Changed");
      expect(changed.spec).not.toBe(before.spec);
    }),
  );
});

test("a removed file disappears with its switch, and its step state is kept for 30 days", async () => {
  await run(
    Effect.gen(function* () {
      const automations = yield* Service;
      const text = definitionText({ id: "labels", title: "Labels" });

      yield* put("labels", text);
      yield* automations.reload();
      yield* automations.setEnabled({
        automation: id("labels"),
        enabled: false,
      });

      yield* automations.setState({
        automation: id("labels"),
        key: "cursor/labels/timmo001/upkeep",
        value: decodeJson({ at: 3 }),
      });

      yield* remove("labels");

      expect(yield* automations.reload()).toEqual({ loaded: 0, invalid: [] });
      expect(yield* automations.list({})).toEqual([]);

      expect(yield* notableTexts).toContain("Labels is gone from the wiki");

      yield* put("labels", text);
      yield* automations.reload();

      const back = yield* automations.get({ automation: id("labels") });

      expect(back.enabled).toBe(true);

      expect(
        (yield* automations.states({ automation: id("labels") })).map(
          (each) => each.key,
        ),
      ).toEqual(["cursor/labels/timmo001/upkeep"]);

      // Aged by `at` rather than the clock: moving the test clock a month
      // wakes the layer's ten-minute reload thousands of times
      for (const age of [29, 31])
        yield* automations.setState({
          automation: id("labels"),
          key: `cursor/labels/day-${age}`,
          value: decodeJson({ at: age }),
          at: DateTime.makeUnsafe(start - age * day),
        });

      const keys = Effect.map(
        automations.states({ automation: id("labels") }),
        (all) => all.map((each) => each.key),
      );

      yield* automations.reload();

      expect(yield* keys).toEqual([
        "cursor/labels/day-29",
        "cursor/labels/day-31",
        "cursor/labels/timmo001/upkeep",
      ]);

      yield* remove("labels");
      yield* automations.reload();

      expect(yield* keys).toEqual([
        "cursor/labels/day-29",
        "cursor/labels/timmo001/upkeep",
      ]);
    }),
  );
});

test("an import lands off and turns on with setEnabled, and his switch survives a reload and an edit", async () => {
  await run(
    Effect.gen(function* () {
      const automations = yield* Service;

      yield* put(
        "grok",
        definitionText({ id: "grok", title: "Grok", source: "grok-build" }),
      );

      yield* put("labels", definitionText({ id: "labels", title: "Labels" }));
      yield* automations.reload();

      const imported = yield* automations.get({ automation: id("grok") });

      expect(imported.definition.enabled).toBe(true);
      expect(imported.enabled).toBe(false);

      expect(
        (yield* automations.list({ enabled: false })).map(
          (each) => each.definition.id,
        ),
      ).toEqual([id("grok")]);

      const on = yield* automations.setEnabled({
        automation: id("grok"),
        enabled: true,
      });

      expect(on.enabled).toBe(true);

      yield* automations.setEnabled({
        automation: id("labels"),
        enabled: false,
      });

      yield* put(
        "labels",
        definitionText({
          id: "labels",
          title: "Labels",
          enabled: true,
        }).replace("A test automation", "Edited"),
      );

      yield* automations.reload();

      const states = yield* automations.list({});

      expect(states.map((each) => [each.definition.id, each.enabled])).toEqual([
        [id("grok"), true],
        [id("labels"), false],
      ]);

      expect(yield* notableTexts).toEqual(
        expect.arrayContaining(["Turned Grok on", "Turned Labels off"]),
      );

      const unknown = yield* Effect.flip(
        automations.setEnabled({ automation: id("nope"), enabled: true }),
      );

      expect(unknown._tag).toBe("AutomationNotFound");
    }),
  );
});

test("tryIt calls the registered hook, an unknown automation never reaches it, and times come from Runs", async () => {
  await run(
    Effect.gen(function* () {
      const automations = yield* Service;
      const hooks = yield* AutomationHooks;
      const calls = yield* Ref.make<ReadonlyArray<string>>([]);

      yield* put("labels", definitionText({ id: "labels" }));
      yield* automations.reload();

      const before = yield* Effect.exit(
        automations.tryIt({ automation: id("labels") }),
      );

      expect(Exit.isFailure(before) && Cause.hasDies(before.cause)).toBe(true);

      const last = DateTime.makeUnsafe("2026-12-18T09:00:00.000Z");
      const next = DateTime.makeUnsafe("2026-12-19T09:00:00.000Z");

      yield* hooks.registerRuns({
        tryIt: (input) =>
          Ref.update(calls, (all) => [
            ...all,
            `${input.automation}:${input.repo ?? ""}`,
          ]).pipe(Effect.as(queued)),
        times: (automation) =>
          Effect.succeed(
            automation === "labels" ? { lastRun: last, nextRun: next } : {},
          ),
        reevaluate: () => Effect.void,
      });

      expect(
        yield* automations.tryIt({
          automation: id("labels"),
          repo: RepoSlug.make("timmo001/upkeep"),
        }),
      ).toEqual(queued);

      const unknown = yield* Effect.flip(
        automations.tryIt({ automation: id("nope") }),
      );

      expect(unknown._tag).toBe("AutomationNotFound");
      expect(yield* Ref.get(calls)).toEqual(["labels:timmo001/upkeep"]);

      const labels = yield* automations.get({ automation: id("labels") });

      expect(labels.lastRun).toEqual(last);
      expect(labels.nextRun).toEqual(next);
    }),
  );
});

test("save of an invalid file writes nothing; of a valid one it calls the wiki's write, reloads and logs", async () => {
  await run(
    Effect.gen(function* () {
      const automations = yield* Service;
      const hooks = yield* AutomationHooks;
      const writes = yield* Ref.make<ReadonlyArray<string>>([]);
      const text = definitionText({ id: "labels", title: "Labels" });

      const unregistered = yield* Effect.flip(
        automations.save({ path: path("labels"), text }),
      );

      expect(unregistered).toEqual(
        new SaveFailed({
          path: path("labels"),
          message: "The wiki isn't running",
        }),
      );

      const services = yield* Effect.context<
        FileSystem.FileSystem | ServerConfig
      >();

      yield* hooks.registerWiki({
        write: (input) =>
          Ref.update(writes, (all) => [...all, input.path]).pipe(
            Effect.andThen(
              put(input.path.replace(/^automations\/|\.md$/g, ""), input.text),
            ),
            Effect.provideContext(services),
          ),
      });

      const invalid = yield* Effect.flip(
        automations.save({
          path: path("labels"),
          text: text.replace("  - noop: {}", "  - frobnicate: {}"),
        }),
      );

      expect(invalid).toBeInstanceOf(InvalidDefinition);

      expect(
        invalid instanceof InvalidDefinition
          ? invalid.issues.map((each) => each.path)
          : [],
      ).toEqual(["steps.0"]);

      const outside = yield* Effect.flip(
        automations.save({ path: WikiPath.make("pages/labels.md"), text }),
      );

      expect(outside).toBeInstanceOf(InvalidDefinition);
      expect(yield* Ref.get(writes)).toEqual([]);
      expect(yield* automations.list({})).toEqual([]);

      const saved = yield* automations.save({ path: path("labels"), text });

      expect(saved.definition.id).toBe(id("labels"));
      expect(yield* Ref.get(writes)).toEqual([path("labels")]);
      expect((yield* automations.list({})).map((each) => each.path)).toEqual([
        path("labels"),
      ]);

      expect(yield* notableTexts).toContain("Saved Labels");

      yield* hooks.registerWiki({
        write: (input) =>
          Effect.fail(
            new SaveFailed({ path: input.path, message: "The landing failed" }),
          ),
      });

      const failed = yield* Effect.flip(
        automations.save({
          path: path("labels"),
          text: text.replace("A test automation", "Changed"),
        }),
      );

      expect(failed.message).toBe("The landing failed");

      const unchanged = yield* automations.get({ automation: id("labels") });

      expect(unchanged.definition.description).toBe("A test automation");
    }),
  );
});

test("a save asks Runs to decide the automation's deferred runs again, once it has landed", async () => {
  const calls = await run(
    Effect.gen(function* () {
      const automations = yield* Service;
      const hooks = yield* AutomationHooks;
      const asked = yield* Ref.make<ReadonlyArray<string>>([]);

      const services = yield* Effect.context<
        FileSystem.FileSystem | ServerConfig
      >();

      yield* hooks.registerRuns({
        tryIt: () => Effect.die("not used"),
        times: () => Effect.succeed({}),
        reevaluate: (automation) =>
          Ref.update(asked, (all) => [...all, automation]),
      });

      yield* hooks.registerWiki({
        write: (input) =>
          put(input.path.replace(/^automations\/|\.md$/g, ""), input.text).pipe(
            Effect.provideContext(services),
          ),
      });

      yield* Effect.flip(
        automations.save({
          path: path("labels"),
          text: definitionText({ id: "labels" }).replace(
            "  - noop: {}",
            "  - frobnicate: {}",
          ),
        }),
      );

      const before = yield* Ref.get(asked);

      yield* automations.save({
        path: path("labels"),
        text: definitionText({ id: "labels", title: "Labels" }),
      });

      return { before, after: yield* Ref.get(asked) };
    }),
  );

  expect(calls.before).toEqual([]);
  expect(calls.after).toEqual([id("labels")]);
});

test("a reload asks Runs to decide again the automations whose file is new or changed, and no others", async () => {
  const calls = await run(
    Effect.gen(function* () {
      const automations = yield* Service;
      const hooks = yield* AutomationHooks;
      const asked = yield* Ref.make<ReadonlyArray<string>>([]);

      yield* hooks.registerRuns({
        tryIt: () => Effect.die("not used"),
        times: () => Effect.succeed({}),
        reevaluate: (automation) =>
          Ref.update(asked, (all) => [...all, automation]),
      });

      yield* put("labels", definitionText({ id: "labels" }));
      yield* put("deps", definitionText({ id: "deps" }));
      yield* automations.reload();

      const first = yield* Ref.getAndSet(asked, []);

      yield* automations.reload();

      const unchanged = yield* Ref.getAndSet(asked, []);

      yield* put("labels", definitionText({ id: "labels", title: "Labels" }));
      yield* automations.reload();

      return { first, unchanged, changed: yield* Ref.get(asked) };
    }),
  );

  expect([...calls.first].sort()).toEqual([id("deps"), id("labels")]);
  expect(calls.unchanged).toEqual([]);
  expect(calls.changed).toEqual([id("labels")]);
});

test("step state round-trips by key and prefix, and two automations' keys never collide", async () => {
  await run(
    Effect.gen(function* () {
      const automations = yield* Service;

      yield* put("labels", definitionText({ id: "labels" }));
      yield* put("deps", definitionText({ id: "deps" }));
      yield* automations.reload();

      const keys = [
        "cursor/deps/timmo001/upkeep",
        "cursor/deps/timmo001/skills",
        "release-review/timmo001/upkeep@1.0.0",
        "source/timmo001/upkeep",
      ];

      for (const key of keys) {
        yield* automations.setState({
          automation: id("labels"),
          key,
          value: decodeJson({ key }),
        });
      }

      yield* automations.setState({
        automation: id("deps"),
        key: "source/timmo001/upkeep",
        value: decodeJson(["other"]),
      });

      const ours = yield* automations.state({
        automation: id("labels"),
        key: "source/timmo001/upkeep",
      });

      expect(ours.value).toEqual({ key: "source/timmo001/upkeep" });

      const theirs = yield* automations.state({
        automation: id("deps"),
        key: "source/timmo001/upkeep",
      });

      expect(theirs.value).toEqual(["other"]);

      expect(
        (yield* automations.states({
          automation: id("labels"),
          prefix: "cursor/deps/",
        })).map((each) => each.key),
      ).toEqual(["cursor/deps/timmo001/skills", "cursor/deps/timmo001/upkeep"]);

      expect(
        yield* automations.states({ automation: id("labels") }),
      ).toHaveLength(4);

      expect(
        yield* automations.states({ automation: id("deps") }),
      ).toHaveLength(1);

      yield* automations.clearState({
        automation: id("labels"),
        key: "source/timmo001/upkeep",
      });

      yield* automations.clearState({
        automation: id("labels"),
        key: "source/timmo001/upkeep",
      });

      const gone = yield* Effect.flip(
        automations.state({
          automation: id("labels"),
          key: "source/timmo001/upkeep",
        }),
      );

      expect(gone).toEqual(
        new StateNotFound({
          automation: id("labels"),
          key: "source/timmo001/upkeep",
        }),
      );

      expect(
        (yield* automations.state({
          automation: id("deps"),
          key: "source/timmo001/upkeep",
        })).value,
      ).toEqual(["other"]);

      const unknown = yield* Effect.flip(
        automations.setState({
          automation: id("nope"),
          key: "cursor/x",
          value: decodeJson(1),
        }),
      );

      expect(unknown._tag).toBe("AutomationNotFound");
    }),
  );
});

test("setState stamps now, keeps an import's own time, and the same value again only moves updatedAt", async () => {
  await run(
    Effect.gen(function* () {
      const automations = yield* Service;

      yield* put("labels", definitionText({ id: "labels" }));
      yield* automations.reload();

      const first = yield* automations.setState({
        automation: id("labels"),
        key: "cursor/a",
        value: decodeJson(null),
      });

      expect(DateTime.toEpochMillis(first.updatedAt)).toBe(start);

      yield* TestClock.adjust("5 minutes");

      const again = yield* automations.setState({
        automation: id("labels"),
        key: "cursor/a",
        value: decodeJson(null),
      });

      expect(again.value).toBe(null);
      expect(DateTime.toEpochMillis(again.updatedAt)).toBe(start + 5 * 60_000);

      const imported = yield* automations.setState({
        automation: id("labels"),
        key: "cursor/b",
        value: decodeJson({ n: 1 }),
        at: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      });

      expect(DateTime.formatIso(imported.updatedAt)).toBe(
        "2026-01-01T00:00:00.000Z",
      );

      const read = yield* automations.state({
        automation: id("labels"),
        key: "cursor/b",
      });

      expect(read).toEqual(imported);
      expect(
        yield* automations.states({ automation: id("labels") }),
      ).toHaveLength(2);
    }),
  );
});

test("the layer reloads every ten minutes, and an unreadable wiki folder changes nothing", async () => {
  await run(
    Effect.gen(function* () {
      const automations = yield* Service;
      const fs = yield* FileSystem.FileSystem;
      const { wikiDir } = yield* ServerConfig;

      yield* put("labels", definitionText({ id: "labels" }));

      expect(yield* automations.list({})).toEqual([]);

      yield* TestClock.adjust("10 minutes");

      for (let tries = 0; tries < 100; tries++) {
        if ((yield* automations.list({})).length > 0) break;

        yield* realMillis(10);
      }

      expect(
        (yield* automations.list({})).map((each) => each.definition.id),
      ).toEqual([id("labels")]);

      yield* fs.remove(`${wikiDir}/automations`, { recursive: true });

      expect(yield* automations.reload()).toEqual({ loaded: 1, invalid: [] });
      expect(yield* automations.list({})).toHaveLength(1);
    }),
  );
});
