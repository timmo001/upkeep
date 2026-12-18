/**
 * The services behind the host's routes, put together once for the binary
 * and the system harness: each landed service's `layerSql` over the store,
 * so far Infra, the Log, Work, Held, Checks, Coordinators with its hooks,
 * Automations with its hooks (which Runs, S7, and the Wiki, S10, fill in when
 * they land) and Machines. Machines' worker channel serves each connection
 * the same RPC group and handlers as the RPC route (`rpc.ts`), so the
 * handlers are built here too and the route takes them from this layer.
 * `Secrets` and the `FileSystem` Automations reads the wiki's definitions with
 * are the caller's: real random bytes in the binary, Effect's `Random` under
 * Tear.
 */
import { Layer } from "effect";
import * as AutomationHooks from "../automations/Hooks.ts";
import * as Automations from "../automations/Sql.ts";
import * as Checks from "../checks/Sql.ts";
import * as Coordinators from "../coordinators/Sql.ts";
import * as Hooks from "../coordinators/Hooks.ts";
import * as Held from "../held/Sql.ts";
import * as Log from "../log/Sql.ts";
import * as Machines from "../machines/Sql.ts";
import { layerSql as infra } from "../settings/Sql.ts";
import * as Work from "../work/Sql.ts";
import * as Rpc from "./rpc.ts";

const services = Layer.mergeAll(
  infra,
  Checks.layerSql,
  Automations.layerSql,
  Machines.layerService,
).pipe(
  Layer.provideMerge(AutomationHooks.layer),
  Layer.provideMerge(Coordinators.layerSql),
  Layer.provideMerge(Hooks.layer),
  Layer.provideMerge(Held.layerSql),
  Layer.provideMerge(Work.layerSql),
  Layer.provideMerge(Log.layerSql),
);

export const layer = Machines.layerChannel(Rpc.group).pipe(
  Layer.provideMerge(Rpc.handlers),
  Layer.provideMerge(services),
);
