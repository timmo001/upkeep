/**
 * The services behind the host's routes, put together once for the binary
 * and the system harness: each landed service's `layerSql` over the store,
 * so far Infra, the Log and Coordinators with its hooks. `Secrets` is the
 * caller's: real random bytes in the binary, Effect's `Random` under Tear.
 * Work and Held are Coordinators' in-memory stand-ins until S3 and S5
 * merge; the integrator swaps each for its `layerSql` then.
 */
import { Layer } from "effect";
import * as Coordinators from "../coordinators/Sql.ts";
import * as Hooks from "../coordinators/Hooks.ts";
import {
  heldStandIn,
  recorder,
  workStandIn,
} from "../coordinators/stand-ins.ts";
import * as Log from "../log/Sql.ts";
import { layerSql as infra } from "../settings/Sql.ts";

const pending = Layer.mergeAll(workStandIn, heldStandIn).pipe(
  Layer.provide(recorder),
);

export const layer = Layer.mergeAll(infra, Coordinators.layerSql).pipe(
  Layer.provideMerge(Hooks.layer),
  Layer.provideMerge(pending),
  Layer.provideMerge(Log.layerSql),
);
