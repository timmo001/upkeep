/** Where a run's own agent may start, and what it says when it can't. */
import { AutomationId, MachineId, type RunId } from "@upkeep/api/ids";
import * as Runs from "@upkeep/api/runs/Service";
import { Fired } from "@upkeep/api/runs/Schema";
import type { StartSpec } from "@upkeep/api/sessions/Schema";
import { Service } from "@upkeep/api/sessions/Service";
import { expect, test } from "bun:test";
import { Duration, Effect, Fiber, Predicate, type Layer } from "effect";
import { TestClock } from "effect/testing";
import { Fixture as RunsFixture, definitionOf } from "../runs/testing.ts";
import { Fixture, layer, type ConnectOptions } from "./testing.ts";

type Services = Layer.Success<ReturnType<typeof layer>>;

const run = <A, E>(body: Effect.Effect<A, E, Services>) =>
  Effect.runPromise(body.pipe(Effect.provide(layer())));

const alpha = MachineId.make("alpha");
const beta = MachineId.make("beta");

const settle = Effect.gen(function* () {
  yield* TestClock.adjust("4 seconds");

  for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
});

const agent = (run?: RunId, machine?: MachineId): StartSpec => ({
  title: "Read the disk report",
  role: "builder",
  why: "The check found something",
  prompt: "go",
  runner: "headless",
  ...(run !== undefined && { run }),
  ...(machine !== undefined && { machine }),
});

const outcome = (spec: StartSpec) =>
  Service.use((sessions) => sessions.start(spec)).pipe(
    Effect.match({
      onSuccess: (session) => `on ${session.machine}`,
      onFailure: (error) =>
        Predicate.isTagged(error, "NoRunner")
          ? (error.why ?? "NoRunner")
          : error._tag,
    }),
  );

const queued = Effect.gen(function* () {
  const runs = yield* Runs.Service;

  const found = yield* runs.queue({
    automation: AutomationId.make("noop"),
    fired: Fired.cases.ByHand.make({ by: "cli" }),
  });

  if (found.run === undefined)
    return yield* Effect.die("the run wasn't queued");

  return found.run.id;
});

const runningOn = (machine: MachineId) =>
  Effect.gen(function* () {
    const runs = yield* Runs.Service;
    const id = yield* queued;
    const [claim] = yield* runs.claim({ machine, lanes: 1 });

    if (claim?.id !== id) return yield* Effect.die("the run wasn't claimed");

    yield* runs.progress({ key: `${id}:0`, run: id, machine, step: 0 });

    return id;
  });

/** A run on each of alpha and beta, one still waiting, then alpha placed as asked. */
const placedWith = (placement: ConnectOptions) =>
  Effect.gen(function* () {
    const fixture = yield* Fixture;
    // Runs claims from a list of machines of its own
    const claimers = yield* RunsFixture;

    yield* claimers.put(definitionOf());
    yield* claimers.connect("alpha");
    yield* fixture.connect("alpha");

    const own = yield* runningOn(alpha);

    yield* claimers.connect("beta");
    yield* fixture.connect("beta");

    const elsewhere = yield* runningOn(beta);
    const waiting = yield* queued;

    yield* fixture.connect("alpha", placement);

    return { fixture, own, elsewhere, waiting };
  });

const refusal = (why: string) => `alpha can't run the agent: ${why}`;

for (const takesRuns of [true, false])
  for (const takesSessions of [true, false])
    test(`with takesRuns ${takesRuns} and takesSessions ${takesSessions}, a run's own agent starts and anything else goes by takesSessions`, async () => {
      const result = await run(
        Effect.gen(function* () {
          const { own, elsewhere, waiting } = yield* placedWith({
            takesRuns,
            takesSessions,
          });

          return {
            own: yield* outcome(agent(own, alpha)),
            another: yield* outcome(agent(elsewhere, alpha)),
            waiting: yield* outcome(agent(waiting, alpha)),
            ordinary: yield* outcome(agent(undefined, alpha)),
          };
        }),
      );

      const bySessions = takesSessions
        ? "on alpha"
        : refusal("it takes no sessions");

      expect(result).toEqual({
        own: "on alpha",
        another: bySessions,
        waiting: bySessions,
        ordinary: takesSessions ? "on alpha" : "on beta",
      });
    });

test("a run's own agent isn't held by a machine's limit on agents", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { fixture, own } = yield* placedWith({});

      // Nowhere else for an ordinary start to go
      yield* fixture.report("beta", {
        placement: {
          lanes: 2,
          takesRuns: true,
          takesSessions: false,
          herdrHome: false,
        },
      });

      yield* fixture.report("alpha", {
        placement: {
          lanes: 2,
          takesRuns: true,
          takesSessions: true,
          herdrHome: false,
          agents: 1,
        },
      });

      const first = yield* Service.use((sessions) =>
        sessions.start(agent(undefined, alpha)),
      );

      const ordinary = yield* Service.use((sessions) =>
        sessions.start(agent(undefined, alpha)),
      );

      const theirs = yield* Service.use((sessions) =>
        sessions.start(agent(own, alpha)),
      );

      return [first.queued, ordinary.queued, theirs.queued];
    }),
  );

  expect(result).toEqual([undefined, true, undefined]);
});

test("a machine that takes no sessions still refuses a run's agent that names no machine", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { fixture, own } = yield* placedWith({ takesSessions: false });

      yield* fixture.connect("beta", { takesSessions: false });

      return yield* outcome(agent(own));
    }),
  );

  expect(result).toBe("NoRunner");
});

test("a run's agent gets a fresh session on its machine, and waits for a link that has just dropped", async () => {
  const result = await run(
    Effect.gen(function* () {
      const sessions = yield* Service;

      const { fixture, own } = yield* placedWith({
        takesRuns: false,
        takesSessions: false,
      });

      const first = yield* sessions.start(agent(own, alpha));

      const next = yield* sessions.fresh({
        session: first.id,
        handover: "carry on",
      });

      yield* fixture.disconnect("alpha");

      const waiting = yield* Effect.forkChild(outcome(agent(own, alpha)));

      yield* settle;
      yield* fixture.connect("alpha", {
        takesRuns: false,
        takesSessions: false,
      });
      yield* settle;

      return { next: next.machine, back: yield* Fiber.join(waiting) };
    }),
  );

  expect(result).toEqual({ next: alpha, back: "on alpha" });
});

test("a run's agent says when its machine isn't connected or has no OpenCode", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { fixture, own } = yield* placedWith({ runners: [] });

      const without = yield* outcome(agent(own, alpha));

      yield* fixture.disconnect("alpha", Duration.minutes(10));

      return { without, away: yield* outcome(agent(own, alpha)) };
    }),
  );

  expect(result).toEqual({
    without: refusal("it has no OpenCode"),
    away: refusal("it isn't connected"),
  });
});
