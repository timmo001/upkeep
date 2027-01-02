/**
 * The executor against the stand-in server: a step the run carries unbound,
 * or one this worker has no registration for, still reports `progress` end
 * after its start, so the server's step list doesn't show it forever running,
 * and the run finishes failed. A worker stopped with a run in hand hands it
 * back to the queue.
 */
import { defineStep, StepCall, StepFailed } from "@upkeep/api/steps";
import { expect, test } from "bun:test";
import { Effect } from "effect";
import { offering, startHarness, queueRun } from "./harness.ts";
import { OnSuccess, registerSteps } from "./Steps.ts";
import { HandBack } from "./HandBack.ts";

const failedStepReports = async (call: StepCall) => {
  const harness = await startHarness(offering);

  try {
    queueRun(harness.sim, "run_1", [call]);

    await harness.settle();
    await harness.tick(2);

    return {
      progress: harness.sim.progress.map((entry) => entry.key),
      finishes: harness.sim.finishes.map((entry) => entry.result),
    };
  } finally {
    await harness.close();
  }
};

test("a step that came unbound reports its end", async () => {
  const seen = await failedStepReports(StepCall.cases.sync.make({}));

  expect(seen).toEqual({
    progress: ["run_1:1:0:start", "run_1:1:0:end"],
    finishes: ["failed"],
  });
});

test("a step this worker has no registration for reports its end", async () => {
  const seen = await failedStepReports(StepCall.cases.noop.make({}));

  expect(seen).toEqual({
    progress: ["run_1:1:0:start", "run_1:1:0:end"],
    finishes: ["failed"],
  });
});

const hanging = registerSteps([
  defineStep({
    id: "noop",
    check: () => Effect.never,
    act: () => Effect.never,
  }),
]);

test("a worker told to stop mid-run hands the run back, finishing nothing, before its link closes", async () => {
  const harness = await startHarness(hanging);

  try {
    queueRun(harness.sim, "run_1", [StepCall.cases.noop.make({})]);

    await harness.settle();
    await harness.tick(2);

    const before = harness.sim.finishes.length;

    await harness.stopWorker();
    await harness.settle();

    expect({
      before,
      finishes: harness.sim.finishes.map((entry) => entry.result),
      releases: harness.sim.releases,
      state: harness.sim.runs.map((entry) => entry.state),
    }).toEqual({
      before: 0,
      finishes: [],
      releases: [{ run: "run_1", resume: false }],
      state: ["queued"],
    });
  } finally {
    await harness.close();
  }
});

/** A step that leaves work here for the run's next attempt, then waits for ever. */
const leaving = (id: "noop" | "review-settle") =>
  registerSteps([
    defineStep({
      id,
      check: () =>
        Effect.flatMap(HandBack, (state) => state.leftWork).pipe(
          Effect.andThen(Effect.never),
        ),
      act: () => Effect.never,
    }),
  ]);

const stopped = async (
  steps: ReturnType<typeof leaving>,
  call: StepCall,
  machine?: string,
) => {
  const harness = await startHarness(steps);

  try {
    queueRun(harness.sim, "run_1", [call], machine);

    await harness.settle();
    await harness.tick(2);
    await harness.stopWorker();
    await harness.settle();

    return {
      finishes: harness.sim.finishes.map((entry) => entry.result),
      releases: harness.sim.releases,
    };
  } finally {
    await harness.close();
  }
};

test("a stopping worker pins a run it leaves work for only when the run already had its machine, since it may not come back", async () => {
  const call = StepCall.cases.noop.make({});

  expect(await stopped(leaving("noop"), call)).toEqual({
    finishes: [],
    releases: [{ run: "run_1", resume: false }],
  });

  expect(await stopped(leaving("noop"), call, "worker-a")).toEqual({
    finishes: [],
    releases: [{ run: "run_1", resume: true }],
  });
});

