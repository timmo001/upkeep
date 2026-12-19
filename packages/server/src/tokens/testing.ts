/**
 * A worker token with a secret the caller chooses, for the system harness:
 * its workers run in hosts of their own, so they can't be handed a secret
 * the server drew at random. It's stored as `issueToken` stores one, by the
 * secret's SHA-256 only.
 */
import type { MachineId } from "@upkeep/api/ids";
import { DateTime, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { newId } from "../store/ids.ts";
import { orDieSql } from "../store/Store.ts";
import { sha256HexText } from "./hash.ts";

export const seedWorker = Effect.fnUntraced(function* (input: {
  readonly machine: MachineId;
  readonly secret: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const id = yield* newId("tok");
  const hash = yield* sha256HexText(input.secret);
  const createdAt = yield* DateTime.now;

  yield* sql`INSERT INTO tokens (id, name, scope, machine, secret_hash, created_at)
    VALUES (${id}, ${`worker-${input.machine}`}, 'worker', ${input.machine}, ${hash}, ${DateTime.formatIso(createdAt)})`.pipe(
    orDieSql,
  );
});
