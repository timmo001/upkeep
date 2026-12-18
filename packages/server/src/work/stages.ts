/**
 * The stage rules, a pure module: which stage lists and flows are allowed, and
 * where a piece of work moves on to. Stages are always in the order research,
 * spec, build, review; work has only the ones it needs, and the flow's skip
 * boxes must agree with them.
 */
import type { Flow, Link, Stage, State } from "@upkeep/api/work/Schema";

const order: ReadonlyArray<Stage> = ["research", "spec", "build", "review"];

/** A stage's place in the canonical order. */
export const rank = (stage: Stage) => order.indexOf(stage);

/**
 * The first stage that breaks the rules: a repeat, one out of order, research
 * when the flow skips it, or review when the flow skips it. Absent when the
 * stages are allowed.
 */
export const offendingStage = (
  stages: ReadonlyArray<Stage>,
  flow: Flow,
): Stage | undefined => {
  let last = -1;

  for (const stage of stages) {
    if (rank(stage) <= last) return stage;

    if (stage === "research" && flow.research === "none") return stage;

    if (stage === "review" && !flow.review) return stage;

    last = rank(stage);
  }

  return undefined;
};

/** The stage after `current`, or none past the last one the work has. */
export const nextStage = (
  stages: ReadonlyArray<Stage>,
  current: Stage | undefined,
): Stage | undefined =>
  current === undefined
    ? undefined
    : stages.find((stage) => rank(stage) > rank(current));

/** Whether `stage` is the current one or later, so moving to it never goes back. */
export const notBefore = (current: Stage | undefined, stage: Stage) =>
  current === undefined || rank(stage) >= rank(current);

export interface Position {
  readonly stage: Stage | undefined;
  readonly state: State;
}

/**
 * One move forward: to the next stage the work has, or past the last (or with
 * none) to review with no stage. Work still in the backlog or waiting on him
 * becomes in progress once it moves stage.
 */
export const advanced = (
  stages: ReadonlyArray<Stage>,
  position: Position,
  to?: Stage,
): Position => {
  const stage = to ?? nextStage(stages, position.stage);

  if (stage === undefined) return { stage: undefined, state: "review" };

  return {
    stage,
    state:
      position.state === "backlog" || position.state === "todo"
        ? "in-progress"
        : position.state,
  };
};

/** Two links are equal when they have the same tag and the same fields. */
export const sameLink = (a: Link, b: Link) => {
  const left = Object.entries(a);
  const right = new Map(Object.entries(b));

  return (
    left.length === right.size &&
    left.every(([key, value]) => right.get(key) === value)
  );
};
