/**
 * The services behind the host's routes, put together once for the binary
 * and the system harness: each landed service's `layerSql` over the store,
 * so far Infra, the Log, Work, Held, Checks and Coordinators with its hooks.
 * `Secrets` is the caller's: real random bytes in the binary, Effect's
 * `Random` under Tear.
 */
import { Layer } from "effect";
import * as Checks from "../checks/Sql.ts";
import * as Coordinators from "../coordinators/Sql.ts";
import * as Hooks from "../coordinators/Hooks.ts";
import * as Held from "../held/Sql.ts";
import * as Log from "../log/Sql.ts";
import { layerSql as infra } from "../settings/Sql.ts";
import * as Work from "../work/Sql.ts";

export const layer = Layer.mergeAll(
  infra,
  Coordinators.layerSql,
  Checks.layerSql,
).pipe(
  Layer.provideMerge(Hooks.layer),
  Layer.provideMerge(Held.layerSql),
  Layer.provideMerge(Work.layerSql),
  Layer.provideMerge(Log.layerSql),
);
