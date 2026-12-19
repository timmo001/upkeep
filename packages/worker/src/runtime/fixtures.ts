/**
 * Values the runtime's tests share: ids, a claimed run with its steps, and
 * the `CurrentRun` a step sees.
 */
import type { Definition } from "@upkeep/api/automations/Schema";
import { Trigger } from "@upkeep/api/automations/Schema";
import { AutomationId, CoordinatorId, MachineId, RunId } from "@upkeep/api/ids";
import { Fired } from "@upkeep/api/runs/Schema";
import type { Run } from "@upkeep/api/runs/Schema";
import { StepCall } from "@upkeep/api/steps";
import { DateTime, Schema } from "effect";
import type { Current } from "./Steps.ts";

export const runId = Schema.decodeUnknownSync(RunId);
export const machineId = Schema.decodeUnknownSync(MachineId);
export const automationId = Schema.decodeUnknownSync(AutomationId);
export const coordinatorId = Schema.decodeUnknownSync(CoordinatorId);

export const at = (millis: number) => DateTime.makeUnsafe(millis);

export interface RunSpec {
  readonly id: string;
  readonly automation?: string;
  readonly steps?: ReadonlyArray<StepCall>;
  readonly machine?: string | undefined;
  /** The machine holding the lease. */
  readonly holder?: string;
  readonly attempt?: number;
  readonly leaseUntil: number;
  readonly hold?: boolean;
}

const noop: StepCall = StepCall.cases.noop.make({});

/** A run as `runs.claim` returns it: leased, with its definition and bound steps. */
export const claimedRun = (spec: RunSpec): Run => {
  const steps: Definition["steps"] = [
    spec.steps?.[0] ?? noop,
    ...(spec.steps?.slice(1) ?? []),
  ];

  const automation = automationId(spec.automation ?? "noop-automation");

  const run: Run = {
    id: runId(spec.id),
    automation,
    spec: "spec-1",
    definition: {
      id: automation,
      title: "A test automation",
      description: "",
      coordinator: coordinatorId("general"),
      enabled: true,
      triggers: [Trigger.cases.ByHand.make({})],
      when: "any-time",
      coalesce: "none",
      steps,
    },
    steps,
    bindings: {},
    coordinator: coordinatorId("general"),
    fired: Fired.cases.ByHand.make({ by: "cli" }),
    merged: 0,
    state: "leased",
    hold: spec.hold ?? false,
    queuedAt: at(0),
    lease: {
      machine: machineId(spec.holder ?? spec.machine ?? "worker-a"),
      until: at(spec.leaseUntil),
      attempt: spec.attempt ?? 1,
    },
  };

  return spec.machine === undefined
    ? run
    : Object.assign({}, run, { machine: machineId(spec.machine) });
};

/** What a step sees, for a step run outside the executor. */
export const makeCurrent = (
  run: Run,
  step: Current["step"],
  previous: Current["previous"] = [],
): Current => ({
  run,
  step,
  index: 0,
  automation: run.automation,
  coordinator: run.coordinator,
  machine: machineId("worker-a"),
  fired: run.fired,
  bindings: run.bindings,
  hold: run.hold,
  previous,
});
