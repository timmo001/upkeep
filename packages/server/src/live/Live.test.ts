/**
 * Live on its real layer over Sessions, Runs, Checks and Coordinators, on the
 * same stand-in worker and test clock as Sessions' tests: a subscriber's
 * snapshot followed by its changes, in order, is the later snapshot as runs,
 * sessions and checks come and go; nothing is sent while nothing changes;
 * `explain` walks a three-deep chain; and the filters, keys and reasons are
 * what the spec says.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction, anti-slop-effect/no-manual-tag-comparison -- the tests spell firings as plain data and read items and replies by tag */
import { expect, test } from "bun:test";
import { Ran } from "@upkeep/api/checks/Schema";
import * as Checks from "@upkeep/api/checks/Service";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as Held from "@upkeep/api/held/Service";
import {
  CheckId,
  AutomationId,
  CoordinatorId,
  MachineId,
  RepoSlug,
  type SessionId,
  Sha,
} from "@upkeep/api/ids";
import type { LiveChange, LiveFilter, LiveItem } from "@upkeep/api/live/Schema";
import * as Live from "@upkeep/api/live/Service";
import { Fired } from "@upkeep/api/runs/Schema";
import * as Runs from "@upkeep/api/runs/Service";
import * as Work from "@upkeep/api/work/Service";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import type { StartSpec } from "@upkeep/api/sessions/Schema";
import { DateTime, Effect, Layer, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";
import { Fixture as RunsFixture, definitionOf } from "../runs/testing.ts";
import { layer as liveLayer } from "./Live.ts";
import { Fixture, layer } from "../sessions/testing.ts";

const services = liveLayer.pipe(Layer.provideMerge(layer()));

type Services = Layer.Success<typeof services>;

const run = <A, E>(body: Effect.Effect<A, E, Services>) =>
  Effect.runPromise(body.pipe(Effect.provide(services)));

const upkeep = CoordinatorId.make("upkeep");
const repo = RepoSlug.make("timmo001/upkeep");

const settle = Effect.gen(function* () {
  yield* TestClock.adjust("1 second");

  for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
});

const keyOf = (item: LiveItem) => {
  switch (item._tag) {
    case "Session":
      return `session:${item.session}`;
    case "Run":
      return `run:${item.run}`;
    case "Check":
      return `check:${item.check}`;
  }
};

const byKey = (items: Iterable<LiveItem>) =>
  [...items].toSorted((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1));

const applied = (
  start: ReadonlyArray<LiveItem>,
  changes: ReadonlyArray<LiveChange>,
) => {
  const items = new Map(start.map((item) => [keyOf(item), item]));

  for (const change of changes) {
    if (change._tag === "Upsert") items.set(keyOf(change.item), change.item);
    else items.delete(change.key);
  }

  return byKey(items.values());
};

const spec = (fields: Partial<StartSpec> = {}): StartSpec => ({
  title: "Worker",
  role: "builder",
  why: "To fix the flaky tests",
  prompt: "go",
  ...fields,
});

const startCheck = (key: string, session: SessionId) =>
  Checks.Service.use((checks) =>
    checks.start({
      key,
      repo,
      commit: Sha.make("a".repeat(40)),
      name: "mise run test",
      kind: "test",
      speed: "full",
      inputs: "lock-1",
      ran: Ran.cases.Session.make({ session }),
    }),
  );

const queued = Effect.gen(function* () {
  const fixture = yield* RunsFixture;
  const runs = yield* Runs.Service;

  yield* fixture.put(definitionOf());

  const result = yield* runs.queue({
    automation: AutomationId.make("noop"),
    fired: Fired.cases.ByHand.make({ by: "cli" }),
  });

  if (result.run === undefined) return yield* Effect.die("not queued");

  return result.run;
});

const watch = (filter: LiveFilter) =>
  Effect.gen(function* () {
    const live = yield* Live.Service;
    const seen = yield* Ref.make<ReadonlyArray<LiveChange>>([]);

    yield* Effect.forkChild(
      live
        .changes(filter)
        .pipe(
          Stream.runForEach((change) =>
            Ref.update(seen, (all) => [...all, change]),
          ),
        ),
    );

    yield* settle;

    return seen;
  });

test("a snapshot followed by its changes is the later snapshot as sessions, runs and checks come and go", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* Fixture;
      const live = yield* Live.Service;
      const sessions = yield* Sessions;
      const runs = yield* Runs.Service;
      const checks = yield* Checks.Service;

      yield* fixture.connect("alpha");

      const first = yield* sessions.start(spec());
      const lasting = yield* queued;

      const before = yield* live.snapshot({});
      const seen = yield* watch({});

      const child = yield* sessions.start(
        spec({ title: "Child", parent: first.id }),
      );

      yield* sessions.observe({
        session: first.id,
        state: "waiting",
        until: "his reply",
      });
      yield* sessions.observe({ session: first.id, state: "running" });

      const check = yield* startCheck("check-1", first.id);

      yield* settle;

      const middle = yield* live.snapshot({});

      yield* checks.finish({ check: check.id, passed: true, summary: "ok" });
      yield* sessions.end({ session: child.id });
      yield* runs.cancel({ run: lasting.id });
      yield* queued;
      yield* settle;

      const after = yield* live.snapshot({});

      return {
        before,
        middle,
        after,
        changes: yield* Ref.get(seen),
        first,
        child,
        check,
      };
    }),
  );

  expect(result.before.map(keyOf)).toHaveLength(2);
  expect(byKey(result.after)).toEqual(applied(result.before, result.changes));

  const middleKeys = result.middle.map(keyOf);

  expect(middleKeys).toContain(`session:${result.child.id}`);
  expect(middleKeys).toContain(`check:${result.check.id}`);
  expect(result.after.map(keyOf)).not.toContain(`check:${result.check.id}`);
  expect(result.after.map(keyOf)).not.toContain(`session:${result.child.id}`);
  expect(result.changes.some((change) => change._tag === "Remove")).toBe(true);
});

