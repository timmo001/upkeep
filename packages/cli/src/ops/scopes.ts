/**
 * Which tokens may call which operations, as a hint for help and for the
 * agent tools manifest. It mirrors what each service's handlers ask of
 * `CurrentCaller` (`server/src/<domain>/Handlers.ts`); the server is the guard
 * and refuses any other call as `Unauthorized`, so a row here that falls out of
 * step only changes what the CLI lists, never what is allowed. A tag with no
 * row is open to every scope, as reads are, and as every `live.*` tag is.
 * A worker token is the machine's own CLI, so it may call everything a CLI
 * token may; the plugin's limits are its own. A session calls as the plugin,
 * which is a full admin: it does what the CLI does, tokens, pairing,
 * coordinator records, wiki approval and permission answers included, with its
 * words and answers shown as that agent's, never the user's. Not open to it:
 * the GitHub token, marking an Inbox question handled, running a session's
 * command, the pages' own calls and what only a worker calls. Where a worker is held
 * to its own machine or run inside a tag it may call (`runs.queue`,
 * `sessions.start`, `sessions.end`, `coordinators.send`, `held.withdraw`), the
 * handler narrows it, not this table.
 */
/* oxlint-disable anti-slop/no-known-value-widening -- the hints are looked up by operation tag, so the map is an open dictionary */
import type { TokenScope } from "@upkeep/api/infra/Schema";

const all = ["dashboard", "cli", "plugin", "worker"] as const;
const writers = ["worker", "plugin", "cli"] as const;
const workerAndCli = ["worker", "cli"] as const;
const fullPages = ["dashboard", "cli"] as const;

export const restricted: Readonly<
  Record<string, ReadonlyArray<TokenScope> | undefined>
> = {
  "infra.setRecommendations": writers,
  "infra.setTokenScope": ["dashboard", "cli", "plugin"],
  // Only the user's own page says which sign-ins can approve
  "infra.countToken": ["dashboard"],
  "infra.claimTokens": ["dashboard"],
  // A light token may call these too, for its own thread
  "requests.list": fullPages,
  "requests.changes": fullPages,
  "requests.send": fullPages,
  "requests.reply": ["plugin"],
  "requests.fresh": fullPages,
  "requests.home": fullPages,
  "coordinators.send": all,
  "work.queue": ["dashboard", "cli", "plugin"],
  "work.counts": ["dashboard", "cli", "plugin"],
  "work.release": all,
  "work.claimForRun": ["worker"],
  "log.append": writers,
  "log.keepRaw": writers,
  "held.hold": writers,
  "held.settlePull": ["worker"],
  "held.pullFills": ["worker"],
  "held.withdraw": all,
  "held.escalate": writers,
  "held.markSent": writers,
  "held.asked": ["worker"],
  "held.settled": ["worker"],
  "held.records": ["dashboard", "worker", "plugin", "cli"],
  "held.standing": ["dashboard", "plugin", "cli"],
  // Taking a lasting answer back is the user's, and only narrows
  "held.removeStanding": ["dashboard"],
  "automations.setState": writers,
  "automations.clearState": writers,
  "checks.start": writers,
  "checks.finish": writers,
  "machines.hello": ["worker"],
  "machines.reportLoad": ["worker"],
  "runs.claim": ["worker"],
  "runs.heartbeat": ["worker"],
  "runs.progress": ["worker"],
  "runs.finish": ["worker"],
  "runs.release": ["worker"],
  // A worker only for its own machine's `first-party` update
  "runs.queue": all,
  "runs.emit": writers,
  "github.ingest": writers,
  "github.token": workerAndCli,
  "github.coAuthor": workerAndCli,
  "notifier.subscribe": ["dashboard"],
  "notifier.unsubscribe": ["dashboard"],
  "notifier.setCategories": ["dashboard"],
  "notifier.setComputer": ["dashboard"],
  "sessions.observe": ["worker"],
  "sessions.failed": ["worker"],
  "sessions.scriptStuck": ["worker"],
  "sessions.leftOvers": ["worker"],
  "sessions.nudgeFailed": ["worker"],
  "sessions.recordMedia": ["worker"],
  "sessions.command": ["dashboard", "cli", "worker"],
  "wiki.propose": writers,
  "wiki.saveState": writers,
  "wiki.rely": writers,
  "wiki.stamp": writers,
  "wiki.land": writers,
  "wiki.reindex": writers,
  "summary.add": writers,
  "summary.record": ["worker"],
  "inbox.ingest": ["worker"],
  "inbox.markHandled": workerAndCli,
  "inbox.report": ["worker"],
  "inbox.waiting": ["dashboard", "cli", "plugin"],
};

/** The scopes that may call this tag. */
export const scopesOf = (tag: string): ReadonlyArray<TokenScope> =>
  restricted[tag] ?? all;
