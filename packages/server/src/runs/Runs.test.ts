/**
 * Runs on its real `layerSql` over S1's `:memory:` store, the real Log, Work,
 * Held, Coordinators, Infra and Automations, and stand-ins for the
 * Machines channel, on a test clock: a run's whole life from queue to finish,
 * what the gate does with it on the way in, leases that lapse, cancels,
 * parks, Upkeep events, the scheduler, the work-time calendar and `changes`.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction, anti-slop-effect/no-manual-tag-comparison -- the tests spell firings, steps and decisions as plain data and read replies by tag */
import { expect, test } from "bun:test";
import * as Automations from "@upkeep/api/automations/Service";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as Held from "@upkeep/api/held/Service";
import type { ReviewDetail } from "@upkeep/api/held/Schema";
import {
  AutomationId,
  CoordinatorId,
  InboxMessageId,
  InboxThreadId,
  MachineId,
  RepoSlug,
  RunId,
  SessionId,
  Sha,
} from "@upkeep/api/ids";
import * as Log from "@upkeep/api/log/Service";
import {
  parkReason,
  parkSubject,
  pushNowSubject,
  signatureOf,
  signatureSubject,
} from "@upkeep/api/runs/heal";
import type { Machine } from "@upkeep/api/machines/Schema";
import { Fired, type Finished, RunChange } from "@upkeep/api/runs/Schema";
import { Service } from "@upkeep/api/runs/Service";
import {
  DateTime,
  Duration,
  Effect,
  Fiber,
  Option,
  Ref,
  type Schema,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { AutomationHooks } from "../automations/Hooks.ts";
import { definitionOf, github } from "./fixtures.ts";
import {
  type ConnectOptions,
  Fixture,
  layer,
  type Options,
  start,
} from "./testing.ts";
import { WorkTimeCalendar } from "./WorkTimeCalendar.ts";

const run = <A, E>(
  body: Effect.Effect<
    A,
    E,
    | Service
    | Fixture
    | Log.Service
    | Coordinators.Service
    | Automations.Service
    | AutomationHooks
    | Held.Service
    | WorkTimeCalendar
    | SqlClient.SqlClient
  >,
  options?: Options,
) => Effect.runPromise(body.pipe(Effect.provide(layer(options))));

const noop = AutomationId.make("noop");
const alpha = MachineId.make("alpha");
const beta = MachineId.make("beta");
const gamma = MachineId.make("gamma");

const byHand = Fired.cases.ByHand.make({ by: "cli" });

const finished = (
  key: string,
  runId: RunId,
  machine: MachineId,
  fields: Partial<Finished> = {},
): Finished => ({
  key,
  run: runId,
  machine,
  result: "done",
  summary: "",
  steps: [],
  outputs: [],
  agent: false,
  ...fields,
});

const runLog = Effect.flatMap(Log.Service, (log) =>
  log.read({ kinds: ["run"], limit: 100 }),
);

const minutes = (value: number) => Duration.minutes(value);

test("a run is queued, claimed, progressed and finished, leaves the table, and its pushes mark its own echoes", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf());
      yield* fixture.connect("alpha");

      const queued = yield* runs.queue({ automation: noop, fired: byHand });

      yield* TestClock.adjust(1);

      const nudged = yield* fixture.nudges;
      const claimed = yield* runs.claim({ machine: alpha, lanes: 2 });
      const again = yield* runs.claim({ machine: alpha, lanes: 2 });
      const stranger = yield* runs.claim({ machine: beta, lanes: 2 });
      const claim = claimed[0];

      if (claim === undefined) throw new Error("nothing claimed");

      const running = yield* runs.progress({
        key: `${claim.id}:0`,
        run: claim.id,
        machine: alpha,
        step: 0,
      });

      const sha = "d".repeat(40);

      yield* runs.finish(
        finished("end", claim.id, alpha, {
          outputs: [
            {
              _tag: "Push",
              repo: RepoSlug.make("timmo001/upkeep"),
              branch: "main",
              sha: Sha.make(sha),
            },
          ],
        }),
      );

      const open = yield* runs.list({});

      const echo = yield* runs.queue({
        automation: noop,
        fired: github({ event: "push", sha, madeBy: claim.id }),
      });

      const rows = (yield* runLog).entries;

      return {
        queued,
        nudged,
        claimed,
        again,
        stranger,
        running,
        open,
        echo,
        rows,
        claim,
      };
    }),
  );

  expect(result.queued.decision._tag).toBe("Queued");
  expect(result.queued.run?.state).toBe("queued");
  expect(result.queued.run?.hold).toBe(false);
  expect(result.queued.run?.coordinator).toBe(CoordinatorId.make("upkeep"));
  expect(result.nudged).toEqual(["alpha"]);
  expect(result.claimed).toHaveLength(1);
  expect(result.claimed[0]?.state).toBe("leased");
  expect(result.claimed[0]?.lease?.attempt).toBe(1);
  expect(result.again.map((claimed) => claimed.id)).toEqual([result.claim.id]);
  expect(result.stranger).toEqual([]);
  expect(result.running.state).toBe("running");
  expect(result.running.step).toBe(0);
  expect(result.open).toEqual([]);
  expect(result.echo.decision).toEqual({ _tag: "Refused", reason: "own push" });

  const ended = result.rows.find((row) => row.run === result.claim.id);

  // The outputs ride on the end row, so daily-summary can read them from log.day
  expect(ended).toMatchObject({
    notable: true,
    level: "info",
    automation: "noop",
    data: {
      result: "done",
      merged: 0,
      agent: false,
      steps: 0,
      outputs: [
        {
          _tag: "Push",
          repo: "timmo001/upkeep",
          branch: "main",
          sha: "d".repeat(40),
        },
      ],
    },
  });
});

test("a repeated finish or progress key changes nothing, even after the run is gone", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf());
      yield* fixture.connect("alpha");

      yield* runs.queue({ automation: noop, fired: byHand });

      const [claim] = yield* runs.claim({ machine: alpha, lanes: 1 });

      if (claim === undefined) throw new Error("nothing claimed");

      const progress = {
        key: "p1",
        run: claim.id,
        machine: alpha,
        step: 0,
      };

      const first = yield* runs.progress(progress);

      yield* TestClock.adjust(minutes(1));

      const second = yield* runs.progress({ ...progress, step: 3 });

      yield* runs.finish(finished("f1", claim.id, alpha, { result: "failed" }));
      yield* runs.finish(finished("f1", claim.id, alpha, { result: "done" }));

      const late = yield* runs
        .finish(finished("f2", claim.id, alpha))
        .pipe(Effect.flip);

      const rows = (yield* runLog).entries.filter(
        (row) => row.run === claim.id,
      );

      return { first, second, late, rows };
    }),
  );

  expect(result.second.step).toBe(0);
  expect(result.second.startedAt).toEqual(result.first.startedAt);
  expect(result.late._tag).toBe("RunNotFound");
  expect(result.rows).toHaveLength(1);
  expect(result.rows[0]).toMatchObject({ level: "error", notable: true });
});

test("a report from a machine without the lease is refused, and an unknown run isn't found", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf());
      yield* fixture.connect("alpha");
      yield* fixture.connect("beta");

      yield* runs.queue({ automation: noop, fired: byHand });

      const [claim] = yield* runs.claim({ machine: alpha, lanes: 1 });

      if (claim === undefined) throw new Error("nothing claimed");

      return {
        heartbeat: yield* runs
          .heartbeat({ run: claim.id, machine: beta })
          .pipe(Effect.flip),
        progress: yield* runs
          .progress({ key: "k", run: claim.id, machine: beta, step: 0 })
          .pipe(Effect.flip),
        finish: yield* runs
          .finish(finished("k2", claim.id, beta))
          .pipe(Effect.flip),
        unknown: yield* runs
          .heartbeat({ run: RunId.make("run_missing"), machine: alpha })
          .pipe(Effect.flip),
        stillOurs: yield* runs.heartbeat({ run: claim.id, machine: alpha }),
      };
    }),
  );

  expect(result.heartbeat._tag).toBe("LeaseLost");
  expect(result.progress._tag).toBe("LeaseLost");
  expect(result.finish._tag).toBe("LeaseLost");
  expect(result.unknown._tag).toBe("RunNotFound");
  expect(result.stillOurs.lease?.machine).toBe(alpha);
});

test("a run waits for the machine placed to take it, and for one with the steps and a runner it needs", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf({ id: "placed", machine: "beta" }));

      yield* fixture.put(
        definitionOf({
          id: "agent",
          steps: [
            { _tag: "noop" },
            {
              _tag: "agent",
              role: "builder",
              prompt: "Do it",
              output: "answer",
            },
          ],
        }),
      );

      yield* fixture.connect("alpha", { runners: [] });
      yield* fixture.connect("beta", { steps: ["noop"] });

      yield* runs.queue({
        automation: AutomationId.make("placed"),
        fired: byHand,
      });

      yield* runs.queue({
        automation: AutomationId.make("agent"),
        fired: byHand,
      });

      return {
        alpha: yield* runs.claim({ machine: alpha, lanes: 5 }),
        beta: yield* runs.claim({ machine: beta, lanes: 5 }),
        none: yield* runs.claim({ machine: beta, lanes: 0 }),
      };
    }),
  );

  expect(result.alpha).toEqual([]);
  expect(result.beta.map((claimed) => claimed.automation)).toEqual([
    AutomationId.make("placed"),
  ]);
  expect(result.none).toEqual([]);
});

test("two firings for one repository's branches don't run at once: the second waits in the queue until the first ends, and another repository's isn't held back", async () => {
  const drift = AutomationId.make("drift-branches");

  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(
        definitionOf({
          id: "drift-branches",
          coalesce: "repo",
          triggers: [{ _tag: "GitHub", event: "push" }],
          steps: [{ _tag: "drift", parts: ["branches"] }],
        }),
      );

      yield* fixture.connect("alpha");
      yield* fixture.connect("beta");

      yield* runs.queue({
        automation: drift,
        fired: github({ repo: "timmo001/dotfiles", delivery: "one" }),
      });

      const first = yield* runs.claim({ machine: alpha, lanes: 2 });

      // Coalescing only merges into a run still waiting, so this queues beside the running one
      const second = yield* runs.queue({
        automation: drift,
        fired: github({ repo: "timmo001/dotfiles", delivery: "two" }),
      });

      yield* runs.queue({
        automation: drift,
        fired: github({ repo: "timmo001/upkeep", delivery: "three" }),
      });

      const meanwhile = yield* runs.claim({ machine: beta, lanes: 2 });
      const [started] = first;

      if (started === undefined) throw new Error("nothing claimed");

      yield* runs.finish(finished("end", started.id, alpha));

      const after = yield* runs.claim({ machine: alpha, lanes: 2 });

      return { first, second, meanwhile, after };
    }),
  );

  expect(result.first).toHaveLength(1);
  expect(result.second.decision._tag).toBe("Queued");
  expect(result.meanwhile.map((claimed) => claimed.bindings.repo)).toEqual([
    RepoSlug.make("timmo001/upkeep"),
  ]);
  expect(result.after.map((claimed) => claimed.bindings.repo)).toEqual([
    RepoSlug.make("timmo001/dotfiles"),
  ]);
});

