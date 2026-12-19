/**
 * The services behind the host's routes, put together once for the binary
 * and the system harness: each landed service's `layerSql` over the store,
 * so far Infra, the Log, Work, Held, Checks, Coordinators with its hooks,
 * Automations with its hooks (Runs fills in Try it and run times; the Wiki,
 * S10, fills in saving when it lands), Machines and its worker channel, Runs
 * over the channel and the work-time calendar, Sessions over Runs and the
 * channel (filling in the coordinator hooks' wake and fresh session), Live
 * over Sessions, Runs and Checks, the Inbox over Sessions, Held and the
 * channel's doors, and GitHub and the Notifier
 * over all of them, reaching GitHub over its own `fetch` client (kept inside,
 * so a caller's `HttpClient` is never replaced). The
 * handlers both ways in serve (`rpc.ts`) are built here too: the RPC route
 * and each worker's channel take them from this layer.
 *
 * The caller provides `Secrets`, the `FileSystem` Automations reads the
 * wiki's definitions with, the `ChildProcessSpawner` the work-time command
 * runs on, and `GitHubConfig`: real random bytes and the environment's
 * GitHub App, token and events queue in the binary; Effect's `Random` and no
 * GitHub at all under Tear and the tests. The events queue's poller isn't
 * here: the binary starts it (`github/Queue.ts`), so nothing else polls.
 */
import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import * as AutomationHooks from "../automations/Hooks.ts";
import * as Automations from "../automations/Sql.ts";
import * as Checks from "../checks/Sql.ts";
import * as Coordinators from "../coordinators/Sql.ts";
import * as Hooks from "../coordinators/Hooks.ts";
import * as GitHubSearch from "../github/Search.ts";
import * as GitHub from "../github/Sql.ts";
import * as GitHubTokens from "../github/Tokens.ts";
import * as Held from "../held/Sql.ts";
import * as Inbox from "../inbox/Sql.ts";
import * as Live from "../live/Live.ts";
import * as Log from "../log/Sql.ts";
import * as Machines from "../machines/Sql.ts";
import * as Push from "../notifier/Push.ts";
import * as Notifier from "../notifier/Sql.ts";
import * as Runs from "../runs/Sql.ts";
import * as WorkTimeCalendar from "../runs/WorkTimeCalendar.ts";
import * as Sessions from "../sessions/Sql.ts";
import { layerSql as infra } from "../settings/Sql.ts";
import * as Work from "../work/Sql.ts";
import * as Rpc from "./rpc.ts";

const services = Layer.mergeAll(GitHub.layerSql, Notifier.layerSql).pipe(
  Layer.provideMerge(
    Layer.mergeAll(GitHubTokens.layer, GitHubSearch.layer, Push.layerWebPush),
  ),
  Layer.provide(FetchHttpClient.layer),
  Layer.provideMerge(Layer.mergeAll(Live.layer, Inbox.layerSql)),
  Layer.provideMerge(Sessions.layerSql),
  Layer.provideMerge(Runs.layerSql),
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
