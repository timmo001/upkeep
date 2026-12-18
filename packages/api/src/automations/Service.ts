/**
 * The Automations service: definitions read from the wiki's
 * `automations/*.md`, validated, indexed and cached in the store, with their
 * live on/off state; saving an edited definition back to the wiki; Try it,
 * which runs one through the gate with every output held; and the state
 * each automation's steps keep between runs. The server implements it in
 * `server/src/automations/`.
 */
import { Context, type Effect } from "effect";
import type { Queued } from "../runs/Schema.ts";
import type {
  Automation,
  AutomationFilter,
  AutomationNotFound,
  AutomationRef,
  Definition,
  InvalidDefinition,
  Reloaded,
  Save,
  SaveFailed,
  SetEnabled,
  SetState,
  StateNotFound,
  StateOf,
  StateRef,
  StepState,
  TryIt,
  Validate,
} from "./Schema.ts";

export interface Interface {
  readonly list: (
    input: AutomationFilter,
  ) => Effect.Effect<ReadonlyArray<Automation>>;
  readonly get: (
    input: AutomationRef,
  ) => Effect.Effect<Automation, AutomationNotFound>;
  /** Re-reads every definition from the wiki checkout. */
  readonly reload: () => Effect.Effect<Reloaded>;
  readonly validate: (
    input: Validate,
  ) => Effect.Effect<Definition, InvalidDefinition>;
  /** Validates, writes the file through the wiki as his own change, then reloads it. */
  readonly save: (
    input: Save,
  ) => Effect.Effect<Automation, InvalidDefinition | SaveFailed>;
  readonly setEnabled: (
    input: SetEnabled,
  ) => Effect.Effect<Automation, AutomationNotFound>;
  /** Queues a held run: the gate decides as for any run, outputs are held. */
  readonly tryIt: (input: TryIt) => Effect.Effect<Queued, AutomationNotFound>;
  /** One key of an automation's step state. */
  readonly state: (input: StateRef) => Effect.Effect<StepState, StateNotFound>;
  readonly states: (input: StateOf) => Effect.Effect<ReadonlyArray<StepState>>;
  readonly setState: (
    input: SetState,
  ) => Effect.Effect<StepState, AutomationNotFound>;
  readonly clearState: (input: StateRef) => Effect.Effect<void>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/automations/Service",
) {}
