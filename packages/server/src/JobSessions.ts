/**
 * Job sessions archive themselves. Each OpenCode session a job's agent works
 * in is marked with its run (`Domain.jobSessionMetadata`); one from before
 * the mark is known by the session its run kept. Once that run is resolved,
 * finished with nothing on it waiting for you, its session is archived on
 * its machine, subagents and all, through `Chats.archiveSessions`, the same
 * path as archiving from the dashboard. A run settled or dismissed later has
 * its session archived on the next sweep after that.
 *
 * Each machine is swept once a minute, and as soon as its worker connects,
 * so what a restart left behind doesn't pile up. A coordinator, a session
 * linked to a task (a coordinator's worker, or one you took on), one with a
 * turn running, and any session no run knows are never archived.
 */
import { Domain } from "@upkeep/api";
import {
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Schedule,
  Schema,
  Semaphore,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { Chats } from "./Chat";
import { OpenCodes } from "./OpenCodes";
import { Store } from "./Store";

const SessionInfo = Schema.Struct({
  id: Schema.String,
  parentID: Schema.optionalKey(Schema.NullOr(Schema.String)),
  agent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  metadata: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
});

/** A top-level session as a machine's OpenCode lists it. */
export interface Listed extends Schema.Schema.Type<typeof SessionInfo> {}

const SessionPage = Schema.Struct({
  data: Schema.Array(SessionInfo),
  cursor: Schema.optionalKey(
    Schema.Struct({ next: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
  ),
});

const Active = Schema.Struct({
  data: Schema.Record(Schema.String, Schema.Unknown),
});

const decodeMark = Schema.decodeUnknownOption(Domain.JobSessionMetadata);

/** How many pages of a machine's unarchived sessions a sweep reads at most. */
const maxPages = 20;

/**
 * The sessions a sweep may archive once their run is resolved, each with
 * the run its mark names (null for one outside a run), or undefined for an
 * unmarked one, which is a job's only if a run kept it. Never a coordinator,
 * a session linked to a task, or one with a turn running.
 */
export const candidatesOf = (
  listed: ReadonlyArray<Listed>,
  running: ReadonlySet<string>,
  linked: ReadonlySet<string>,
): ReadonlyArray<{
  readonly session: string;
  readonly run: string | null | undefined;
}> =>
  listed.flatMap((each) => {
    if (
      (each.parentID !== undefined && each.parentID !== null) ||
      each.agent === "coordinator" ||
      running.has(each.id) ||
      linked.has(each.id)
    )
      return [];

    const mark = decodeMark(each.metadata);

    return [
      {
        session: each.id,
        run: Option.match(mark, {
          onNone: () => undefined,
          onSome: ({ upkeep }) => upkeep.run ?? null,
        }),
      },
    ];
  });

/** A machine's unarchived top-level sessions, newest first. */
const topLevel = Effect.fnUntraced(function* (client: HttpClient.HttpClient) {
  const found: Array<Listed> = [];
  let cursor: string | null = null;

  for (let page = 0; page < maxPages; page += 1) {
    const read: typeof SessionPage.Type = yield* client
      .get("/api/session", {
        urlParams:
          cursor === null
            ? {
                limit: "200",
                order: "desc",
                archived: "false",
                parentID: "null",
              }
            : { cursor },
      })
      .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(SessionPage)));

    found.push(...read.data);
    cursor = read.cursor?.next ?? null;

    if (cursor === null || cursor === "" || read.data.length === 0) break;
  }

  return found;
});

export class JobSessions extends Context.Service<
  JobSessions,
  {
    /**
     * Archive the sessions on `machine` whose job runs are resolved. It never
     * fails: what goes wrong is logged, and the next sweep tries again.
     */
    readonly sweep: (machine: string) => Effect.Effect<void>;
  }
>()("@upkeep/server/JobSessions") {
  static readonly layer = Layer.effect(
    JobSessions,
    Effect.gen(function* () {
      const opencodes = yield* OpenCodes;
      const store = yield* Store;
      const chats = yield* Chats;
      // One sweep at a time, so two never archive the same session
      const lock = yield* Semaphore.make(1);

      const sweep = Effect.fn("JobSessions.sweep")(
        function* (machine: string) {
          const client = yield* opencodes.client(machine);

          const [listed, active, tasks] = yield* Effect.all(
            [
              topLevel(client),
              client
                .get("/api/session/active")
                .pipe(
                  Effect.flatMap(HttpClientResponse.schemaBodyJson(Active)),
                ),
              store.tasks(true),
            ],
            { concurrency: 3 },
          );

          const linked = new Set(
            tasks.flatMap((task) =>
              task.links.flatMap((link) =>
                link.kind === "session" ? [link.ref] : [],
              ),
            ),
          );

          const candidates = candidatesOf(
            listed,
            new Set(Object.keys(active.data)),
            linked,
          );

          if (candidates.length === 0) return;

          const resolved = yield* store.resolvedJobSessions(candidates);

          if (resolved.size === 0) return;

          const { archived, failed } = yield* chats.archiveSessions(
            [...resolved].map((id) => ({ id, machine })),
          );

          if (archived.length > 0)
            yield* Effect.logInfo(
              `Archived ${archived.length} resolved job session${archived.length === 1 ? "" : "s"} on ${machine}`,
            );

          for (const each of failed)
            yield* Effect.logWarning(
              `Couldn't archive job session ${each.id} on ${machine}: ${each.error}`,
            );
        },
        (effect, machine) =>
          lock
            .withPermits(1)(effect)
            .pipe(
              // Its OpenCode isn't reachable now; the next sweep tries again
              Effect.catchTag("ChatUnavailable", (error) =>
                Effect.logDebug(
                  `Skipped ${machine}'s job sessions: ${error.message}`,
                ),
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  `Couldn't sweep ${machine}'s job sessions`,
                  cause,
                ),
              ),
            ),
      );

      return JobSessions.of({ sweep });
    }),
  );
}

/** Sweep every machine that's online for resolved job sessions, once a minute. */
export const sweeper = Layer.effectDiscard(
  Effect.gen(function* () {
    const jobSessions = yield* JobSessions;
    const opencodes = yield* OpenCodes;

    yield* opencodes.online.pipe(
      Effect.flatMap((machines) =>
        Effect.forEach(machines, jobSessions.sweep, { discard: true }),
      ),
      Effect.repeat(Schedule.spaced(Duration.minutes(1))),
      Effect.forkScoped,
    );
  }),
);