test("two dependency updates of one repository take turns, and a sweep neither waits nor holds one up", async () => {
  const deps = AutomationId.make("dependencies");

  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(
        definitionOf({
          id: "dependencies",
          coalesce: "repo",
          triggers: [{ _tag: "GitHub", event: "push" }],
          steps: [{ _tag: "deps" }],
        }),
      );

      yield* fixture.connect("alpha");
      yield* fixture.connect("beta");

      // Not a push's firing, which would wait out its quiet hour while the
      // leases lapse
      const pushed = (repo: string, delivery: string) =>
        runs.queue({
          automation: deps,
          fired: github({ event: "workflow_run", repo, delivery }),
        });

      yield* pushed("timmo001/dotfiles", "one");

      const first = yield* runs.claim({ machine: alpha, lanes: 1 });

      yield* pushed("timmo001/dotfiles", "two");

      yield* runs.queue({
        automation: deps,
        fired: Fired.cases.Schedule.make({
          cron: "40 2 * * *",
          due: DateTime.makeUnsafe("2026-12-14T02:40:00.000Z"),
        }),
      });

      // Beside the dotfiles run: the sweep, but not the second dotfiles one
      const sweep = yield* runs.claim({ machine: beta, lanes: 4 });

      yield* pushed("timmo001/upkeep", "three");

      // Beside the sweep
      const other = yield* runs.claim({ machine: beta, lanes: 4 });
      const [started] = first;

      if (started === undefined) throw new Error("nothing claimed");

      yield* runs.finish(finished("end", started.id, alpha));

      const after = yield* runs.claim({ machine: alpha, lanes: 4 });

      return { first, sweep, other, after };
    }),
  );

  const repos = (claimed: typeof result.first) =>
    claimed.map((each) => each.bindings.repo);

  expect(result.first).toHaveLength(1);
  expect(repos(result.sweep)).toEqual([undefined]);
  // A repeated claim hands back the sweep this machine hasn't started
  expect(repos(result.other)).toEqual([
    undefined,
    RepoSlug.make("timmo001/upkeep"),
  ]);
  expect(repos(result.after)).toEqual([RepoSlug.make("timmo001/dotfiles")]);
});

test("each push puts a waiting dependency run off again, and the night's sweep takes its place", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(
        definitionOf({
          id: "dependencies",
          coalesce: "repo",
          triggers: [{ _tag: "GitHub", event: "push" }],
          steps: [{ _tag: "deps" }],
        }),
      );

      const deps = AutomationId.make("dependencies");

      const pushed = (delivery: string) =>
        runs.queue({ automation: deps, fired: github({ delivery }) });

      const first = yield* pushed("one");

      yield* TestClock.adjust(minutes(40));

      const again = yield* pushed("two");

      yield* TestClock.adjust(minutes(40));

      // Over an hour since the first push, but not since the last
      const quiet = yield* runs.list({ states: ["deferred"] });

      const sweep = yield* runs.queue({
        automation: deps,
        fired: Fired.cases.Schedule.make({
          cron: "40 2 * * *",
          due: DateTime.makeUnsafe("2026-12-14T02:40:00.000Z"),
        }),
      });

      const left = yield* runs.list({});

      return { first, again, quiet, sweep, left };
    }),
  );

  const waiting = result.first.run?.id;

  expect(waiting).toBeDefined();
  expect(result.again.run?.id).toBe(waiting);
  expect(result.quiet.map((each) => each.id)).toEqual(
    expect.arrayContaining([waiting]),
  );
  expect(result.quiet).toHaveLength(1);
  expect(result.left.map((each) => each.id)).toHaveLength(1);
  expect(result.left[0]?.id).toBe(result.sweep.run?.id);
});

test("a firing the gate defers waits until its time, then is queued and nudged", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf({ when: "overnight" }));
      yield* fixture.connect("alpha");

      const queued = yield* runs.queue({
        automation: noop,
        fired: github({ event: "push" }),
      });

      yield* TestClock.adjust(minutes(5));

      const early = yield* runs.claim({ machine: alpha, lanes: 1 });
      const waiting = yield* runs.list({ states: ["deferred"] });

      // 22:00 on the same day
      yield* TestClock.adjust(minutes(10 * 60));

      const late = yield* runs.claim({ machine: alpha, lanes: 1 });

      return { queued, early, waiting, late };
    }),
  );

  expect(result.queued.decision._tag).toBe("Deferred");
  expect(result.queued.run?.state).toBe("deferred");
  expect(result.early).toEqual([]);
  expect(result.waiting).toHaveLength(1);
  expect(result.late).toHaveLength(1);
});

test("a run queued inside its window and claimed after it closed waits for the next one, as one run with the others like it, apart from a by-hand one", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf({ when: "overnight" }));
      yield* fixture.connect("alpha");

      const scheduled = runs.queue({
        automation: noop,
        fired: Fired.cases.Schedule.make({
          cron: "40 2 * * *",
          due: DateTime.makeUnsafe("2026-12-14T02:40:00.000Z"),
        }),
      });

      const first = yield* scheduled;
      yield* scheduled;

      const byHand = yield* runs.queue({
        automation: noop,
        fired: Fired.cases.ByHand.make({ by: "cli" }),
      });

      // 08:30, in work time: the machine is back
      yield* TestClock.adjust(minutes(5 * 60 + 50));

      const morning = yield* runs.claim({ machine: alpha, lanes: 4 });
      const waiting = yield* runs.list({ states: ["deferred"] });

      // 22:00, when overnight next starts
      yield* TestClock.adjust(minutes(13 * 60 + 31));

      const night = yield* runs.claim({ machine: alpha, lanes: 4 });

      return { first, byHand, morning, waiting, night };
    }),
    { now: Date.parse("2026-12-14T02:40:00.000Z") },
  );

  expect(result.first.decision._tag).toBe("Queued");
  expect(result.morning).toMatchObject([{ id: result.byHand.run?.id }]);
  expect(result.waiting).toMatchObject([{ merged: 1 }]);
  expect(result.night.map((each): string | undefined => each.id)).toContain(
    result.waiting[0]?.id,
  );
});

test("Activity's waiting runs for different repositories are claimed as one, and only one works at a time unless started by hand", async () => {
  const activity = AutomationId.make("activity");

  const reading = (step: "noop" | "activity") =>
    definitionOf({
      id: "activity",
      title: "Activity",
      when: "work-time",
      coalesce: "repo",
      triggers: [{ _tag: "GitHub", event: "push" }, { _tag: "ByHand" }],
      steps: [{ _tag: step }],
    });

  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;
      const sql = yield* SqlClient.SqlClient;

      // Queued as steps that fold per repository, so each keeps the key it had
      // before Activity's runs folded into one
      yield* fixture.put(reading("noop"));
      yield* fixture.connect("alpha", { lanes: 4 });

      const waiting: Array<string> = [];

      for (const fired of [
        github(),
        github({ delivery: "delivery-2", repo: "timmo001/groundwork" }),
        Fired.cases.Schedule.make({
          cron: "0 * * * *",
          due: DateTime.makeUnsafe("2026-12-14T12:00:00.000Z"),
        }),
      ]) {
        const queued = yield* runs.queue({ automation: activity, fired });

        if (queued.run !== undefined) waiting.push(queued.run.id);

        yield* TestClock.adjust(1000);
      }

      yield* fixture.put(reading("activity"));

      const byHand = yield* runs.queue({
        automation: activity,
        fired: Fired.cases.ByHand.make({ by: "cli" }),
      });

      yield* sql`UPDATE runs SET (definition, steps) =
        (SELECT definition, steps FROM runs WHERE id = ${byHand.run?.id})`;

      const first = yield* runs.claim({ machine: alpha, lanes: 1 });
      const both = yield* runs.claim({ machine: alpha, lanes: 4 });
      const next = yield* runs.queue({ automation: activity, fired: github() });
      const held = yield* runs.claim({ machine: alpha, lanes: 4 });

      for (const each of held)
        yield* runs.finish(finished(each.id, each.id, alpha));

      const after = yield* runs.claim({ machine: alpha, lanes: 4 });

      return { waiting, byHand, first, both, next, held, after };
    }),
  );

  const ids = (claimed: ReadonlyArray<{ readonly id: string }>) =>
    claimed.map((each) => each.id);

  const byId = (queued: { readonly run?: { readonly id: string } }) =>
    String(queued.run?.id);

  expect(result.waiting).toHaveLength(3);
  expect(result.first).toMatchObject([{ merged: 2 }]);
  expect(ids(result.first)).toEqual(result.waiting.slice(0, 1));
  expect(ids(result.both)).toEqual([...ids(result.first), byId(result.byHand)]);
  expect(result.next.decision._tag).toBe("Queued");
  expect(ids(result.held)).toEqual(ids(result.both));
  expect(ids(result.after)).toEqual([byId(result.next)]);
});

const packages = "timmo001/packages";

const firstParty = (
  when: "overnight" | "work-time" | "any-time" = "overnight",
) =>
  definitionOf({
    id: "machine-alpha-first-party",
    title: "Machine alpha: first-party",
    coordinator: "machines",
    machine: "alpha",
    when,
    coalesce: "repo",
    triggers: [
      { _tag: "GitHub", event: "workflow_run", repos: [packages] },
      { _tag: "ByHand" },
    ],
    steps: [{ _tag: "machine-stages", stage: "first-party", machine: "alpha" }],
  });

const deferredNotes = Effect.map(runLog, (log) =>
  log.entries.filter((row) => row.text.includes("a pushed fix isn't live")),
);

const openFailures = Effect.flatMap(Held.Service, (held) =>
  held.list({ kinds: ["failure"], states: ["open"] }),
);

test("a deferred first-party update leaves one note on its coordinator, and a held failure when it waits over two hours, withdrawn once it's released", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(firstParty());
      yield* fixture.put(definitionOf({ when: "overnight" }));
      yield* fixture.connect("alpha");

      const queued = yield* runs.queue({
        automation: AutomationId.make("machine-alpha-first-party"),
        fired: github({ event: "workflow_run" }),
      });

      // Another firing merges into it: no second note
      yield* runs.queue({
        automation: AutomationId.make("machine-alpha-first-party"),
        fired: github({ event: "workflow_run" }),
      });

      // Any other deferred run says nothing of a fix
      yield* runs.queue({ automation: noop, fired: github({ event: "push" }) });

      const notes = yield* deferredNotes;
      const failures = yield* openFailures;

      // 22:00 on the same day
      yield* TestClock.adjust(minutes(10 * 60 + 1));

      const released = yield* openFailures;

      return { queued, notes, failures, released };
    }),
  );

  expect(result.queued.decision._tag).toBe("Deferred");
  expect(result.queued.run?.deferredUntil).toBeDefined();
  expect(result.notes).toHaveLength(1);
  expect(result.notes[0]?.coordinator).toBe(CoordinatorId.make("machines"));
  expect(result.notes[0]?.notable).toBe(true);
  expect(result.notes[0]?.text).toContain("22:00");
  expect(result.failures).toHaveLength(1);
  expect(result.failures[0]?.about.run).toBe(result.queued.run?.id);
  expect(result.failures[0]?.coordinator).toBe(CoordinatorId.make("machines"));
  expect(result.released).toEqual([]);
});

