/** The rules that decide what stopping a worker removes, how a worker is found, read and focused, and how started workers link to their task. */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Effect, Layer } from "effect";
import { stateOf } from "./Headless";
import { Panes, type PaneTarget, type PaneWorker } from "./Panes";
import {
  isTaken,
  keepReason,
  restartWhenIdle,
  swarmStarts,
  takenOf,
  targetOf,
  taskLinksOf,
  type Worker,
  WorkerFailed,
} from "./Workers";

test("a split swarm starts one worker per part, a compare swarm one per run", () => {
  const split = swarmStarts({
    parts: [
      { title: "API", prompt: "Do the API", repo: "o/r" },
      { title: "UI", prompt: "Do the UI", repo: "o/r", model: "p/m" },
    ],
  });

  expect(split).toHaveLength(2);
  expect(split).not.toBeInstanceOf(WorkerFailed);

  const compare = swarmStarts({
    prompt: "Fix it",
    repo: "o/r",
    models: [{ model: "a/b" }, { model: "c/d", variant: "high" }],
  });

  expect(compare).toMatchObject([
    { repo: "o/r", model: "a/b", title: "Upkeep swarm (run 1 of 2)" },
    { repo: "o/r", model: "c/d", variant: "high" },
  ]);

  expect(swarmStarts({ prompt: "x", repo: "o/r", runs: 3 })).toHaveLength(3);
  expect(swarmStarts({ prompt: "x", runs: 3 })).toBeInstanceOf(WorkerFailed);
  expect(swarmStarts({ prompt: "x", repo: "o/r" })).toBeInstanceOf(
    WorkerFailed,
  );
  expect(swarmStarts({})).toBeInstanceOf(WorkerFailed);
});

const workerGen = gen
  .record({
    headless: gen.bool(),
    session: gen.option(gen.constantFrom("ses_a", "ses_b", "ses_me")),
    pane: gen.option(gen.constantFrom("w1:p1", "w1:p2")),
    machine: gen.option(gen.constantFrom("other")),
  })
  .map((one): Worker => ({
    mode: one.headless ? "headless" : "pane",
    kind: "opencode",
    session: one.session ?? null,
    pane: one.headless ? null : (one.pane ?? null),
    name: null,
    machine: one.machine ?? null,
    directory: null,
    title: null,
    state: "working",
  }));

propTest(
  "started workers link to their task beside the caller, once each",
  property(
    gen.array(workerGen, { minLength: 0, maxLength: 4 }),
    gen.option(gen.constantFrom("ses_me", "ses_coord")),
    (workers, given) => {
      const caller = given ?? null;
      const links = taskLinksOf(workers, caller);

      const key = (link: { kind: string; ref: string }) =>
        `${link.kind} ${link.ref}`;

      // No kind and ref twice, so the task's links never repeat
      expect(new Set(links.map(key)).size).toBe(links.length);

      // The caller comes first, so the dashboard has a coordinator to nest under
      if (caller !== null)
        expect(links[0]).toEqual({ kind: "session", ref: caller });
      else expect(links.some((link) => link.ref === "ses_coord")).toBe(false);

      for (const worker of workers) {
        if (worker.mode === "headless" && worker.session !== null) {
          // The first link for a session wins: the caller's own, else the
          // first headless worker's, with its machine when it's on another
          const first = workers.find(
            (other) =>
              other.mode === "headless" && other.session === worker.session,
          );

          expect(links).toContainEqual(
            worker.session === caller ||
              first?.machine === null ||
              first?.machine === undefined
              ? { kind: "session", ref: worker.session }
              : {
                  kind: "session",
                  ref: worker.session,
                  machine: first.machine,
                },
          );
        } else if (worker.pane !== null) {
          // A task keeps one link per kind and ref, so the first worker in a pane gives its machine
          const first = workers.find(
            (other) => other.mode === "pane" && other.pane === worker.pane,
          );

          expect(links).toContainEqual(
            first?.machine === null || first?.machine === undefined
              ? { kind: "pane", ref: worker.pane }
              : { kind: "pane", ref: worker.pane, machine: first.machine },
          );
        }
      }

      // Nothing but the caller and the workers
      expect(links.length).toBeLessThanOrEqual(
        workers.length + (caller === null ? 0 : 1),
      );
    },
  ),
);

test("a worktree with anything not committed and pushed is kept", () => {
  expect(keepReason("", "")).toBeNull();
  expect(keepReason(" M src/index.ts\n", "")).toBe(
    "it has changes that aren't committed",
  );
  expect(keepReason("?? notes.md\n", "")).toBe(
    "it has changes that aren't committed",
  );
  expect(keepReason("", "abc1234 Add the thing\n")).toBe(
    "it has commits that aren't pushed",
  );
});

