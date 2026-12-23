/**
 * The addresses and threads a permission's card links to that the Inbox
 * service knows: the Inbox's full address, as its own sends give it, and the
 * thread a piece of work is talked about in.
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

/** Keeps what the latest send said of the Inbox's address. */
export const learnInboxAddress = (url: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const address = fullAddress(url);

    // It was published once and isn't now, so the old address opens nothing
    yield* address === undefined
      ? sql`DELETE FROM inbox_address`
      : sql`INSERT INTO inbox_address (id, url) VALUES (1, ${address})
          ON CONFLICT (id) DO UPDATE SET url = excluded.url`;
  });

export const inboxAddress = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* sql<{
    readonly url: string;
  }>`SELECT url FROM inbox_address WHERE id = 1`;

  return row?.url;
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