const answerDeferredFix = (choice: string) =>
  run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const held = yield* Held.Service;
      const fixture = yield* Fixture;

      yield* fixture.put(firstParty());
      yield* fixture.connect("alpha");

      const queued = yield* runs.queue({
        automation: AutomationId.make("machine-alpha-first-party"),
        fired: github({ event: "workflow_run" }),
      });

      const [failure] = yield* openFailures;

      if (queued.run === undefined || failure === undefined)
        throw new Error("nothing was deferred");

      const { id } = queued.run;

      // Start now is taken up by a follower of Held, so wait for what it does
      // to the run rather than for a time
      const freed = yield* runs.changes().pipe(
        Stream.filter(
          (change) =>
            RunChange.guards.Changed(change) &&
            change.run.id === id &&
            change.run.state === "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkChild,
      );

      yield* Effect.yieldNow;
      yield* held.answer({ held: failure.id, choice, from: "cli" });

      if (choice === "start-now") yield* Fiber.join(freed);
      else yield* TestClock.adjust(minutes(1));

      return {
        choices: failure.choices.map((each) => each.id),
        run: id,
        state: (yield* runs.get({ run: id })).state,
        // Still outside the overnight window it was deferred for
        claimed: (yield* runs.claim({ machine: alpha, lanes: 1 })).map(
          (each) => each.id,
        ),
      };
    }),
  );

test("Start now on a deferred fix's held failure puts its run in the queue, to be claimed outside its window", async () => {
  const result = await answerDeferredFix("start-now");

  expect(result.choices).toEqual(["start-now", "leave"]);
  expect(result.state).toBe("queued");
  expect(result.claimed).toEqual([result.run]);
});

test("Leave it on a deferred fix's held failure leaves its run deferred", async () => {
  expect((await answerDeferredFix("leave")).state).toBe("deferred");
});

const answerHeldPark = (choice: string) =>
  run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const held = yield* Held.Service;
      const repo = RepoSlug.make(packages);
      const other = RepoSlug.make("timmo001/other");
      const unrelated = RepoSlug.make("timmo001/unrelated");

      const text = (tool: string) =>
        `deps: spawn ${tool} ENOENT\nat /home/me/x.ts:12:3`;

      // Lets the listener on held changes start before anything is held
      yield* TestClock.adjust(minutes(1));

      yield* runs.park({
        repo,
        automation: noop,
        reason: parkReason("missing-tool", text("pnpm")),
      });

      yield* runs.park({
        repo: other,
        automation: noop,
        reason: parkReason("missing-tool", text("pnpm")),
      });

      yield* runs.park({
        repo: unrelated,
        automation: noop,
        reason: parkReason("missing-tool", text("cargo")),
      });

      const item = yield* held.hold({
        key: "park-held",
        kind: "failure",
        coordinator: CoordinatorId.make("upkeep"),
        title: "2 automations can't run: they need a tool",
        summary: "It needs a tool.",
        choices: [
          { id: "unpark-retry", label: "Retry now" },
          { id: "keep-parked", label: "Keep it parked" },
        ],
        about: {
          subject: parkSubject(
            signatureSubject({
              coordinator: "upkeep",
              cause: "missing-tool",
              signature: signatureOf(text("pnpm")),
            }),
          ),
        },
      });

      yield* held.answer({ held: item.id, choice, from: "cli" });
      yield* TestClock.adjust(minutes(1));

      return (yield* runs.parks()).map((park) => park.repo);
    }),
  );

test("Retry now on a held park lifts every park for the same error, and Keep it parked leaves them", async () => {
  expect(await answerHeldPark("unpark-retry")).toEqual([
    RepoSlug.make("timmo001/unrelated"),
  ]);

  expect(await answerHeldPark("keep-parked")).toHaveLength(3);
});

const answerTrial = (choice: string) =>
  run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const held = yield* Held.Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf({}));

      // Lets the listener on held changes start before anything is held
      yield* TestClock.adjust(minutes(1));

      const item = yield* held.hold({
        key: "trial-held",
        kind: "output",
        coordinator: CoordinatorId.make("upkeep"),
        title: "Skill copies to push to consumers",
        summary: "Two copies.",
        choices: [
          { id: "approve", label: "Push copies now" },
          { id: "drop", label: "Drop" },
        ],
        about: { subject: pushNowSubject(noop) },
      });

      yield* held.answer({ held: item.id, choice, from: "cli" });
      yield* TestClock.adjust(minutes(1));

      return (yield* runs.list({})).map((each) => each.automation);
    }),
  );

test("Push copies now on a held trial runs its automation for real, and Drop doesn't", async () => {
  expect(await answerTrial("approve")).toEqual([noop]);
  expect(await answerTrial("drop")).toEqual([]);
});

test("an answered review is settled only once review-settle is queued: a failed queue is noted in the Log with the item and the error, and the item can be tried again", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const held = yield* Held.Service;
      const fixture = yield* Fixture;
      const repo = RepoSlug.make("timmo001/upkeep");

      // Lets the listener on held changes start before anything is held
      yield* TestClock.adjust(minutes(1));

      const item = yield* held.hold({
        key: "review",
        kind: "review",
        coordinator: CoordinatorId.make("upkeep"),
        title: "A change",
        summary: "A change to land.",
        choices: [{ id: "approve", label: "Approve & push" }],
        about: { repo },
        detail: {
          repo,
          branch: "main",
          base: "a".repeat(40),
          commits: [],
          patch: "",
        },
      });

      yield* held.answer({ held: item.id, choice: "approve", from: "cli" });
      yield* TestClock.adjust(minutes(1));

      const failed = (yield* runLog).entries.filter((row) =>
        row.text.includes(item.id),
      );

      const queuedBefore = (yield* runs.list({})).length;

      yield* fixture.put(
        definitionOf({
          id: "review-settle",
          triggers: [{ _tag: "Upkeep", event: "review.answered" }],
          steps: [{ _tag: "review-settle" }],
        }),
      );

      // Marking it sent announces the answered item again, which tries it again
      const sent = {
        held: item.id,
        thread: InboxThreadId.make("thread"),
        message: InboxMessageId.make("message"),
      };

      yield* held.markSent(sent);
      yield* TestClock.adjust(minutes(1));

      const queued = (yield* runs.list({})).map((each) => each.automation);

      return { item: item.id, failed, queuedBefore, queued };
    }),
  );

  expect(result.failed).toHaveLength(1);
  expect(result.failed[0]?.notable).toBe(true);
  expect(result.failed[0]?.level).toBe("error");
  expect(result.failed[0]?.text).toContain("AutomationNotFound");
  expect(result.failed[0]?.data).toMatchObject({ held: result.item });
  expect(result.queuedBefore).toBe(0);
  expect(result.queued).toEqual([AutomationId.make("review-settle")]);
});

const settlePlacement = (
  choice: string,
  more: Partial<ReviewDetail>,
  connected?: string,
) =>
  run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const held = yield* Held.Service;
      const fixture = yield* Fixture;
      const repo = RepoSlug.make("timmo001/upkeep");

      yield* TestClock.adjust(minutes(1));

      if (connected !== undefined) yield* fixture.connect(connected);

      yield* fixture.put(
        definitionOf({
          id: "review-settle",
          triggers: [{ _tag: "Upkeep", event: "review.answered" }],
          steps: [{ _tag: "review-settle" }],
        }),
      );

      const item = yield* held.hold({
        kind: "review",
        coordinator: CoordinatorId.make("upkeep"),
        title: "A change",
        summary: "A change to land.",
        choices: [{ id: choice, label: choice }],
        about: { repo },
        detail: {
          repo,
          branch: "main",
          base: "a".repeat(40),
          commits: [],
          patch: "",
          ...more,
        },
      });

      yield* held.answer({ held: item.id, choice, from: "cli" });
      yield* TestClock.adjust(minutes(1));

      return (yield* runs.list({})).map((each) => each.machine);
    }),
  );

test("Approve of a change with a kept worktree, or one made as a rebase, is placed on its builder's machine, a plain one anywhere, and one known not to be a rebase too while that machine is off", async () => {
  const kept = { worktree: "/work/builder", machine: alpha };
  const plain = { ...kept, rebased: false };

  expect(await settlePlacement("approve", kept)).toEqual([alpha]);
  expect(await settlePlacement("approve", { ...kept, partial: true })).toEqual([
    alpha,
  ]);
  expect(
    await settlePlacement("approve", { rebased: true, machine: alpha }),
  ).toEqual([alpha]);
  expect(await settlePlacement("approve", {})).toEqual([undefined]);
  expect(await settlePlacement("approve", plain, "alpha")).toEqual([alpha]);
  expect(await settlePlacement("approve", plain)).toEqual([undefined]);
  expect(await settlePlacement("approve", { ...plain, partial: true })).toEqual(
    [alpha],
  );
  expect(await settlePlacement("revise-fresh", kept)).toEqual([undefined]);
});

/** A run that only updates: a machine's stage with no agent step. */
const update = definitionOf({
  id: "machine-alpha-first-party",
  machine: "alpha",
  steps: [{ _tag: "machine-stages", stage: "first-party", machine: "alpha" }],
});

test("a machine closed to runs claims its own update and no other run, not even a health check with an agent step", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(update);
      yield* fixture.put(definitionOf({}));
      yield* fixture.put(
        definitionOf({
          id: "machine-alpha-health",
          machine: "alpha",
          steps: [
            { _tag: "machine-stages", stage: "health", machine: "alpha" },
            {
              _tag: "agent",
              role: "builder",
              prompt: "Look.",
              output: "answer",
            },
          ],
        }),
      );
      yield* fixture.put(
        definitionOf({
          id: "machine-alpha-noop",
          machine: "alpha",
          steps: [{ _tag: "noop" }],
        }),
      );

      // Checks and cleaning aren't updates, agent step or not
      for (const stage of ["health", "disk", "clean"])
        yield* fixture.put(
          definitionOf({
            id: `machine-alpha-${stage}-alone`,
            machine: "alpha",
            steps: [{ _tag: "machine-stages", stage, machine: "alpha" }],
          }),
        );

      yield* fixture.connect("alpha", { takesRuns: false });

      const queue = (automation: string) =>
        runs.queue({
          automation: AutomationId.make(automation),
          fired: byHand,
        });

      for (const stage of ["health", "disk", "clean"])
        yield* queue(`machine-alpha-${stage}-alone`);

      yield* queue(String(noop));
      yield* queue("machine-alpha-health");
      yield* queue("machine-alpha-noop");

      const own = yield* queue("machine-alpha-first-party");

      return { own, claimed: yield* runs.claim({ machine: alpha, lanes: 4 }) };
    }),
  );

  expect(result.claimed.map((each) => each.id)).toEqual(
    result.own.run === undefined ? [] : [result.own.run.id],
  );
  expect(result.claimed).toHaveLength(1);
});

