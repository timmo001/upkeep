/**
 * The status document Home Assistant shows: what waits on the user, what's
 * working, the machines, the active coordinators and the last good backup.
 * Its token may not read the user's work, so an item carries no title,
 * summary, why, repository, work id or machine. The one exception is the
 * name and colour of the project whose decision is shown first. What waits in
 * the Inbox is a number only.
 */
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { answering, firstShown } from "@upkeep/api/held/order";
import * as Held from "@upkeep/api/held/Service";
import { Waiting } from "@upkeep/api/inbox/Schema";
import * as Inbox from "@upkeep/api/inbox/Service";
import * as Infra from "@upkeep/api/infra/Service";
import { LiveItem } from "@upkeep/api/live/Schema";
import * as Live from "@upkeep/api/live/Service";
import * as Machines from "@upkeep/api/machines/Service";
import { DateTime, Effect, Schedule, Stream } from "effect";
import * as Guard from "../host/guard.ts";
import { projectOf } from "../marks/resolve.ts";
import { countWorking } from "../notifier/payload.ts";

const working = (items: ReadonlyArray<LiveItem>) => {
  const { agents, runs } = countWorking(items);

  return { agents, runs };
};

/** How many wait in the Inbox, leaving out what Decisions counts, or null when that's unknown. */
const questions = (waiting: Waiting) =>
  Waiting.guards.Known(waiting)
    ? waiting.threads.reduce(
        (sum, each) => sum + each.count - each.decisions,
        0,
      )
    : null;

/** Takes the services, and gives the read that makes the document as it is now. */
export const reader = Effect.gen(function* () {
  const held = yield* Held.Service;
  const live = yield* Live.Service;
  const machines = yield* Machines.Service;
  const coordinators = yield* Coordinators.Service;
  const infra = yield* Infra.Service;
  const inbox = yield* Inbox.Service;
  const version = yield* Guard.RunningVersion;

  return Effect.gen(function* () {
    // A permission a coordinator is answering isn't anything the user is waited on for
    const open = (yield* held.list({ states: ["open"] })).filter(
      (item) => !answering(item),
    );

    const items = yield* live.snapshot({});
    const records = yield* coordinators.list();
    const top = firstShown(open);

    // Newest first
    const backup = (yield* infra.backups()).find(
      (each) => each.integrity === "ok",
    );

    return {
      version,
      open: open.map(({ id, kind, urgent, coordinator, area }) => ({
        id,
        kind,
        urgent,
        coordinator,
        area,
      })),
      ...(top !== undefined && {
        project: projectOf(top, (yield* infra.settings()).marks, records),
      }),
      inboxQuestions: questions(yield* inbox.waiting()),
      working: working(items),
      machines: (yield* machines.list()).map((machine) => ({
        id: machine.id,
        name: machine.name ?? machine.id,
        version: machine.version,
        os: machine.capabilities.os,
        arch: machine.capabilities.arch,
        connected: machine.connected,
        working: working(items.filter((item) => item.machine === machine.id)),
      })),
      coordinators: records
        .filter((coordinator) => coordinator.state === "active")
        .map(({ id, name, session }) => {
          const all = items.filter((item) => item.coordinator === id);

          const own = all.filter(
            (item) => LiveItem.guards.Session(item) && item.session === session,
          );

          return {
            id,
            name,
            working: countWorking(own).agents > 0,
            agents: countWorking(all.filter((item) => !own.includes(item)))
              .agents,
          };
        }),
      ...(backup !== undefined && { backup: DateTime.formatIso(backup.at) }),
    };
  });
});

/**
 * The document as server-sent events: one at once, then at most one every
 * five seconds and only when it changed. It's read on a schedule rather than
 * followed, since five services feed it and backups announce nothing.
 */
export const events = <E, R>(read: Effect.Effect<unknown, E, R>) =>
  Stream.fromEffectSchedule(read, Schedule.spaced("5 seconds")).pipe(
    Stream.map(
      (document) => `event: status\ndata: ${JSON.stringify(document)}\n\n`,
    ),
    Stream.changes,
  );
