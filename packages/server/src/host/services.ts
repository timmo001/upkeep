/**
 * The services behind the host's routes, put together once for the binary
 * and the system harness: each service's `layerSql` over the store: Infra,
 * the Log, Work, Held, Checks, Coordinators with its hooks, Automations with
 * its hooks, Machines and its worker channel, Runs over the channel and the
 * work-time calendar (filling in Try it and run times), the repositories
 * `dot` lists, Sessions over Runs
 * and the channel (filling in the coordinator hooks' wake and fresh
 * session), Live over Sessions, Runs and Checks, the Inbox over Sessions,
 * Held and the channel's doors, the Wiki over its checkout (filling in
 * Automations' saving, and reloading
 * Automations when a landing changes them), and GitHub and the Notifier
 * over all of them, reaching GitHub over its own `fetch` client (kept inside,
 * so a caller's `HttpClient` is never replaced), and last the brief's
 * enrichment, which fills in the coordinator hooks' brief from Sessions, the
 * Wiki, Machines and GitHub. Moves keeps its packs as
 * files under the state folder (`Packs`), as requests from home keep what's
 * attached to them (`Files`). The session copies (`Snapshots`) sit under
 * Sessions, which says what each has, and their keeper beside Moves. The
 * handlers both ways in serve (`rpc.ts`) are built here too: the RPC route
 * and each worker's channel take them from this layer.
 *
 * The caller provides `Secrets`, the `FileSystem` Automations and the Wiki
 * read the wiki checkout with, the `ChildProcessSpawner` the work-time
 * command and the Wiki's git run on, and `GitHubConfig`: real random bytes and the environment's
 * GitHub App, token and events queue in the binary; Effect's `Random` and no
 * GitHub at all under Tear and the tests. The events queue's poller isn't
 * here: the binary starts it (`github/Queue.ts`), so nothing else polls.
 */
import { layer as ghCli } from "@timmo001/effect-gh/cli";
import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import * as AutomationHooks from "../automations/Hooks.ts";
import * as Automations from "../automations/Sql.ts";
import * as Checks from "../checks/Sql.ts";
import * as Summary from "../summary/Sql.ts";
import * as Coordinators from "../coordinators/Sql.ts";
import * as Enrich from "../coordinators/Enrich.ts";
import * as Hooks from "../coordinators/Hooks.ts";
import * as GitHubSearch from "../github/Search.ts";
import * as GitHub from "../github/Sql.ts";
import * as GitHubTokens from "../github/Tokens.ts";
import * as GitHubUser from "../github/UserGitHub.ts";
import * as GitHubUserToken from "../github/UserToken.ts";
import * as Held from "../held/Sql.ts";
import * as Inbox from "../inbox/Sql.ts";
import * as InboxReports from "../inbox/reports.ts";
import * as Live from "../live/Live.ts";
import * as Log from "../log/Sql.ts";
import * as Machines from "../machines/Sql.ts";
import * as Marks from "../marks/Marks.ts";
import * as Moves from "../moves/Sql.ts";
import * as Packs from "../moves/Packs.ts";
import * as Snapshots from "../moves/Snapshots.ts";
import * as Push from "../notifier/Push.ts";
import * as Notifier from "../notifier/Sql.ts";
import * as PullRequests from "../pull-requests/Sql.ts";
import * as Repositories from "../repositories/Repositories.ts";
import * as Files from "../requests/Files.ts";
import * as Requests from "../requests/Sql.ts";
import * as Runs from "../runs/Sql.ts";
import * as WorkTimeCalendar from "../runs/WorkTimeCalendar.ts";
import * as Sessions from "../sessions/Sql.ts";
import { layerSql as infra } from "../settings/Sql.ts";
import * as Sidebar from "../sidebar/Sql.ts";
import * as Wiki from "../wiki/Sql.ts";
import * as Work from "../work/Sql.ts";
import * as Rpc from "./rpc.ts";

/** The user's GitHub: the environment's token, else the machine's `gh` login. */
const userGitHub = GitHubUser.layer.pipe(
  Layer.provide(GitHubUserToken.layer),
  Layer.provide(ghCli()),
);

const github = Layer.mergeAll(
  GitHub.layerSql,
  Notifier.layerSql,
  InboxReports.layer,
);

const base = Layer.mergeAll(
  github,
  PullRequests.layerSql.pipe(Layer.provide(github)),
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      GitHubTokens.layer,
      GitHubSearch.layerWith.pipe(Layer.provideMerge(userGitHub)),
      Push.layerWebPush,
    ),
  ),
  Layer.provide(FetchHttpClient.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      Live.layer,
      Inbox.layerSql,
      Wiki.layerSql,
      Moves.layerSql,
      Snapshots.keeper,
    ),
  ),
  Layer.provideMerge(Sessions.layerSql),
  Layer.provideMerge(Snapshots.layer),
  Layer.provideMerge(Layer.mergeAll(Packs.layer, Files.layer)),
  Layer.provideMerge(Runs.layerSql),
  Layer.provideMerge(
    Layer.mergeAll(
      WorkTimeCalendar.layer,
      Machines.layerChannel,
      Repositories.layer,
    ),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      infra,
      Checks.layerSql,
      Summary.layer,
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

/** Built last: the brief's enrichment reads Sessions, the Wiki, Machines and GitHub, all above Coordinators; the right column's service reads them and GitHub as the user; requests from home wake General and push through the Notifier. */
const services = Layer.mergeAll(
  Enrich.layer,
  Sidebar.layerSql,
  Requests.layerSql,
  Marks.layer,
).pipe(Layer.provideMerge(base));

export const layer = Rpc.handlers.pipe(Layer.provideMerge(services));