/** How many runs an unlisted machine takes of one that prefers alpha, once `arrange` has had its say about alpha. */
const leftFor = (
  arrange: (fixture: Fixture["Service"]) => Effect.Effect<void>,
  options?: ConnectOptions,
) =>
  run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf({ prefer: ["alpha"] }));
      yield* fixture.connect("alpha", options);
      yield* fixture.connect("gamma");
      yield* arrange(fixture);
      yield* runs.queue({ automation: noop, fired: byHand });

      return (yield* runs.claim({ machine: gamma, lanes: 2 })).length;
    }),
  );

test("a run is left for its preferred machine only while that one would take it now", async () => {
  const asIs = () => Effect.void;

  expect(await leftFor(asIs)).toBe(0);
  expect(await leftFor((fixture) => fixture.disconnect("alpha"))).toBe(1);
  expect(await leftFor(asIs, { takesRuns: false })).toBe(1);
  expect(await leftFor(asIs, { steps: ["report"] })).toBe(1);
  expect(await leftFor(asIs, { lanes: 0 })).toBe(1);

  for (const state of [
    { hold: "battery" },
    { hold: "fullscreen" },
    { load: loaded("full") },
  ] as const)
    expect(await leftFor((fixture) => fixture.report("alpha", state))).toBe(1);
});

test("a run goes down its preferred machines in order, past one with no free lane, and to whoever asks after two minutes", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      for (const id of ["one", "two", "three"])
        yield* fixture.put(definitionOf({ id, prefer: ["alpha", "beta"] }));

      const queue = (id: string) =>
        runs
          .queue({ automation: AutomationId.make(id), fired: byHand })
          .pipe(Effect.andThen(TestClock.adjust(1)));

      const claim = (machine: MachineId) =>
        runs
          .claim({ machine, lanes: 1 })
          .pipe(
            Effect.map((claimed) =>
              claimed.map((each): string => each.automation),
            ),
          );

      yield* fixture.connect("alpha", { lanes: 2 });
      yield* fixture.connect("beta");
      yield* fixture.connect("gamma");
      // Someone at it, so its one run fills it however many lanes it has
      yield* fixture.report("alpha", { load: loaded("calm", true) });
      yield* queue("one");
      yield* queue("two");

      const unlisted = yield* claim(gamma);
      const second = yield* claim(beta);
      const before = (yield* fixture.nudges).length;
      const first = yield* claim(alpha);

      const offered = yield* Effect.yieldNow.pipe(
        Effect.andThen(fixture.nudges),
        Effect.repeat({
          until: (all) => all.slice(before).includes("gamma"),
          times: 1000,
        }),
      );

      const onceFull = yield* claim(beta);

      yield* queue("three");

      const waiting = yield* claim(gamma);

      yield* TestClock.adjust(minutes(2));

      return {
        unlisted,
        second,
        first,
        offered: offered.slice(before).includes("gamma"),
        onceFull,
        waiting,
        late: yield* claim(gamma),
      };
    }),
  );

  expect(result).toEqual({
    unlisted: [],
    second: [],
    first: ["one"],
    offered: true,
    onceFull: ["two"],
    waiting: [],
    late: ["three"],
  });
});

test("the other machines are nudged when a run's preferred machine goes off", async () => {
  const nudged = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf({ prefer: ["alpha"] }));
      yield* fixture.connect("alpha");
      yield* fixture.connect("gamma");
      yield* fixture.report("alpha", {});
      yield* runs.queue({ automation: noop, fired: byHand });
      // Past the nudges the queueing sent
      yield* TestClock.adjust(1000);

      const before = (yield* fixture.nudges).length;

      yield* fixture.disconnect("alpha");
      yield* fixture.report("alpha", {});

      return (yield* Effect.yieldNow.pipe(
        Effect.andThen(fixture.nudges),
        Effect.repeat({
          until: (all) => all.length > before,
          times: 1000,
        }),
      )).slice(before);
    }),
  );

  expect(nudged).toEqual(["gamma"]);
});

test("cancelling a deferred first-party update withdraws its held failure", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(firstParty());

      const queued = yield* runs.queue({
        automation: AutomationId.make("machine-alpha-first-party"),
        fired: github({ event: "workflow_run" }),
      });

      const held = yield* openFailures;

      if (queued.run === undefined) throw new Error("nothing was queued");

      yield* runs.cancel({ run: queued.run.id });

      return { held, after: yield* openFailures };
    }),
  );

  expect(result.held).toHaveLength(1);
  expect(result.after).toEqual([]);
});

test("saving a definition whose when loosens releases the runs deferred under the old one, and withdraws their held failure", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;
      const hooks = yield* AutomationHooks;
      const machine = AutomationId.make("machine-alpha-first-party");

      yield* fixture.put(firstParty());
      yield* fixture.put(definitionOf({ when: "overnight" }));
      yield* fixture.connect("alpha");

      yield* runs.queue({
        automation: machine,
        fired: github({ event: "workflow_run" }),
      });

      yield* runs.queue({ automation: noop, fired: github({ event: "push" }) });

      // Saved again with the rule it already had, nothing moves
      yield* hooks.reevaluate(machine);

      const unchanged = yield* runs.list({ states: ["deferred"] });
      const held = yield* openFailures;

      yield* fixture.put(firstParty("any-time"));
      yield* hooks.reevaluate(machine);

      return {
        unchanged,
        held,
        deferred: yield* runs.list({ states: ["deferred"] }),
        queued: yield* runs.list({ states: ["queued"] }),
        after: yield* openFailures,
      };
    }),
  );

  expect(result.unchanged).toHaveLength(2);
  expect(result.held).toHaveLength(1);
  expect(result.deferred.map((each) => each.automation)).toEqual([noop]);

  expect(result.queued.map((each) => each.automation)).toEqual([
    AutomationId.make("machine-alpha-first-party"),
  ]);

  expect(result.after).toEqual([]);
});

test("a first-party update deferred for under two hours is noted but not held", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(firstParty());

      const queued = yield* runs.queue({
        automation: AutomationId.make("machine-alpha-first-party"),
        fired: github({ event: "workflow_run" }),
      });

      return {
        queued,
        notes: yield* deferredNotes,
        failures: yield* openFailures,
      };
    }),
    // 21:00, an hour before overnight starts
    { now: Date.parse("2026-12-14T21:00:00.000Z") },
  );

  expect(result.queued.decision._tag).toBe("Deferred");
  expect(result.notes).toHaveLength(1);
  expect(result.failures).toEqual([]);
});

const machineFirstParty = AutomationId.make("machine-alpha-first-party");

test("a by-hand first-party update binds the packages repository, so a publish arriving while it waits merges into it, and one arriving once it runs queues its own", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(firstParty("any-time"));
      yield* fixture.connect("alpha");

      const asked = yield* runs.queue({
        automation: machineFirstParty,
        fired: Fired.cases.ByHand.make({ by: "cli" }),
      });

      const publish = github({ event: "workflow_run", repo: packages });

      const while_waiting = yield* runs.queue({
        automation: machineFirstParty,
        fired: publish,
      });

      yield* runs.claim({ machine: alpha, lanes: 1 });

      const while_running = yield* runs.queue({
        automation: machineFirstParty,
        fired: publish,
      });

      return { asked, while_waiting, while_running };
    }),
  );

  expect(result.asked.run?.bindings.repo).toBe(RepoSlug.make(packages));

  expect(result.while_waiting.decision._tag).toBe("Merged");

  expect(
    result.while_waiting.decision._tag === "Merged"
      ? result.while_waiting.decision.into
      : undefined,
  ).toBe(result.asked.run?.id);

  expect(result.while_running.decision._tag).toBe("Queued");
});

test("a machine's first-party update is queued however many runs it had in the hour, where any other automation is deferred", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(firstParty("any-time"));
      yield* fixture.put(definitionOf());
      yield* fixture.connect("alpha");

      for (const index of Array.from({ length: 13 }, (_, each) => each)) {
        for (const automation of [machineFirstParty, noop]) {
          const queued = yield* runs.queue({
            automation,
            fired: github({
              event: automation === noop ? "push" : "workflow_run",
              repo: packages,
              sha: String(index % 10).repeat(40),
            }),
          });

          if (queued.run !== undefined && queued.decision._tag === "Queued") {
            yield* runs.claim({ machine: alpha, lanes: 2 });

            yield* runs.finish(
              finished(`end-${automation}-${index}`, queued.run.id, alpha),
            );
          }
        }
      }

      return {
        first: yield* runs.queue({
          automation: machineFirstParty,
          fired: github({ event: "workflow_run", repo: packages }),
        }),
        other: yield* runs.queue({
          automation: noop,
          fired: github({ event: "push", repo: packages }),
        }),
      };
    }),
  );

  expect(result.first.decision._tag).toBe("Queued");
  expect(result.other.decision._tag).toBe("Deferred");
});

test("withdrawing a run's deferred-fix note leaves a failure a step held for the same run", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;
      const held = yield* Held.Service;

      yield* fixture.put(firstParty());

      const queued = yield* runs.queue({
        automation: machineFirstParty,
        fired: github({ event: "workflow_run" }),
      });

      if (queued.run === undefined) throw new Error("nothing was queued");

      const own = yield* held.hold({
        kind: "failure",
        coordinator: CoordinatorId.make("machines"),
        title: "The step failed",
        summary: "",
        choices: [],
        about: { run: queued.run.id, subject: "machine-stages:first-party" },
      });

      const before = yield* openFailures;

      yield* runs.cancel({ run: queued.run.id });

      return { own, before, after: yield* openFailures };
    }),
  );

  expect(result.before).toHaveLength(2);
  expect(result.after.map((item) => item.id)).toEqual([result.own.id]);
});

test("a by-repo run belongs to the coordinator Coordinators routes its repository to, and General with none", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;
      const coordinators = yield* Coordinators.Service;

      yield* fixture.put(definitionOf({ coordinator: "by-repo" }));

      const repo = "home-assistant/core";

      const routed = yield* coordinators.route({
        repo: github({ repo }).repo,
      });

      const named = yield* runs.queue({
        automation: noop,
        fired: github({ repo, event: "release" }),
      });

      const none = yield* runs.queue({
        automation: noop,
        fired: Fired.cases.ByHand.make({ by: "cli" }),
      });

      return { routed, named, none };
    }),
  );

  expect(result.named.run?.coordinator).toBe(result.routed.coordinator);
  expect(result.none.run?.coordinator).toBe(CoordinatorId.make("general"));
});

