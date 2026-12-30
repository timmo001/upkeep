/**
 * The addresses and threads a permission's card links to that the Inbox
 * service knows: each Inbox's full address, as its sends and reads give it,
 * and the threads a piece of work is talked about or asked in.
 */
import type { InboxThreadId, WorkId } from "@upkeep/api/ids";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

/** An address only the computer itself can open. */
const local = /^(localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1?\])$/;

/** The Inbox's full address in a thread's, or nothing when no other device could open it. */
const fullAddress = (url: string) => {
  if (!URL.canParse(url)) return undefined;

  const found = new URL(url);

  if (!/^https?:$/.test(found.protocol) || local.test(found.hostname))
    return undefined;

  found.hash = "";

  return found.href;
};

/**
 * Keeps what the latest send or read said of one Inbox's address, writing only
 * when it changed.
 */
export const learnInboxAddress = (door: string, url: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const address = fullAddress(url);

    // It was published once and isn't now, so the old address opens nothing
    yield* address === undefined
      ? sql`DELETE FROM inbox_addresses WHERE door = ${door}`
      : sql`INSERT INTO inbox_addresses (door, url) VALUES (${door}, ${address})
          ON CONFLICT (door) DO UPDATE SET url = excluded.url
          WHERE url <> excluded.url`;
  });

export const inboxAddress = (door: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const [row] = yield* sql<{
      readonly url: string;
    }>`SELECT url FROM inbox_addresses WHERE door = ${door}`;

    return row?.url;
  });

/**
 * The address to open each thread at, for those with one: its door's Inbox, or
 * the primary one's for a thread Upkeep didn't send in.
 */
export const threadAddresses = <Thread extends string>(
  threads: ReadonlyArray<Thread>,
  primary: string | undefined,
) =>
  Effect.gen(function* () {
    if (threads.length === 0) return new Map<Thread, string>();

    const sql = yield* SqlClient.SqlClient;

    const sent = yield* sql<{
      readonly id: string;
      readonly door: string;
    }>`SELECT id, door FROM inbox_threads WHERE ${sql.in("id", threads)}`;

    const known = yield* sql<{
      readonly door: string;
      readonly url: string;
    }>`SELECT door, url FROM inbox_addresses`;

    const doors = new Map(sent.map((row) => [row.id, row.door]));
    const urls = new Map(known.map((row) => [row.door, row.url]));

    return new Map(
      threads.flatMap((thread) => {
        const door = doors.get(thread) ?? primary;
        const url = door === undefined ? undefined : urls.get(door);

        return url === undefined ? [] : [[thread, url] as const];
      }),
    );
  });

/** The newest thread of a piece of work made for a permission. */
export const promptThread = (work: WorkId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const [row] = yield* sql<{
      readonly id: InboxThreadId;
    }>`SELECT id FROM inbox_threads
      WHERE work = ${work} AND permission_only = 1
      ORDER BY id DESC LIMIT 1`;

    return row?.id;
  });

/** The newest thread of a piece of work that isn't one made for a permission. */
export const talkThread = (work: WorkId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const [row] = yield* sql<{
      readonly id: InboxThreadId;
    }>`SELECT id FROM inbox_threads
      WHERE work = ${work} AND COALESCE(permission_only, 0) = 0
      ORDER BY id DESC LIMIT 1`;

    return row?.id;
  });