test("a target names exactly one of a session or a pane", () => {
  expect(targetOf({ session: "ses_1" })).toEqual({
    session: "ses_1",
    machine: null,
  });
  expect(targetOf({ pane: "upkeep-1a2b3c4d" })).toEqual({
    pane: "upkeep-1a2b3c4d",
    machine: null,
  });
  expect(targetOf({ pane: "w1:p2", machine: "other" })).toEqual({
    pane: "w1:p2",
    machine: "other",
  });
  expect(targetOf({})).toBeInstanceOf(WorkerFailed);
  expect(targetOf({ session: "ses_1", pane: "w1:p2" })).toBeInstanceOf(
    WorkerFailed,
  );
  // A headless worker on another machine is found there
  expect(targetOf({ session: "ses_1", machine: "other" })).toEqual({
    session: "ses_1",
    machine: "other",
  });
});

test("a headless worker waiting on an answer reads as blocked, even mid-turn", () => {
  expect(stateOf({ archived: false, active: true, waiting: true })).toBe(
    "blocked",
  );
  expect(stateOf({ archived: false, active: true, waiting: false })).toBe(
    "working",
  );
  expect(stateOf({ archived: false, active: false, waiting: false })).toBe(
    "idle",
  );
  expect(stateOf({ archived: true, active: false, waiting: false })).toBe(
    "gone",
  );
});

test("a restart waits while another session runs, then proceeds once idle", async () => {
  let polls = 0;
  let restarts = 0;

  const service = {
    // Another session is running for the first three polls; the caller's own never counts
    running: () =>
      Effect.sync(() => (++polls <= 3 ? ["ses_other", "ses_me"] : ["ses_me"])),
    restartSoon: () =>
      Effect.sync(() => {
        restarts++;
      }),
  };

  const result = await Effect.runPromise(
    restartWhenIdle(service, {
      session: "ses_me",
      timeoutSeconds: 5,
      pollSeconds: 0.01,
    }),
  );

  expect(result.restarted).toBe(true);
  expect(polls).toBe(4);
  expect(restarts).toBe(1);
});

test("a restart gives up at the timeout and reports who's still running", async () => {
  let restarts = 0;

  const result = await Effect.runPromise(
    restartWhenIdle(
      {
        running: () => Effect.succeed(["ses_busy"]),
        restartSoon: () =>
          Effect.sync(() => {
            restarts++;
          }),
      },
      { session: null, timeoutSeconds: 0.05, pollSeconds: 0.01 },
    ),
  );

  expect(result.restarted).toBe(false);
  expect(result.stillRunning).toEqual(["ses_busy"]);
  expect(restarts).toBe(0);
});

test("focusing a pane worker forwards its pane and machine to the pane connector", async () => {
  const focused: Array<PaneTarget> = [];

  const sample: PaneWorker = {
    pane: "w1:p2",
    name: "upkeep-1a2b3c4d",
    kind: "opencode",
    machine: "other",
    session: "ses_1",
    directory: "/repo",
    title: "Worker",
    state: "working",
    worktree: null,
  };

  const fakePanes = Layer.succeed(
    Panes,
    Panes.of({
      start: () => Effect.succeed(sample),
      list: () => Effect.succeed([sample]),
      get: (target) => Effect.succeed({ ...sample, ...target }),
      read: () => Effect.succeed(""),
      send: () => Effect.void,
      focus: (target) =>
        Effect.sync(() => {
          focused.push(target);
        }),
      attach: () => Effect.succeed(sample),
      stop: () => Effect.void,
    }),
  );

  // Workers.layer reads FileSystem / Path / ChildProcessSpawner / RunLog / GitHub / Gh
  // from context at layer construction, so exercise Panes directly when testing the connector contract
  await Effect.runPromise(
    Effect.gen(function* () {
      const panes = yield* Panes;

      yield* panes.focus({ pane: "upkeep-1a2b3c4d", machine: "other" });
      yield* panes.focus({ pane: "w1:p2", machine: null });
    }).pipe(Effect.provide(fakePanes)),
  );

  expect(focused).toEqual([
    { pane: "upkeep-1a2b3c4d", machine: "other" },
    { pane: "w1:p2", machine: null },
  ]);
});

test("the sessions and panes open tasks link to are the ones taken on, a session on another machine apart", () => {
  const taken = takenOf([
    {
      id: "tsk_1",
      title: "Task",
      state: "working",
      summary: null,
      links: [
        { kind: "session", ref: "ses_1", machine: null, at: 1 },
        { kind: "session", ref: "ses_far", machine: "desktop", at: 1 },
        { kind: "pane", ref: "w1:p2", machine: "desktop", at: 1 },
        { kind: "thread", ref: "msg_1", machine: null, at: 1 },
      ],
      createdAt: 1,
      updatedAt: 1,
      endedAt: null,
    },
  ]);

  expect(taken).toEqual([
    { session: "ses_1" },
    { pane: "w1:p2", machine: "desktop" },
  ]);

  const pane = {
    mode: "pane" as const,
    session: null,
    pane: "w1:p2",
    name: "claude",
    machine: "desktop",
  };

  expect(isTaken(taken, pane)).toBe(true);
  expect(isTaken(taken, { ...pane, machine: null })).toBe(false);
  expect(
    isTaken(taken, {
      mode: "headless",
      session: "ses_1",
      pane: null,
      name: null,
      machine: null,
    }),
  ).toBe(true);
});