test("a by-repo run with no repository is routed by the topic its event's payload names", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf({ coordinator: "by-repo" }));

      const queue = (route: Schema.Json) =>
        runs.queue({
          automation: noop,
          fired: Fired.cases.Upkeep.make({
            event: "triage.found",
            payload: { route },
          }),
        });

      return {
        topic: yield* queue({ topic: "host issues" }),
        unknown: yield* queue({ topic: "nothing like it" }),
      };
    }),
  );

  expect(result.topic.run?.coordinator).toBe(CoordinatorId.make("machines"));
  expect(result.unknown.run?.coordinator).toBe(CoordinatorId.make("general"));
});

test("a try-it run is held, and so is every run when the server is", async () => {
  const tryIt = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf());

      return yield* runs.queue({
        automation: noop,
        fired: Fired.cases.TryIt.make({}),
      });
    }),
  );

  const held = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf());

      return yield* runs.queue({ automation: noop, fired: byHand });
    }),
    { hold: true },
  );

  expect(tryIt.run?.hold).toBe(true);
  expect(held.run?.hold).toBe(true);
});

test("a firing the steps can't bind is refused as unbound, and a missing automation isn't found", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(
        definitionOf({ steps: [{ _tag: "noop" }, { _tag: "labels" }] }),
      );

      return {
        unbound: yield* runs.queue({ automation: noop, fired: byHand }),
        bound: yield* runs.queue({
          automation: noop,
          fired: github({ event: "label" }),
        }),
        missing: yield* runs
          .queue({ automation: AutomationId.make("nothing"), fired: byHand })
          .pipe(Effect.flip),
        rows: (yield* runLog).entries,
      };
    }),
  );

  expect(result.unbound.decision).toEqual({
    _tag: "Refused",
    reason: "unbound",
  });

  expect(result.bound.run?.steps[1]).toEqual({
    _tag: "labels",
    repo: RepoSlug.make("timmo001/upkeep"),
  });

  expect(result.missing._tag).toBe("AutomationNotFound");

  expect(result.rows[0]?.text).toBe(
    "Refused Noop: unbound (step 2 has no repo)",
  );
});

test("a lease that lapses requeues the run once, and fails it the second time with automation.failed fired", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf());

      yield* fixture.put(
        definitionOf({
          id: "healer",
          triggers: [{ _tag: "Upkeep", event: "automation.failed" }],
        }),
      );

      yield* fixture.connect("alpha");
      yield* fixture.connect("beta");

      yield* runs.queue({ automation: noop, fired: byHand });

      const [first] = yield* runs.claim({ machine: alpha, lanes: 1 });

      yield* TestClock.adjust(minutes(11));

      const requeued = yield* runs.list({ automation: noop });

      const [second] = yield* runs.claim({ machine: beta, lanes: 1 });

      const lateBeat = yield* runs
        .heartbeat({ run: first?.id ?? RunId.make("none"), machine: alpha })
        .pipe(Effect.flip);

      yield* TestClock.adjust(minutes(11));

      const afterSecond = yield* runs.list({});
      const rows = (yield* runLog).entries;

      return { first, requeued, second, lateBeat, afterSecond, rows };
    }),
  );

  expect(result.first?.lease?.attempt).toBe(1);
  expect(result.requeued).toHaveLength(1);
  expect(result.requeued[0]?.state).toBe("queued");
  expect(result.requeued[0]?.lease).toBeUndefined();
  expect(result.second?.id).toBe(result.first?.id);
  expect(result.second?.lease?.attempt).toBe(2);
  expect(result.lateBeat._tag).toBe("LeaseLost");

  expect(result.afterSecond.map((open) => open.automation)).toEqual([
    AutomationId.make("healer"),
  ]);

  expect(result.afterSecond[0]?.fired).toMatchObject({
    _tag: "Upkeep",
    event: "automation.failed",
  });

  expect(
    result.rows.some(
      (row) =>
        row.level === "error" &&
        row.text.includes("Lost: the worker stopped sending heartbeats"),
    ),
  ).toBe(true);
});

test("a run a worker hands back is queued again, not failed, and goes to the machine that carries on with it or to any", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf());
      yield* fixture.connect("alpha");
      yield* fixture.connect("beta");

      yield* runs.queue({ automation: noop, fired: byHand });

      const [first] = yield* runs.claim({ machine: alpha, lanes: 1 });

      if (first === undefined) throw new Error("nothing claimed");

      yield* runs.progress({
        key: `${first.id}:1:0:start`,
        run: first.id,
        machine: alpha,
        step: 0,
      });

      const stranger = yield* Effect.flip(
        runs.release({ run: first.id, machine: beta, resume: false }),
      );

      yield* runs.release({ run: first.id, machine: alpha, resume: true });

      const queued = yield* runs.get({ run: first.id });
      const elsewhere = yield* runs.claim({ machine: beta, lanes: 1 });
      const [second] = yield* runs.claim({ machine: alpha, lanes: 1 });

      if (second === undefined) throw new Error("not claimed again");

      yield* runs.finish(finished("end", second.id, alpha));

      yield* runs.queue({ automation: noop, fired: byHand });

      const [next] = yield* runs.claim({ machine: alpha, lanes: 1 });

      if (next === undefined) throw new Error("the next run wasn't claimed");

      yield* runs.release({ run: next.id, machine: alpha, resume: false });

      const [third] = yield* runs.claim({ machine: beta, lanes: 1 });

      const late = yield* Effect.flip(
        runs.release({ run: next.id, machine: alpha, resume: false }),
      );

      return { first, stranger, queued, elsewhere, second, next, third, late };
    }),
  );

  expect(result.first.lease?.attempt).toBe(1);
  expect(result.stranger._tag).toBe("LeaseLost");
  expect(result.queued.state).toBe("queued");
  expect(result.queued.lease).toBeUndefined();
  expect(result.queued.machine).toBe(alpha);
  expect(result.elsewhere).toEqual([]);
  expect(result.second.id).toBe(result.first.id);
  expect(result.second.lease?.attempt).toBe(2);
  expect(result.third?.id).toBe(result.next.id);
  expect(result.third?.lease?.attempt).toBe(1);
  expect(result.late._tag).toBe("LeaseLost");
});

test("a run handed back and claimed again keeps its one lease-lapse retry: only a lease that runs out counts", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf());
      yield* fixture.connect("alpha");
      yield* fixture.connect("beta");

      yield* runs.queue({ automation: noop, fired: byHand });

      const [first] = yield* runs.claim({ machine: alpha, lanes: 1 });

      if (first === undefined) throw new Error("nothing claimed");

      yield* runs.progress({
        key: `${first.id}:1:0:start`,
        run: first.id,
        machine: alpha,
        step: 0,
      });

      yield* runs.release({ run: first.id, machine: alpha, resume: false });

      const [second] = yield* runs.claim({ machine: beta, lanes: 1 });

      // The first lapse is the retry's to spend, and the second fails it
      yield* TestClock.adjust(minutes(11));

      const afterFirstLapse = yield* runs.get({ run: first.id });
      const [third] = yield* runs.claim({ machine: beta, lanes: 1 });

      yield* TestClock.adjust(minutes(11));

      const rows = (yield* runLog).entries;

      return { second, afterFirstLapse, third, rows };
    }),
  );

  expect(result.second?.lease?.attempt).toBe(2);
  expect(result.afterFirstLapse.state).toBe("queued");
  expect(result.third?.lease?.attempt).toBe(3);

  expect(
    result.rows.some((row) =>
      row.text.includes("Lost: the worker stopped sending heartbeats"),
    ),
  ).toBe(true);
});

test("a resume pin on a run that had no machine is kept while its machine is connected, and let go once it has been away for 10 minutes", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf());
      yield* fixture.connect("alpha");
      yield* fixture.connect("beta");

      yield* runs.queue({ automation: noop, fired: byHand });

      const [first] = yield* runs.claim({ machine: alpha, lanes: 1 });

      if (first === undefined) throw new Error("nothing claimed");

      yield* runs.release({ run: first.id, machine: alpha, resume: true });

      const pinned = yield* runs.get({ run: first.id });

      // A machine that is up keeps it, however long it takes to come back to it
      yield* TestClock.adjust(minutes(20));

      const connected = yield* runs.get({ run: first.id });

      // Then it shuts down, as a laptop does
      yield* fixture.disconnect("alpha");
      yield* TestClock.adjust(minutes(5));

      const justAway = yield* runs.get({ run: first.id });
      const early = yield* runs.claim({ machine: beta, lanes: 1 });

      yield* TestClock.adjust(minutes(6));

      const away = yield* runs.get({ run: first.id });
      const [taken] = yield* runs.claim({ machine: beta, lanes: 1 });
      const rows = (yield* runLog).entries;

      return { first, pinned, connected, justAway, early, away, taken, rows };
    }),
  );

  expect(result.pinned.machine).toBe(alpha);
  expect(result.connected.machine).toBe(alpha);
  expect(result.justAway.machine).toBe(alpha);
  expect(result.early).toEqual([]);
  expect(result.away.machine).toBeUndefined();
  expect(result.taken?.id).toBe(result.first.id);

  expect(
    result.rows.some((row) => row.text.includes("starts again on any machine")),
  ).toBe(true);
});

test("a run a worker finishes interrupted fires no automation.failed, queues no heal and doesn't count towards backoff", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf());

      yield* fixture.put(
        definitionOf({
          id: "healer",
          triggers: [{ _tag: "Upkeep", event: "automation.failed" }],
        }),
      );

      yield* fixture.connect("alpha");

      yield* runs.queue({ automation: noop, fired: byHand });

      const [claim] = yield* runs.claim({ machine: alpha, lanes: 1 });

      if (claim === undefined) throw new Error("nothing claimed");

      yield* runs.finish(
        finished("end", claim.id, alpha, {
          result: "interrupted",
          summary: "noop: cut by a restart",
        }),
      );

      const open = yield* runs.list({});
      const next = yield* runs.queue({ automation: noop, fired: byHand });
      const rows = (yield* runLog).entries;

      return { open, next, rows };
    }),
  );

  expect(result.open).toEqual([]);
  expect(result.next.decision._tag).toBe("Queued");

  const ended = result.rows.filter((row) => row.text.includes("interrupted"));

  expect(ended).toHaveLength(1);
  expect(ended[0]?.level).toBe("info");
  expect(ended[0]?.notable).toBe(true);
});