test("each item says why it's there, and the filters keep only a coordinator's", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* Fixture;
      const live = yield* Live.Service;
      const sessions = yield* Sessions;

      yield* fixture.connect("alpha");

      const mine = yield* sessions.start(
        spec({ coordinator: upkeep, role: "coordinator" }),
      );

      const nobody = yield* sessions.start(spec({ title: "Nobody's" }));
      const waiting = yield* queued;

      yield* startCheck("check-2", mine.id);

      return {
        mine,
        nobody,
        waiting,
        all: yield* live.snapshot({}),
        upkeepOnly: yield* live.snapshot({ coordinator: upkeep }),
        generalOnly: yield* live.snapshot({
          coordinator: CoordinatorId.make("general"),
        }),
      };
    }),
  );

  const session = result.all.find(
    (item) => item._tag === "Session" && item.session === result.mine.id,
  );

  const lane = result.all.find((item) => item._tag === "Run");
  const check = result.all.find((item) => item._tag === "Check");

  expect(session).toMatchObject({
    _tag: "Session",
    coordinator: upkeep,
    why: "To fix the flaky tests",
    role: "coordinator",
    state: "running",
  });
  expect(lane).toMatchObject({
    _tag: "Run",
    coordinator: upkeep,
    why: "Noop: Started by hand from the cli",
    until: "Waiting for a free lane",
    automation: "noop",
  });
  expect(check).toMatchObject({
    _tag: "Check",
    coordinator: upkeep,
    repo,
    name: "mise run test",
  });

  expect(result.upkeepOnly.map(keyOf)).toEqual(
    byKey(result.all.filter((item) => item.coordinator === upkeep)).map(keyOf),
  );
  expect(result.generalOnly.map(keyOf)).toEqual([
    `session:${result.nobody.id}`,
  ]);
});