test("a run cut off in review-settle is finished interrupted, never queued again to repeat what it did", async () => {
  expect(
    await stopped(
      leaving("review-settle"),
      StepCall.cases["review-settle"].make({}),
    ),
  ).toEqual({ finishes: ["interrupted"], releases: [] });
});

test("a step is told its lease was lost before it is stopped", async () => {
  const told: Array<boolean> = [];

  const harness = await startHarness(
    registerSteps([
      defineStep({
        id: "noop",
        check: () =>
          Effect.flatMap(HandBack, (state) =>
            Effect.never.pipe(
              Effect.ensuring(
                Effect.map(state.leaseLost, (lost) => {
                  told.push(lost);
                }),
              ),
            ),
          ),
        act: () => Effect.never,
      }),
    ]),
  );

  try {
    queueRun(harness.sim, "run_1", [StepCall.cases.noop.make({})]);

    await harness.settle();

    for (const run of harness.sim.runs) run.state = "stolen";

    await harness.tick(90);

    expect(told).toEqual([true]);
  } finally {
    await harness.close();
  }
});

/** A step whose act drops its call the first time, counting each go. */
const dropping = (id: "noop" | "review-settle", acts: { count: number }) =>
  registerSteps([
    defineStep({
      id,
      check: () =>
        Effect.succeed([{ key: "one", kind: "one", summary: "one" }]),
      act: () =>
        Effect.suspend(() => {
          acts.count++;

          return acts.count === 1
            ? Effect.fail(
                new StepFailed({
                  step: id,
                  message: "dropped",
                  transient: true,
                }),
              )
            : Effect.succeed({
                outcome: "done" as const,
                summary: "done",
                findings: [],
                outputs: [],
                agent: false,
              });
        }),
    }),
  ]);

const afterDrop = async (id: "noop" | "review-settle", call: StepCall) => {
  const acts = { count: 0 };
  const harness = await startHarness(dropping(id, acts));

  try {
    queueRun(harness.sim, "run_1", [call]);

    await harness.settle();
    await harness.tick(120);

    return {
      acts: acts.count,
      finishes: harness.sim.finishes.map((entry) => entry.result),
    };
  } finally {
    await harness.close();
  }
};

test("a dropped call in review-settle's act fails the run rather than acting twice, where another step's act is tried again", async () => {
  expect(
    await afterDrop("review-settle", StepCall.cases["review-settle"].make({})),
  ).toEqual({ acts: 1, finishes: ["failed"] });

  expect(await afterDrop("noop", StepCall.cases.noop.make({}))).toEqual({
    acts: 2,
    finishes: ["done"],
  });
});

test("what a step leaves for a run that goes well is written only when every step after it did", async () => {
  const ran = async (later: "done" | "failed") => {
    const written: Array<string> = [];

    const harness = await startHarness(
      registerSteps([
        defineStep({
          id: "noop",
          check: () =>
            Effect.succeed([{ key: "one", kind: "one", summary: "one" }]),
          act: () =>
            Effect.flatMap(OnSuccess, (onSuccess) =>
              onSuccess(
                Effect.sync(() => {
                  written.push("cursor");
                }),
              ),
            ).pipe(
              Effect.as({
                outcome: "done" as const,
                summary: "done",
                findings: [],
                outputs: [],
                agent: false,
              }),
            ),
        }),
        defineStep({
          id: "review-settle",
          check: () =>
            later === "done"
              ? Effect.succeed([])
              : Effect.fail(
                  new StepFailed({
                    step: "review-settle",
                    message: "no",
                    transient: false,
                  }),
                ),
          act: () => Effect.never,
        }),
      ]),
    );

    try {
      queueRun(harness.sim, "run_1", [
        StepCall.cases.noop.make({}),
        StepCall.cases["review-settle"].make({}),
      ]);

      await harness.settle();

      return written;
    } finally {
      await harness.close();
    }
  };

  expect(await ran("done")).toEqual(["cursor"]);
  expect(await ran("failed")).toEqual([]);
});