test("a running run whose worker restarted lapses as interrupted, not failed, healed or requeued, and one that merely stopped beating still fails", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf());

      yield* fixture.put(
        definitionOf({
          id: "healer",
          triggers: [{ _tag: "Upkeep", event: "automation.failed" }],
        }),
      );

      yield* fixture.connect("alpha");
      yield* fixture.connect("beta");

      const startRun = (machine: MachineId, key: string) =>
        Effect.gen(function* () {
          yield* runs.queue({ automation: noop, fired: byHand });

          const [claim] = yield* runs.claim({ machine, lanes: 1 });

          if (claim === undefined) throw new Error("nothing claimed");

          yield* runs.progress({ key, run: claim.id, machine, step: 0 });

          return claim;
        });

      // One run on alpha, which then restarts: its link closes and a new process says hello
      const cut = yield* startRun(alpha, "cut:0");

      yield* TestClock.adjust(minutes(1));
      yield* fixture.disconnect("alpha");
      yield* fixture.connect("alpha", { restarted: true });
      yield* TestClock.adjust(minutes(11));

      const afterRestart = yield* runs.list({});

      // Then one on beta, whose link never closes, that just stops beating
      const stuck = yield* startRun(beta, "stuck:0");

      yield* TestClock.adjust(minutes(11));

      const afterStuck = yield* runs.list({});
      const rows = (yield* runLog).entries;

      return { cut, stuck, afterRestart, afterStuck, rows };
    }),
  );

  // The restarted one is closed interrupted: no heal queued, nothing requeued
  expect(result.afterRestart).toEqual([]);

  const cutRow = result.rows.find((row) => row.run === result.cut.id);

  expect(cutRow?.text).toContain("was interrupted");
  expect(cutRow?.level).toBe("info");

  // The one that stopped beating on a link that stayed up is requeued as before
  expect(result.afterStuck.map((open) => open.id)).toEqual([result.stuck.id]);
  expect(result.afterStuck[0]?.state).toBe("queued");
});

test("a link that dropped and came back as the same process keeps its run, which heartbeats on and finishes done; a new process closes it interrupted", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf());
      yield* fixture.connect("alpha");
      yield* fixture.connect("beta");

      const startRun = (machine: MachineId, key: string) =>
        Effect.gen(function* () {
          yield* runs.queue({ automation: noop, fired: byHand });

          const [claim] = yield* runs.claim({ machine, lanes: 1 });

          if (claim === undefined) throw new Error("nothing claimed");

          yield* runs.progress({ key, run: claim.id, machine, step: 0 });

          return claim;
        });

      // Alpha's link drops and the same process reconnects, a few times, while its run goes on
      const kept = yield* startRun(alpha, "kept:0");

      for (let drop = 0; drop < 3; drop++) {
        yield* TestClock.adjust(minutes(4));
        yield* fixture.disconnect("alpha");
        yield* fixture.connect("alpha");
        yield* runs.heartbeat({ run: kept.id, machine: alpha });
      }

      // Time passes past the lease the first beat took, and the run is still its own
      yield* TestClock.adjust(minutes(8));
      yield* runs.heartbeat({ run: kept.id, machine: alpha });
      yield* TestClock.adjust(minutes(8));

      const during = yield* runs.get({ run: kept.id });

      yield* runs.finish(finished("kept", kept.id, alpha));

      const open = yield* runs.list({});

      // Beta's run lapses after it came back as a new process
      const cut = yield* startRun(beta, "cut:0");

      yield* TestClock.adjust(minutes(1));
      yield* fixture.disconnect("beta");
      yield* fixture.connect("beta", { restarted: true });
      yield* TestClock.adjust(minutes(11));

      const rows = (yield* runLog).entries;

      return { kept, during, open, cut, rows };
    }),
  );

  expect(result.during.state).toBe("running");
  expect(result.open.map((each) => each.id)).not.toContain(result.kept.id);

  expect(result.rows.find((row) => row.run === result.kept.id)?.text).toContain(
    "finished",
  );
  expect(
    result.rows.find((row) => row.run === result.kept.id)?.text,
  ).not.toContain("interrupted");

  expect(result.rows.find((row) => row.run === result.cut.id)?.text).toContain(
    "was interrupted",
  );
});

test("a heartbeat or progress keeps a lease from lapsing", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf());
      yield* fixture.connect("alpha");

      yield* runs.queue({ automation: noop, fired: byHand });

      const [claim] = yield* runs.claim({ machine: alpha, lanes: 1 });

      if (claim === undefined) throw new Error("nothing claimed");

      for (let beat = 0; beat < 5; beat++) {
        yield* TestClock.adjust(minutes(6));
        yield* runs.heartbeat({ run: claim.id, machine: alpha });
      }

      return yield* runs.get({ run: claim.id });
    }),
  );

  expect(result.state).toBe("leased");
  expect(result.lease?.attempt).toBe(1);
});

test("cancelling a queued run removes it; a leased one is cancelled on its worker, and removed when that worker can't", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf());
      yield* fixture.connect("alpha");

      const queued = yield* runs.queue({ automation: noop, fired: byHand });

      yield* runs.cancel({ run: queued.run?.id ?? RunId.make("none") });

      const afterQueued = yield* runs.list({});

      yield* runs.queue({ automation: noop, fired: byHand });
      const [claim] = yield* runs.claim({ machine: alpha, lanes: 1 });

      if (claim === undefined) throw new Error("nothing claimed");

      yield* runs.cancel({ run: claim.id });

      const afterAsked = yield* runs.list({});
      const asked = yield* fixture.cancels;

      yield* Ref.set(fixture.cancelAnswer, "not-running");
      yield* runs.cancel({ run: claim.id });

      const afterRefused = yield* runs.list({});

      const missing = yield* runs.cancel({ run: claim.id }).pipe(Effect.flip);

      return {
        afterQueued,
        afterAsked,
        asked,
        afterRefused,
        missing,
        rows: (yield* runLog).entries,
      };
    }),
  );

  expect(result.afterQueued).toEqual([]);
  expect(result.afterAsked).toHaveLength(1);
  expect(result.asked).toEqual(["alpha"]);
  expect(result.afterRefused).toEqual([]);
  expect(result.missing._tag).toBe("RunNotFound");

  expect(
    result.rows.filter((row) => row.text.endsWith("was cancelled")),
  ).toHaveLength(2);
});

test("a park refuses its repository until it ends or is lifted, and expired parks are dropped as they're read", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf());

      const repo = github().repo;

      const parked = yield* runs.park({
        repo,
        reason: "migrating",
        until: DateTime.add(yield* DateTime.now, { minutes: 30 }),
      });

      const refused = yield* runs.queue({
        automation: noop,
        fired: github({ event: "release" }),
      });

      yield* TestClock.adjust(minutes(31));

      const expired = yield* runs.parks();

      const allowed = yield* runs.queue({
        automation: noop,
        fired: github({ event: "release" }),
      });

      yield* runs.park({ repo, automation: noop, reason: "just this" });

      const scoped = yield* runs.queue({
        automation: noop,
        fired: github({ event: "release" }),
      });

      yield* runs.unpark({ repo, automation: noop });
      yield* runs.unpark({ repo, automation: noop });

      const lifted = yield* runs.parks();

      return { parked, refused, expired, allowed, scoped, lifted };
    }),
  );

  expect(result.parked.reason).toBe("migrating");
  expect(result.refused.decision).toEqual({
    _tag: "Refused",
    reason: "parked",
  });
  expect(result.expired).toEqual([]);
  expect(result.allowed.decision._tag).toBe("Queued");
  expect(result.scoped.decision).toEqual({ _tag: "Refused", reason: "parked" });
  expect(result.lifted).toEqual([]);
});

test("an Upkeep event queues each automation triggered by it, only for the repositories a trigger names", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(
        definitionOf({
          id: "anywhere",
          triggers: [{ _tag: "Upkeep", event: "release.found" }],
        }),
      );

      yield* fixture.put(
        definitionOf({
          id: "only-upkeep",
          triggers: [
            {
              _tag: "Upkeep",
              event: "release.found",
              repos: ["timmo001/upkeep"],
            },
          ],
        }),
      );

      yield* fixture.put(
        definitionOf({
          id: "other-event",
          triggers: [{ _tag: "Upkeep", event: "repo.inducted" }],
        }),
      );

      yield* fixture.put(
        definitionOf({
          id: "off",
          triggers: [{ _tag: "Upkeep", event: "release.found" }],
        }),
        false,
      );

      const names = (queued: ReadonlyArray<{ run?: { automation: string } }>) =>
        queued
          .flatMap((one) => (one.run === undefined ? [] : [one.run.automation]))
          .toSorted((a, b) => a.localeCompare(b));

      return {
        upkeep: yield* runs.emit({
          event: "release.found",
          repo: github().repo,
          package: "@upkeep/cli",
          version: "1.0.0",
        }),
        elsewhere: yield* runs.emit({
          event: "release.found",
          repo: github({ repo: "timmo001/other" }).repo,
        }),
        noRepo: yield* runs.emit({ event: "release.found" }),
        names,
      };
    }),
  );

  const { names } = result;

  expect(names(result.upkeep)).toEqual(["anywhere", "only-upkeep"]);
  expect(names(result.elsewhere)).toEqual(["anywhere"]);
  expect(names(result.noRepo)).toEqual(["anywhere"]);

  expect(result.upkeep[0]?.run?.bindings).toMatchObject({
    repo: "timmo001/upkeep",
    package: "@upkeep/cli",
    version: "1.0.0",
  });
});

test("a newer release merging into a gathering burst's bump replaces the one it carries, and a prerelease never replaces a stable one", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(
        definitionOf({
          id: "bump",
          coalesce: "release-burst",
          when: "overnight",
          steps: [{ _tag: "bump" }],
          triggers: [{ _tag: "Upkeep", event: "release.found" }],
        }),
      );

      const found = (
        repo: string,
        version: string,
        prerelease: boolean,
        pkg = repo,
      ) =>
        runs.emit({
          event: "release.found",
          repo: github({ repo }).repo,
          package: pkg,
          version,
          payload: { prerelease },
        });

      const carried = (repo: string) =>
        runs.list({ automation: AutomationId.make("bump") }).pipe(
          Effect.map((open) =>
            open
              .filter((one) => one.bindings.repo === repo)
              .map((one) => ({
                version: one.bindings.version,
                step: one.steps[0],
                merged: one.merged,
                state: one.state,
              })),
          ),
        );

      // A stable burst, a prerelease after it and an older release delivered late
      yield* found("acme/workflows", "v1.1.0", false);
      yield* found("acme/workflows", "v1.2.0", false);
      yield* found("acme/workflows", "v1.3.0-rc.1", true);
      yield* found("acme/workflows", "v1.1.5", false);

      // A prerelease first, then a newer prerelease, then the stable release
      yield* found("acme/setup", "v2.0.0-rc.1", true);
      yield* found("acme/setup", "v2.0.0-rc.2", true);
      const afterRc = yield* carried("acme/setup");
      yield* found("acme/setup", "v1.9.0", false);

      // Another package's release in the same repository's burst
      yield* found("acme/tools", "v3.1.0", false, "acme/tools");
      yield* found("acme/tools", "v9.0.0", false, "acme/other");

      return {
        workflows: yield* carried("acme/workflows"),
        afterRc,
        setup: yield* carried("acme/setup"),
        tools: yield* carried("acme/tools"),
      };
    }),
  );

  expect(result.workflows).toEqual([
    {
      version: "v1.2.0",
      step: {
        _tag: "bump",
        repo: RepoSlug.make("acme/workflows"),
        package: "acme/workflows",
        version: "v1.2.0",
      },
      merged: 3,
      state: "deferred",
    },
  ]);

  expect(result.afterRc.map((one) => one.version)).toEqual(["v2.0.0-rc.2"]);
  expect(result.setup.map((one) => [one.version, one.merged])).toEqual([
    ["v1.9.0", 2],
  ]);
  expect(result.setup[0]?.step).toMatchObject({ version: "v1.9.0" });
  expect(result.tools.map((one) => [one.version, one.merged])).toEqual([
    ["v3.1.0", 1],
  ]);
});

