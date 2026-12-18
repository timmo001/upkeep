/**
 * The Automations service: definitions read from the wiki's
 * `automations/*.md`, validated, indexed and cached in the store, with their
 * live on/off state, and Try it, which runs one through the gate with every
 * output held. The server implements it in `server/src/automations/`.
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
  SetEnabled,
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
  readonly setEnabled: (
    input: SetEnabled,
  ) => Effect.Effect<Automation, AutomationNotFound>;
  /** Queues a held run: the gate decides as for any run, outputs are held. */
  readonly tryIt: (input: TryIt) => Effect.Effect<Queued, AutomationNotFound>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/automations/Service",
) {}
