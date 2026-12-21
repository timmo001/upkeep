/**
 * Which tokens may call which operations, as a hint for help and for the
 * agent tools manifest. It mirrors what each service's handlers ask of
 * `CurrentCaller` (`server/src/<domain>/Handlers.ts`); the server is the guard
 * and refuses any other call as `Unauthorized`, so a row here that falls out of
 * step only changes what the CLI lists, never what is allowed. A tag with no
 * row is open to every scope, as reads are, and as every `live.*` tag is.
 */
/* oxlint-disable anti-slop/no-known-value-widening -- the hints are looked up by operation tag, so the map is an open dictionary */
import type { TokenScope } from "@upkeep/api/infra/Schema";

const all = ["dashboard", "cli", "plugin", "worker"] as const;
const people = ["dashboard", "cli", "plugin"] as const;
const operators = ["dashboard", "cli"] as const;
const writers = ["worker", "plugin", "cli"] as const;
const recorders = ["worker", "dashboard", "cli"] as const;

export const restricted: Readonly<
  Record<string, ReadonlyArray<TokenScope> | undefined>
> = {
  "infra.setSettings": operators,
  "infra.setProfiles": operators,
  "infra.setRecommendations": ["worker", "cli"],
  "infra.tokens": operators,
  "infra.issueToken": operators,
  "infra.revokeToken": operators,
  "infra.startPairing": operators,
  "infra.backups": operators,
  "infra.backup": operators,
  "infra.checkRestore": operators,
  "coordinators.send": all,
  "coordinators.reply": people,
  "coordinators.accept": people,
  "coordinators.decline": people,
  "coordinators.markRead": people,
  "coordinators.attachSession": people,
  "coordinators.freshSession": people,
  "coordinators.checkpoint": people,
  "coordinators.status": people,
  "coordinators.create": operators,
  "coordinators.update": operators,
  "coordinators.retire": operators,
  "work.createProject": people,
  "work.createGoal": people,
  "work.create": people,
  "work.update": people,
  "work.advance": people,
  "work.link": people,
  "work.unlink": people,
  "work.fanOut": people,
  "work.workOn": people,
  "work.release": all,
  "work.claimForRun": ["worker"],
  "log.append": writers,
  "log.keepRaw": writers,
  "log.rollUp": operators,
  "log.prune": operators,
  "held.hold": writers,
  "held.withdraw": all,
  "held.markSent": writers,
  "held.answer": people,
  "automations.reload": people,
  "automations.setEnabled": people,
  "automations.tryIt": people,
  "automations.save": operators,
  "automations.setState": ["worker", "cli"],
  "automations.clearState": ["worker", "cli"],
  "checks.start": writers,
  "checks.finish": writers,
  "machines.hello": ["worker"],
  "machines.setPlacement": operators,
  "machines.setName": operators,
  "machines.place": people,
  "machines.forget": operators,
  "moves.start": people,
  "moves.cancel": people,
  "runs.claim": ["worker"],
  "runs.heartbeat": ["worker"],
  "runs.progress": ["worker"],
  "runs.finish": ["worker"],
  "runs.release": ["worker"],
  // A worker only for its own machine's `first-party` update
  "runs.queue": all,
  "runs.cancel": people,
  "runs.park": people,
  "runs.unpark": people,
  "runs.emit": writers,
  "github.ingest": ["cli"],
  "github.token": ["worker", "cli"],
  "github.shepherdAdd": people,
  "github.shepherdUpdate": recorders,
  "github.shepherdStop": people,
  "github.shepherdRemove": recorders,
  "github.shepherdRecord": recorders,
  "notifier.notify": people,
  "notifier.subscribe": ["dashboard"],
  "notifier.unsubscribe": ["dashboard"],
  "notifier.setCategories": ["dashboard"],
  "sessions.start": people,
  "sessions.link": people,
  "sessions.wake": people,
  "sessions.compact": people,
  "sessions.fresh": people,
  "sessions.end": people,
  "sessions.interrupt": people,
  "sessions.rename": people,
  "sessions.focus": people,
  "sessions.models": operators,
  "sessions.setModel": operators,
  "sessions.say": operators,
  "sessions.observe": ["worker"],
  "wiki.propose": writers,
  "wiki.saveState": writers,
  "wiki.rely": writers,
  "wiki.stamp": writers,
  "wiki.land": ["worker", "cli"],
  "wiki.reindex": ["worker", "cli"],
  "wiki.approve": operators,
  "wiki.reject": operators,
  "inbox.setPrimary": operators,
  "inbox.send": people,
  "inbox.sendHeld": people,
  "inbox.withdraw": people,
  "inbox.ingest": ["worker"],
  "inbox.markHandled": ["cli"],
};

/** The scopes that may call this tag. */
export const scopesOf = (tag: string): ReadonlyArray<TokenScope> =>
  restricted[tag] ?? all;