test("the scheduler never fires at boot, fires a due schedule once, catches a missed one up once and doesn't make up for the time an automation was off", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(
        definitionOf({
          id: "hourly",
          triggers: [{ _tag: "Schedule", cron: "0 * * * *" }],
        }),
      );

      yield* fixture.put(
        definitionOf({
          id: "disabled",
          triggers: [{ _tag: "Schedule", cron: "0 * * * *" }],
        }),
        false,
      );

      yield* TestClock.adjust(Duration.seconds(10));

      const atBoot = yield* runs.list({});

      // 13:00 fires once
      yield* TestClock.adjust(minutes(61));

      const first = yield* runs.list({});

      // a long gap with the scheduler's own ticks, four more hours
      yield* TestClock.adjust(minutes(4 * 60));

      const later = yield* runs.list({
        automation: AutomationId.make("hourly"),
      });

      const nothingFromOff = yield* runs.list({
        automation: AutomationId.make("disabled"),
      });

      return { atBoot, first, later, nothingFromOff };
    }),
  );

  expect(result.atBoot).toEqual([]);
  expect(result.first.map((open) => open.automation)).toEqual([
    AutomationId.make("hourly"),
  ]);
  expect(result.first[0]?.fired).toMatchObject({ _tag: "Schedule" });
  // nothing claims them, so the five firings wait as one run
  expect(result.later).toMatchObject([{ merged: 4 }]);
  expect(result.nothingFromOff).toEqual([]);
});

test("times answers the newest finished or open run and the next scheduled one, moved to work time", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;
      const automations = yield* Automations.Service;

      yield* fixture.put(
        definitionOf({
          triggers: [{ _tag: "Schedule", cron: "*/15 * * * *" }],
        }),
      );

      yield* fixture.put(
        definitionOf({
          id: "morning",
          when: "work-time",
          triggers: [{ _tag: "Schedule", cron: "0 3 * * *" }],
        }),
      );

      yield* fixture.connect("alpha");

      const before = yield* automations.get({ automation: noop });

      const morning = yield* automations.get({
        automation: AutomationId.make("morning"),
      });

      yield* runs.queue({ automation: noop, fired: byHand });
      const [claim] = yield* runs.claim({ machine: alpha, lanes: 1 });

      if (claim === undefined) throw new Error("nothing claimed");

      yield* TestClock.adjust(minutes(1));
      yield* runs.finish(finished("f", claim.id, alpha));

      yield* TestClock.adjust(minutes(1));

      const after = yield* automations.get({ automation: noop });

      yield* automations.setEnabled({ automation: noop, enabled: false });

      const off = yield* automations.get({ automation: noop });

      return { before, morning, after, off };
    }),
  );

  expect(result.before.lastRun).toBeUndefined();
  expect(result.before.nextRun).toEqual(
    DateTime.makeUnsafe("2026-12-14T12:15:00.000Z"),
  );
  expect(result.morning.nextRun).toEqual(
    DateTime.makeUnsafe("2026-12-15T07:00:00.000Z"),
  );
  expect(result.after.lastRun).toEqual(
    DateTime.makeUnsafe("2026-12-14T12:01:00.000Z"),
  );
  expect(result.off.nextRun).toBeUndefined();
});

test("the work-time status follows his hours and his leave from the command, which is cached for 10 minutes", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* Ref.set(fixture.leave, Option.some('{"work":false}'));

      const onLeave = yield* runs.workTime();

      yield* Ref.set(fixture.leave, Option.some('{"work":true}'));

      const cached = yield* runs.workTime();

      yield* TestClock.adjust(minutes(11));

      const back = yield* runs.workTime();

      yield* Ref.set(fixture.leave, Option.none());
      yield* TestClock.adjust(minutes(11));

      const failed = yield* runs.workTime();

      return {
        onLeave,
        cached,
        back,
        failed,
        rows: (yield* Effect.flatMap(Log.Service, (log) =>
          log.read({ kinds: ["system"], limit: 10 }),
        )).entries,
      };
    }),
    { command: "dot work-time" },
  );

  expect(result.onLeave).toMatchObject({ workTime: false, away: true });
  expect(result.cached).toMatchObject({ workTime: false, away: true });
  expect(result.back).toMatchObject({ workTime: true, away: false });
  expect(result.failed).toMatchObject({ workTime: true, away: false });
  expect(result.rows.filter((row) => row.level === "warn")).toHaveLength(1);
});

test("the command's false is leave only during work hours, so an overnight one doesn't skip the day", async () => {
  const result = await run(
    Effect.gen(function* () {
      const calendar = yield* WorkTimeCalendar;
      const fixture = yield* Fixture;

      yield* Ref.set(fixture.leave, Option.some('{"work":false}'));

      const nextWork = Effect.gen(function* () {
        const current = yield* calendar.current;

        return current.next("work-time", yield* DateTime.now);
      });

      const overnight = yield* nextWork;

      yield* TestClock.adjust(minutes(9 * 60));

      return { overnight, midday: yield* nextWork };
    }),
    { command: "dot work-time", now: Date.parse("2026-12-15T03:00:00.000Z") },
  );

  expect(result.overnight).toEqual(
    DateTime.makeUnsafe("2026-12-15T07:00:00.000Z"),
  );
  expect(result.midday).toEqual(
    DateTime.makeUnsafe("2026-12-16T07:00:00.000Z"),
  );
});

test("a work-time command that exits non-zero is a failure, even with valid JSON on stdout", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* Ref.set(fixture.leave, Option.some('{"work":false}'));
      yield* Ref.set(fixture.leaveExit, 1);

      return {
        status: yield* runs.workTime(),
        rows: (yield* Effect.flatMap(Log.Service, (log) =>
          log.read({ kinds: ["system"], limit: 10 }),
        )).entries,
      };
    }),
    { command: "dot work-time" },
  );

  expect(result.status).toMatchObject({ workTime: true, away: false });
  expect(result.rows.filter((row) => row.level === "warn")).toHaveLength(1);
});

test("only a failed or held run keeps its raw log", async () => {
  const results = ["failed", "held", "done", "nothing", "cancelled"] as const;

  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;
      const log = yield* Log.Service;

      yield* fixture.connect("alpha");

      const kept: Array<[string, boolean]> = [];

      for (const closing of results) {
        yield* fixture.put(definitionOf({ id: `raw-${closing}` }));

        yield* runs.queue({
          automation: AutomationId.make(`raw-${closing}`),
          fired: byHand,
        });

        const [claim] = yield* runs.claim({ machine: alpha, lanes: 1 });

        if (claim === undefined) throw new Error("nothing claimed");

        yield* runs.finish(
          finished(`end-${closing}`, claim.id, alpha, {
            result: closing,
            log: `log of ${closing}`,
          }),
        );

        kept.push([
          closing,
          Option.isSome(yield* log.raw({ run: claim.id }).pipe(Effect.option)),
        ]);
      }

      return kept;
    }),
  );

  expect(result).toEqual([
    ["failed", true],
    ["held", true],
    ["done", false],
    ["nothing", false],
    ["cancelled", false],
  ]);
});

test("a run fired by automation.failed that fails does not fire automation.failed again", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(
        definitionOf({
          id: "healer",
          triggers: [{ _tag: "Upkeep", event: "automation.failed" }],
        }),
      );

      yield* fixture.connect("alpha");

      yield* runs.emit({ event: "automation.failed" });

      const [claim] = yield* runs.claim({ machine: alpha, lanes: 1 });

      if (claim === undefined) throw new Error("nothing claimed");

      yield* runs.finish(
        finished("end", claim.id, alpha, { result: "failed" }),
      );

      return {
        fired: claim.fired,
        open: yield* runs.list({}),
      };
    }),
  );

  expect(result.fired).toMatchObject({
    _tag: "Upkeep",
    event: "automation.failed",
  });

  expect(result.open).toEqual([]);
});

test("a failed run fires automation.failed with its coordinator, failure text and firing, and a by-repo heal with no repository belongs to that coordinator", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf({ coordinator: "machines" }));

      yield* fixture.put(
        definitionOf({
          id: "healer",
          coordinator: "by-repo",
          triggers: [{ _tag: "Upkeep", event: "automation.failed" }],
        }),
      );

      yield* fixture.connect("alpha");

      yield* runs.queue({ automation: noop, fired: byHand });

      const [claim] = yield* runs.claim({ machine: alpha, lanes: 1 });

      if (claim === undefined) throw new Error("nothing claimed");

      yield* runs.finish(
        finished("end", claim.id, alpha, {
          result: "failed",
          summary: "x".repeat(900),
        }),
      );

      const [open] = yield* runs.list({});

      const stray = yield* runs.emit({
        event: "automation.failed",
        payload: { coordinator: "nobody" },
      });

      return { claim, open, stray };
    }),
  );

  expect(result.open?.automation).toBe(AutomationId.make("healer"));
  expect(result.open?.coordinator).toBe(CoordinatorId.make("machines"));

  expect(result.open?.bindings.payload).toMatchObject({
    run: result.claim.id,
    automation: "noop",
    title: "Noop",
    coordinator: "machines",
    fired: { _tag: "ByHand", by: "cli" },
  });

  expect(result.open?.bindings.payload).toMatchObject({
    summary: "x".repeat(500),
  });

  // It never ran clean, so nothing ends a rate limit's streak
  expect(result.open?.bindings.payload).not.toHaveProperty("cleanAt");

  expect(result.stray[0]?.run?.coordinator).toBe(CoordinatorId.make("general"));
});

test("automation.failed says when the automation last ran clean, so a heal can end a rate limit's streak", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf({}));

      yield* fixture.put(
        definitionOf({
          id: "healer",
          triggers: [{ _tag: "Upkeep", event: "automation.failed" }],
        }),
      );

      yield* fixture.connect("alpha");

      const end = Effect.fnUntraced(function* (
        key: string,
        result: "done" | "failed",
      ) {
        yield* runs.queue({ automation: noop, fired: byHand });

        const [claim] = yield* runs.claim({ machine: alpha, lanes: 1 });

        if (claim === undefined) throw new Error("nothing claimed");

        yield* runs.finish(finished(key, claim.id, alpha, { result }));
      });

      yield* end("clean", "done");
      yield* end("failed", "failed");

      return yield* runs.list({});
    }),
  );

  const [heal] = result;

  expect(heal?.automation).toBe(AutomationId.make("healer"));
  expect(heal?.bindings.payload).toHaveProperty("cleanAt");
});

