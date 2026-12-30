/**
 * What waits on the user in the Inbox. Each door sends its Inbox's list, its
 * linked computers' threads too, so lists are never merged: the one read is
 * from the door on the server's own machine, or the newest from another while
 * that one is away. Kept in memory only.
 */
import { hostname } from "node:os";
import type * as Held from "@upkeep/api/held/Service";
import { type InboxThreadId, WorkId } from "@upkeep/api/ids";
import {
  type ReportWaiting,
  Waiting,
  type WaitingThread,
} from "@upkeep/api/inbox/Schema";
import { Clock, Context, DateTime, Duration, Effect } from "effect";
import type { SqlClient } from "effect/sql";

/** The machine the server runs on, as its worker names it: `upkeep serve` reads it from this machine's pairing. */
export const ServerMachine = Context.Reference<string>(
  "@upkeep/server/inbox/ServerMachine",
  { defaultValue: () => hostname() },
);

/** How long a list is taken as what waits: a door sends one every pass. */
export const freshFor = Duration.minutes(2);

interface Listed {
  readonly at: number;
  readonly threads: ReadonlyArray<WaitingThread>;
  /** By thread, how many of Upkeep's cards the list can hold. */
  readonly cards: ReadonlyMap<string, number>;
}

export const make = (sql: SqlClient.SqlClient, held: Held.Interface) =>
  Effect.gen(function* () {
    const own = yield* ServerMachine;

    const lists = new Map<ReportWaiting["door"], Listed>();

    /**
     * By thread, the cards Upkeep posted that a list arriving now can hold:
     * those not withdrawn, whatever their item's state, and not answered in the
     * Inbox, which never has one withdrawn. Kept with the list, so one
     * withdrawn after it still counts in it.
     */
    const cards = Effect.fnUntraced(function* (
      threads: ReadonlyArray<InboxThreadId>,
    ) {
      const found = new Map<string, number>();

      if (threads.length === 0) return found;

      const rows = yield* sql<{
        readonly thread: string;
        readonly message: string;
      }>`SELECT thread, message FROM inbox_sent
          WHERE withdrawn = 0 AND held IS NOT NULL
            AND ${sql.in("thread", threads)}`.pipe(Effect.orDie);

      if (rows.length === 0) return found;

      const answered = new Set<string>(
        (yield* held.list({ states: ["answered"] })).flatMap((item) =>
          item.sent === undefined || item.answer?.from !== "inbox"
            ? []
            : [item.sent.message],
        ),
      );

      for (const row of rows)
        if (!answered.has(row.message))
          found.set(row.thread, (found.get(row.thread) ?? 0) + 1);

      return found;
    });

    const report = Effect.fnUntraced(function* ({
      door,
      threads,
    }: ReportWaiting) {
      lists.set(door, {
        at: yield* Clock.currentTimeMillis,
        threads,
        cards: yield* cards(threads.map((each) => each.thread)),
      });
    });

    const latest = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      const fresh = [...lists]
        .filter(([, list]) => now - list.at <= Duration.toMillis(freshFor))
        .toSorted(([, a], [, b]) => b.at - a.at);

      return fresh.find(([door]) => door === own) ?? fresh[0];
    });

    const linked = (threads: ReadonlyArray<InboxThreadId>) =>
      threads.length === 0
        ? Effect.succeed(new Map<string, WorkId>())
        : sql<{ readonly id: string; readonly work: string }>`
            SELECT id, work FROM inbox_threads
            WHERE work IS NOT NULL AND ${sql.in("id", threads)}`.pipe(
            Effect.map(
              (rows) =>
                new Map(rows.map((row) => [row.id, WorkId.make(row.work)])),
            ),
            Effect.orDie,
          );

    const waiting = Effect.fnUntraced(function* () {
      const chosen = yield* latest;

      if (chosen === undefined) return Waiting.cases.Unknown.make({});

      const [door, list] = chosen;

      const work = yield* linked(list.threads.map((each) => each.thread));

      return Waiting.cases.Known.make({
        door,
        at: DateTime.makeUnsafe(list.at),
        threads: list.threads.map((each) => {
          const count = Math.max(1, each.questions);
          const found = work.get(each.thread);

          return {
            thread: each.thread,
            computer: each.computer,
            project: each.project,
            title: each.title,
            questions: each.questions,
            stopped: each.stopped,
            since: each.since,
            count,
            decisions: Math.min(count, list.cards.get(each.thread) ?? 0),
            ...(found !== undefined && { work: found }),
          };
        }),
      });
    });

    return { report, waiting };
  });