test("a run queued for one machine says what it waits for that machine to do, anew as the machine changes", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* Fixture;
      const live = yield* Live.Service;
      const runs = yield* Runs.Service;

      yield* (yield* RunsFixture).put(definitionOf());

      const queue = (fired: Fired) =>
        runs
          .queue({
            automation: AutomationId.make("noop"),
            fired,
            machine: MachineId.make("alpha"),
          })
          .pipe(Effect.map((queued) => queued.run?.id));

      yield* fixture.connect("alpha");
      yield* fixture.report("alpha", { name: "Laptop" });

      const scheduled = yield* queue(
        Fired.cases.Schedule.make({
          cron: "0 * * * *",
          due: DateTime.makeUnsafe(0),
        }),
      );

      const mine = yield* queue(Fired.cases.ByHand.make({ by: "cli" }));
      const seen = yield* watch({});

      const texts = Effect.gen(function* () {
        yield* settle;

        const items = yield* live.snapshot({});

        return [scheduled, mine].map((id) => {
          const item = items.find((each) => keyOf(each) === `run:${id}`);

          return item?._tag === "Run" ? item.until : undefined;
        });
      });

      const calm = yield* texts;

      yield* fixture.report("alpha", { name: "Laptop", hold: "battery" });

      const battery = yield* texts;

      yield* fixture.report("alpha", { name: "Laptop", hold: "fullscreen" });

      const fullscreen = yield* texts;

      yield* fixture.disconnect("alpha");

      const away = yield* texts;

      yield* fixture.connect("alpha");
      yield* fixture.report("alpha", { name: "Laptop", hold: "battery" });
      yield* settle;

      const before = (yield* Ref.get(seen)).length;

      yield* fixture.report("alpha", { name: "Laptop" });
      yield* settle;

      return {
        calm,
        battery,
        fullscreen,
        away,
        pluggedIn: (yield* Ref.get(seen)).slice(before),
      };
    }),
  );

  const lane = "Waiting for a free lane";
  const on = "Waiting for Laptop to come on";

  expect(result.calm).toEqual([lane, lane]);
  expect(result.battery).toEqual(["Waiting for Laptop to be plugged in", lane]);
  expect(result.fullscreen).toEqual([
    "Waiting for Laptop's full-screen app to close",
    lane,
  ]);
  expect(result.away).toEqual([on, on]);
  expect(result.pluggedIn).toMatchObject([
    { _tag: "Upsert", item: { _tag: "Run", until: lane } },
  ]);
});

test("nothing is sent while nothing changes", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* Fixture;
      const live = yield* Live.Service;
      const sessions = yield* Sessions;

      yield* fixture.connect("alpha");

      const worker = yield* sessions.start(spec());
      const seen = yield* watch({});

      yield* settle;
      yield* TestClock.adjust("5 minutes");

      const quiet = yield* Ref.get(seen);

      yield* sessions.observe({ session: worker.id, state: "running" });
      yield* sessions.observe({ session: worker.id, state: "running" });
      yield* settle;

      const same = yield* Ref.get(seen);

      yield* sessions.observe({ session: worker.id, state: "idle" });
      yield* settle;

      return { quiet, same, changed: yield* Ref.get(seen), live };
    }),
  );

  expect(result.quiet).toEqual([]);
  expect(result.same).toEqual([]);
  expect(result.changed).toHaveLength(1);
  expect(result.changed[0]).toMatchObject({
    _tag: "Upsert",
    item: { _tag: "Session", state: "idle" },
  });
});

test("explain walks a three-deep chain, parents first and then the run, and a key not in the view is gone", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* Fixture;
      const live = yield* Live.Service;
      const sessions = yield* Sessions;

      yield* fixture.connect("alpha");

      const opened = yield* queued;
      const top = yield* sessions.start(spec({ title: "Top", run: opened.id }));

      const middle = yield* sessions.start(
        spec({ title: "Middle", parent: top.id }),
      );

      const bottom = yield* sessions.start(
        spec({ title: "Bottom", parent: middle.id }),
      );

      return {
        opened,
        top,
        middle,
        bottom,
        explained: yield* live.explain({ key: `session:${bottom.id}` }),
        run: yield* live.explain({ key: `run:${opened.id}` }),
        gone: yield* Effect.flip(live.explain({ key: "session:nope" })),
        checkGone: yield* Effect.flip(
          live.explain({ key: `check:${CheckId.make("chk_nope")}` }),
        ),
      };
    }),
  );

  expect(result.explained.item).toMatchObject({
    _tag: "Session",
    title: "Bottom",
  });
  expect(result.explained.chain.map(keyOf)).toEqual([
    `session:${result.middle.id}`,
    `session:${result.top.id}`,
    `run:${result.opened.id}`,
  ]);
  expect(result.run.chain).toEqual([]);
  expect(result.gone).toMatchObject({
    _tag: "LiveItemGone",
    key: "session:nope",
  });
  expect(result.checkGone).toMatchObject({ _tag: "LiveItemGone" });
});