test("the machine a run is queued for overrides the one its definition names", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf({ id: "placed", machine: "beta" }));
      yield* fixture.connect("alpha");
      yield* fixture.connect("beta");

      const queued = yield* runs.queue({
        automation: AutomationId.make("placed"),
        fired: byHand,
        machine: alpha,
      });

      return {
        queued,
        beta: yield* runs.claim({ machine: beta, lanes: 1 }),
        alpha: yield* runs.claim({ machine: alpha, lanes: 1 }),
      };
    }),
  );

  expect(result.queued.run?.machine).toBe(alpha);
  expect(result.beta).toEqual([]);
  expect(result.alpha.map((claimed) => claimed.automation)).toEqual([
    AutomationId.make("placed"),
  ]);
});

test("changes announces every queue, lease, progress and end, once each, from when it's subscribed", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      yield* fixture.put(definitionOf());
      yield* fixture.connect("alpha");

      const seen = yield* runs
        .changes()
        .pipe(Stream.take(4), Stream.runCollect, Effect.forkChild);

      yield* Effect.yieldNow;

      yield* runs.queue({ automation: noop, fired: byHand });
      const [claim] = yield* runs.claim({ machine: alpha, lanes: 1 });

      if (claim === undefined) throw new Error("nothing claimed");

      yield* runs.progress({
        key: "p",
        run: claim.id,
        machine: alpha,
        step: 0,
      });
      yield* runs.finish(finished("f", claim.id, alpha));

      return yield* Fiber.join(seen);
    }),
  );

  expect(result.map((change) => change._tag)).toEqual([
    "Changed",
    "Changed",
    "Changed",
    "Ended",
  ]);

  expect(
    result.flatMap((change) =>
      change._tag === "Changed" ? [change.run.state] : [],
    ),
  ).toEqual(["queued", "leased", "running"]);

  expect(start).toBeGreaterThan(0);
});

const loaded = (
  state: "calm" | "full",
  inUse = false,
): NonNullable<Machine["load"]> => ({
  state,
  since: DateTime.makeUnsafe(0),
  reading: {
    at: DateTime.makeUnsafe(0),
    memory: { used: 10, total: 100 },
    swap: { used: 0, total: 0 },
    loadAverage: 0,
    threads: 4,
    inUse,
  },
});

test("a full or held machine keeps its leased run and claims nothing queued, is nudged once it clears, and runs one at a time while in use", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      for (const id of ["one", "two", "three"])
        yield* fixture.put(definitionOf({ id }));

      const queue = (id: string) =>
        runs.queue({ automation: AutomationId.make(id), fired: byHand });

      const claim = runs
        .claim({ machine: alpha, lanes: 3 })
        .pipe(
          Effect.map((claimed) =>
            claimed.map((each): string => each.automation),
          ),
        );

      yield* fixture.connect("alpha", { lanes: 3 });
      yield* queue("one");

      const [first] = yield* runs.claim({ machine: alpha, lanes: 3 });

      yield* fixture.report("alpha", { load: loaded("full") });
      yield* Effect.yieldNow;

      const before = (yield* fixture.nudges).length;
      const held: Array<ReadonlyArray<string>> = [];

      yield* queue("two");
      // Runs queued in the same millisecond have no order between them
      yield* TestClock.adjust(1);
      yield* queue("three");

      for (const state of [
        { load: loaded("full") },
        { load: loaded("calm"), hold: "battery" },
        { load: loaded("calm"), hold: "fullscreen" },
        { hold: "stale" },
      ] as const) {
        yield* fixture.report("alpha", state);
        held.push(yield* claim);
      }

      const whileHeld = (yield* fixture.nudges).length - before;

      yield* fixture.report("alpha", { load: loaded("calm", true) });

      const nudged = yield* Effect.yieldNow.pipe(
        Effect.andThen(fixture.nudges),
        Effect.repeat({
          until: (all) => all.length > before,
          times: 1000,
        }),
      );

      const inUse = yield* claim;

      if (first !== undefined)
        yield* runs.finish(finished("done", first.id, alpha));

      const next = yield* claim;

      yield* fixture.report("alpha", { load: loaded("calm") });

      return {
        held,
        whileHeld,
        nudged: nudged.slice(before),
        inUse,
        next,
        after: yield* claim,
      };
    }),
  );

  expect(result).toEqual({
    held: [["one"], ["one"], ["one"], ["one"]],
    whileHeld: 0,
    nudged: ["alpha"],
    inUse: ["one"],
    next: ["two"],
    after: ["two", "three"],
  });
});

test("a run for one machine goes to it full, low on disk or silent, on battery or full screen only when started by hand, and a held machine takes nothing else", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const fixture = yield* Fixture;

      for (const id of ["theirs", "own", "hand"])
        yield* fixture.put(definitionOf({ id }));

      const nudged = (from: number) =>
        Effect.yieldNow.pipe(
          Effect.andThen(fixture.nudges),
          Effect.repeat({ until: (all) => all.length > from, times: 100 }),
          Effect.map((all) => all.length > from),
        );

      const nudges = Effect.map(fixture.nudges, (all) => all.length);

      const claim = Effect.gen(function* () {
        const claimed = yield* runs.claim({ machine: alpha, lanes: 3 });

        for (const each of claimed)
          yield* runs.finish(finished(each.id, each.id, alpha));

        return claimed.map((each): string => each.automation);
      });

      const scheduled = Fired.cases.Schedule.make({
        cron: "0 * * * *",
        due: DateTime.makeUnsafe(0),
      });

      const queue = (id: string, fired: Fired, machine?: MachineId) =>
        runs.queue({
          automation: AutomationId.make(id),
          fired,
          ...(machine !== undefined && { machine }),
        });

      yield* fixture.connect("alpha", { lanes: 3 });
      yield* fixture.report("alpha", { load: loaded("full") });
      yield* queue("theirs", byHand);

      const goes = [];

      for (const state of [
        { load: loaded("full") },
        { load: loaded("calm"), hold: "disk" },
        { hold: "stale" },
      ] as const) {
        yield* fixture.report("alpha", state);
        yield* Effect.yieldNow;

        const before = yield* nudges;

        yield* queue("own", scheduled, alpha);
        goes.push({ nudged: yield* nudged(before), claimed: yield* claim });
      }

      const waits = [];

      for (const hold of ["battery", "fullscreen"] as const) {
        yield* fixture.report("alpha", { load: loaded("calm"), hold });
        yield* Effect.yieldNow;

        const before = yield* nudges;

        yield* queue("own", scheduled, alpha);

        const quiet = !(yield* nudged(before));
        const held = yield* claim;

        yield* queue("hand", byHand, alpha);

        const woken = yield* nudged(before);
        const byHandClaim = yield* claim;
        const settled = yield* nudges;

        // Plugged in or out of the game, though still short of disk
        yield* fixture.report("alpha", {
          load: loaded("calm"),
          hold: "disk",
        });

        waits.push({
          quiet,
          held,
          woken,
          byHandClaim,
          wokenAfter: yield* nudged(settled),
          after: yield* claim,
        });
      }

      return { goes, waits };
    }),
  );

  const gone = { nudged: true, claimed: ["own"] };

  const waited = {
    quiet: true,
    held: [],
    woken: true,
    byHandClaim: ["hand"],
    wokenAfter: true,
    after: ["own"],
  };

  expect(result).toEqual({
    goes: [gone, gone, gone],
    waits: [waited, waited],
  });
});

test("the run settling the user's review answer goes to its machine on battery or full screen, one an agent answered waits until neither holds it, and it waits its turn on a machine only in use", async () => {
  const result = await run(
    Effect.gen(function* () {
      const runs = yield* Service;
      const held = yield* Held.Service;
      const fixture = yield* Fixture;
      const repo = RepoSlug.make("timmo001/upkeep");
      const by = { session: SessionId.make("ses_builder"), name: "Kestrel" };

      // Lets the listener on held changes start before anything is held
      yield* TestClock.adjust(minutes(1));

      yield* fixture.put(definitionOf({ id: "own" }));
      yield* fixture.put(
        definitionOf({
          id: "review-settle",
          triggers: [{ _tag: "Upkeep", event: "review.answered" }],
          steps: [{ _tag: "review-settle" }],
        }),
      );
      yield* fixture.connect("alpha", { lanes: 3 });

      const answer = (who: Partial<Parameters<typeof held.answer>[0]>) =>
        Effect.gen(function* () {
          const item = yield* held.hold({
            kind: "review",
            coordinator: CoordinatorId.make("upkeep"),
            title: "A change",
            summary: "A change to land.",
            choices: [{ id: "approve", label: "Approve & push" }],
            about: { repo },
            detail: {
              repo,
              branch: "main",
              base: "a".repeat(40),
              commits: [],
              patch: "",
              worktree: "/work/builder",
              machine: alpha,
            },
          });

          yield* held.answer({
            held: item.id,
            choice: "approve",
            from: "cli",
            ...who,
          });
          yield* TestClock.adjust(minutes(1));
        });

      const claim = Effect.gen(function* () {
        const claimed = yield* runs.claim({ machine: alpha, lanes: 3 });

        for (const each of claimed)
          yield* runs.finish(finished(each.id, each.id, alpha));

        return claimed.map((each): string => each.automation);
      });

      const waits = [];

      for (const [hold, who] of [
        ["battery", {}],
        ["fullscreen", { from: "session", recordedBy: by }],
      ] as const) {
        yield* fixture.report("alpha", { load: loaded("calm"), hold });

        yield* answer(who);

        const theirs = yield* claim;

        yield* answer({ from: "session", decidedBy: by });

        const agents = yield* claim;

        yield* fixture.report("alpha", { load: loaded("calm") });

        waits.push({ theirs, agents, after: yield* claim });
      }

      yield* fixture.report("alpha", { load: loaded("calm", true) });
      yield* runs.queue({
        automation: AutomationId.make("own"),
        fired: byHand,
        machine: alpha,
      });
      yield* runs.claim({ machine: alpha, lanes: 3 });
      yield* answer({});

      const inUse = yield* claim;

      yield* fixture.report("alpha", {
        load: loaded("calm", true),
        hold: "battery",
      });

      return { waits, inUse, onBattery: yield* claim };
    }),
  );

  const waited = {
    theirs: ["review-settle"],
    agents: [],
    after: ["review-settle"],
  };

  // The running run is the first claimed again, so only the answer's matters
  expect(result.waits).toEqual([waited, waited]);
  expect(result.inUse).not.toContain("review-settle");
  expect(result.onBattery).toContain("review-settle");
});
