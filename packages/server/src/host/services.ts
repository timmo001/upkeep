/**
 * The services behind the host's routes, put together once for the binary
 * and the system harness: each landed service's `layerSql` over the store,
 * so far Infra, the Log, Work and Coordinators with its hooks. `Secrets` is
 * the caller's: real random bytes in the binary, Effect's `Random` under
 * Tear. Held is Coordinators' in-memory stand-in until S5 merges; the
 * integrator swaps it for S5's `layerSql` then.
 */
import { Layer } from "effect";
import * as Coordinators from "../coordinators/Sql.ts";
import * as Hooks from "../coordinators/Hooks.ts";
import { heldStandIn, recorder } from "../coordinators/stand-ins.ts";
import * as Log from "../log/Sql.ts";
import { layerSql as infra } from "../settings/Sql.ts";
import * as Work from "../work/Sql.ts";

export const layer = Layer.mergeAll(infra, Coordinators.layerSql).pipe(
  Layer.provideMerge(Hooks.layer),
  Layer.provideMerge(heldStandIn.pipe(Layer.provide(recorder))),
  Layer.provideMerge(Work.layerSql),
  Layer.provideMerge(Log.layerSql),
);
