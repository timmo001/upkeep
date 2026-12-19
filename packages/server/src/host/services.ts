/**
 * The services behind the host's routes, put together once for the binary
 * and the system harness: each landed service's `layerSql` over the store,
 * so far Infra, the Log, Work, Held, Checks, Coordinators with its hooks,
 * Automations with its hooks (Runs fills in Try it and run times; the Wiki,
 * S10, fills in saving when it lands), Machines and its worker channel, and
 * Runs over the channel and the work-time calendar. The handlers both ways
 * in serve (`rpc.ts`) are built here too: the RPC route and each worker's
 * channel take them from this layer. `Secrets`, the `FileSystem` Automations
 * reads the wiki's definitions with and the `ChildProcessSpawner` the
 * work-time command runs on are the caller's: real random bytes in the
 * binary, Effect's `Random` under Tear.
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
import * as Runs from "../runs/Sql.ts";
import * as WorkTimeCalendar from "../runs/WorkTimeCalendar.ts";
import { layerSql as infra } from "../settings/Sql.ts";
import * as Work from "../work/Sql.ts";
import * as Rpc from "./rpc.ts";

const services = Runs.layerSql.pipe(
  Layer.provideMerge(
    Layer.mergeAll(WorkTimeCalendar.layer, Machines.layerChannel),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      infra,
      Checks.layerSql,
      Automations.layerSql,
      Machines.layerService,
    ),
  ),
  Layer.provideMerge(AutomationHooks.layer),
  Layer.provideMerge(Coordinators.layerSql),
  Layer.provideMerge(Hooks.layer),
  Layer.provideMerge(Held.layerSql),
  Layer.provideMerge(Work.layerSql),
  Layer.provideMerge(Log.layerSql),
);

export const layer = Rpc.handlers.pipe(Layer.provideMerge(services));