test("a session assigned to another coordinator leaves the old one's stream and joins the new one's", async () => {
  const kestrel = CoordinatorId.make("kestrel");
  const general = CoordinatorId.make("general");

  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* Fixture;
      const held = yield* Held.Service;
      const sessions = yield* Sessions;

      yield* fixture.connect("alpha");

      const nobody = yield* sessions.start(spec({ title: "Nobody's" }));

      const fromGeneral = yield* watch({ coordinator: general });
      const toKestrel = yield* watch({ coordinator: kestrel });

      const [unowned] = yield* held.list({
        kinds: ["unowned-session"],
        states: ["open"],
        area: "all",
      });

      if (unowned === undefined) return yield* Effect.die("no unowned item");

      yield* held.answer({
        held: unowned.id,
        choice: "kestrel",
        from: "dashboard",
      });
      yield* settle;

      return {
        nobody,
        fromGeneral: yield* Ref.get(fromGeneral),
        toKestrel: yield* Ref.get(toKestrel),
      };
    }),
  );

  expect(result.fromGeneral).toEqual([
    { _tag: "Remove", key: `session:${result.nobody.id}` },
  ]);
  expect(result.toKestrel).toHaveLength(1);
  expect(result.toKestrel[0]).toMatchObject({
    _tag: "Upsert",
    item: {
      _tag: "Session",
      session: result.nobody.id,
      coordinator: kestrel,
    },
  });
});

test("a check and a run carry the work of the session behind them, so a work's snapshot holds them", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* Fixture;
      const live = yield* Live.Service;
      const sessions = yield* Sessions;
      const runs = yield* Runs.Service;
      const works = yield* Work.Service;
      const runsFixture = yield* RunsFixture;

      yield* fixture.connect("alpha");

      const item = yield* works.create({
        kind: "task",
        title: "A task",
        stages: ["build"],
        coordinator: upkeep,
      });

      const owned = yield* sessions.start(spec({ work: item.id }));
      const loose = yield* sessions.start(spec({ title: "Loose" }));

      yield* runsFixture.put(definitionOf());

      const queuedByHand = yield* runs.queue({
        automation: AutomationId.make("noop"),
        fired: Fired.cases.ByHand.make({ by: "session", session: owned.id }),
      });

      yield* startCheck("check-owned", owned.id);
      yield* startCheck("check-loose", loose.id);
      yield* settle;

      return {
        item,
        owned,
        queuedByHand,
        forWork: yield* live.snapshot({ work: item.id }),
      };
    }),
  );

  expect(result.queuedByHand.run).toBeDefined();
  expect(result.forWork.map((entry) => entry._tag).toSorted()).toEqual([
    "Check",
    "Run",
    "Session",
  ]);
  expect(result.forWork.every((entry) => entry.work === result.item.id)).toBe(
    true,
  );
});

test("a remit update re-routes a running check in the view, and a finished one isn't brought back", async () => {
  const kestrel = CoordinatorId.make("kestrel");

  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* Fixture;
      const live = yield* Live.Service;
      const sessions = yield* Sessions;
      const checks = yield* Checks.Service;
      const coordinators = yield* Coordinators.Service;

      yield* fixture.connect("alpha");

      const worker = yield* sessions.start(spec());
      const staying = yield* startCheck("check-stay", worker.id);
      const finished = yield* startCheck("check-done", worker.id);

      yield* settle;

      const before = yield* live.snapshot({});

      yield* checks.finish({ check: finished.id, passed: true, summary: "ok" });
      yield* settle;

      const owner = yield* coordinators.get({ coordinator: upkeep });

      yield* coordinators.update({
        coordinator: upkeep,
        remit: {
          ...owner.remit,
          repos: owner.remit.repos.filter((slug) => slug !== repo),
        },
      });

      const kestrelRemit = (yield* coordinators.get({ coordinator: kestrel }))
        .remit;

      yield* coordinators.update({
        coordinator: kestrel,
        remit: { ...kestrelRemit, repos: [...kestrelRemit.repos, repo] },
      });
      yield* settle;

      return {
        staying,
        finished,
        before,
        after: yield* live.snapshot({}),
      };
    }),
  );

  expect(result.before.map(keyOf)).toContain(`check:${result.finished.id}`);

  expect(result.after.map(keyOf)).not.toContain(`check:${result.finished.id}`);
  expect(
    result.after.find((item) => keyOf(item) === `check:${result.staying.id}`),
  ).toMatchObject({ _tag: "Check", coordinator: kestrel });
});
