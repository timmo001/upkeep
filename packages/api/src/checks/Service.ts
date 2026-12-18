/**
 * The Checks service: test, lint and suite runs reported by whoever ran
 * them, with freshness. Before running a suite, an agent asks `fresh`; after,
 * it reports. CI results count once Upkeep sees them. The server implements
 * it in `server/src/checks/`, with the pure freshness rule beside it.
 */
import { Context, type Effect } from "effect";
import type {
  Check,
  CheckFilter,
  CheckNotFound,
  FinishCheck,
  FreshQuery,
  Freshness,
  StartCheck,
} from "./Schema.ts";

export interface Interface {
  readonly start: (input: StartCheck) => Effect.Effect<Check>;
  readonly finish: (input: FinishCheck) => Effect.Effect<Check, CheckNotFound>;
  readonly fresh: (input: FreshQuery) => Effect.Effect<Freshness>;
  readonly list: (input: CheckFilter) => Effect.Effect<ReadonlyArray<Check>>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/checks/Service",
) {}
