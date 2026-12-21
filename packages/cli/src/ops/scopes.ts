/**
 * Which tokens may call which operations, as a hint for help and for the
 * agent tools manifest. It mirrors what each service's handlers ask of
 * `CurrentCaller` (`server/src/<domain>/Handlers.ts`); the server is the guard
 * and refuses any other call as `Unauthorized`, so a row here that falls out of
 * step only changes what the CLI lists, never what is allowed. A tag with no
 * row is open to every scope, as reads are, and as every `live.*` tag is.
 * A worker token is the machine's own CLI, so it may call everything a CLI
 * token may; the plugin's limits are its own. Where a worker is held to its own
 * machine or run inside a tag it may call (`runs.queue`, `sessions.start`,
 * `sessions.end`, `coordinators.send`, `held.withdraw`), the handler narrows it, not this table.
 */
/* oxlint-disable anti-slop/no-known-value-widening -- the hints are looked up by operation tag, so the map is an open dictionary */
import type { TokenScope } from "@upkeep/api/infra/Schema";

const all = ["dashboard", "cli", "plugin", "worker"] as const;
const operators = ["dashboard", "cli", "worker"] as const;
const writers = ["worker", "plugin", "cli"] as const;
const workerAndCli = ["worker", "cli"] as const;

export const restricted: Readonly<
  Record<string, ReadonlyArray<TokenScope> | undefined>
> = {
  "infra.setSettings": operators,
  "infra.setProfiles": operators,
  "infra.setRecommendations": workerAndCli,
  "infra.tokens": operators,
  "infra.issueToken": operators,
  "infra.revokeToken": operators,
  "infra.startPairing": operators,
  "infra.backups": operators,
  "infra.backup": operators,
  "infra.checkRestore": operators,
  "coordinators.send": all,
  "coordinators.create": operators,
  "coordinators.update": operators,
  "coordinators.retire": operators,
  "work.release": all,
  "work.claimForRun": ["worker"],
  "log.append": writers,
  "log.keepRaw": writers,
  "log.rollUp": operators,
  "log.prune": operators,
  "held.hold": writers,
  "held.withdraw": all,
  "held.markSent": writers,
  "automations.save": operators,
  "automations.setState": workerAndCli,
  "automations.clearState": workerAndCli,
  "checks.start": writers,
  "checks.finish": writers,
  "machines.hello": ["worker"],
  "machines.setPlacement": operators,
  "machines.setName": operators,
  "machines.forget": operators,
  "runs.claim": ["worker"],
  "runs.heartbeat": ["worker"],
  "runs.progress": ["worker"],
  "runs.finish": ["worker"],
  "runs.release": ["worker"],
  // A worker only for its own machine's `first-party` update
  "runs.queue": all,
  "runs.emit": writers,
  "github.ingest": workerAndCli,
  "github.token": workerAndCli,
  "github.shepherdUpdate": operators,
  "github.shepherdRemove": operators,
  "github.shepherdRecord": operators,
  "notifier.subscribe": ["dashboard"],
  "notifier.unsubscribe": ["dashboard"],
  "notifier.setCategories": ["dashboard"],
  "sessions.models": operators,
  "sessions.setModel": operators,
  "sessions.say": operators,
  "sessions.observe": ["worker"],
  "sessions.failed": ["worker"],
  "wiki.propose": writers,
  "wiki.saveState": writers,
  "wiki.rely": writers,
  "wiki.stamp": writers,
  "wiki.land": workerAndCli,
  "wiki.reindex": workerAndCli,
  "wiki.approve": operators,
  "wiki.reject": operators,
  "inbox.setPrimary": operators,
  "inbox.ingest": ["worker"],
  "inbox.markHandled": workerAndCli,
};

/** The scopes that may call this tag. */
export const scopesOf = (tag: string): ReadonlyArray<TokenScope> =>
  restricted[tag] ?? all;
