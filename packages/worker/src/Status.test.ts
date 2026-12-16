/**
 * Properties of the status a service monitor reads: it never says the worker
 * is busy, so a routine run isn't announced as ongoing work, and a run going
 * shows only in its summary, never in its health.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { report, type State } from "./Status";

const jobs = gen.array(gen.constantFrom("bump", "deps", "wiki", "heal"), {
  maxLength: 3,
});

const state = gen.record({
  running: jobs,
  last: gen.option(
    gen.record({ job: gen.constantFrom("bump", "ci"), failed: gen.bool() }),
  ),
  reachable: gen.bool(),
  parked: jobs,
  asking: gen.int({ min: 0, max: 3 }),
  missing: gen.array(gen.constantFrom("opencode2", "gh"), { maxLength: 2 }),
  quiet: gen.bool(),
  limited: gen.option(gen.int({ min: 0, max: 10 })),
  outage: gen.array(gen.constantFrom("Actions", "Git"), { maxLength: 2 }),
});

propTest(
  "the status never reports the worker busy, and a run going changes only its summary",
  property(state, (status: State, cx) => {
    cx.collect(status.running.length > 0 ? "running" : "idle");

    const shown = report(status);
    const idle = report({ ...status, running: [] });

    expect(Object.keys(shown).toSorted()).toEqual(["health", "summary"]);
    expect(shown.health).toBe(idle.health);

    if (status.reachable && status.running.length > 0)
      expect(shown.summary).toStartWith(`Running ${status.running.join(", ")}`);
  }),
);
