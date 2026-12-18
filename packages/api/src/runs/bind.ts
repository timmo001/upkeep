/**
 * Binding, a pure module: a firing's `Bindings`, and the definition's steps
 * with them filled in. Runs calls it when it queues a run, so a claimed run
 * carries its steps ready to run. Named here for the Runs part (S7) to
 * implement and property-test; the definition parser (S6) reads `bindable`
 * to check that a step left unfilled has a trigger that can fill it.
 *
 * `bindingsOf` takes each field from the firing as it carries it: a GitHub
 * event's repository, commit, branch, pull request, workflow, package,
 * version and actor; an Upkeep event's repository, package, version and
 * payload; by hand and Try it, what he gave. A schedule binds nothing.
 *
 * `bind` fills only the `bindable` fields a step leaves out, never one the
 * definition set, and fails naming the first step and field still unset.
 */
import type { Result } from "effect";
import type { Bindings, BoundCall, StepCall } from "../steps.ts";
import type { Fired } from "./Schema.ts";

export type BindingsOf = (fired: Fired) => Bindings;

export interface Unbound {
  readonly step: number;
  readonly field: string;
}

export type Bind = (
  steps: readonly [StepCall, ...Array<StepCall>],
  bindings: Bindings,
) => Result.Result<readonly [BoundCall, ...Array<BoundCall>], Unbound>;
