/**
 * A token with a secret the caller chooses, for the system harnesses: their
 * workers and the dashboard's page run in hosts of their own, so they can't
 * be handed a secret the server drew at random. It's stored as `issueToken`
 * stores one, by the secret's SHA-256 only. A worker token names its machine.
 */
import type { MachineId } from "@upkeep/api/ids";
import type { TokenScope } from "@upkeep/api/infra/Schema";
import { DateTime, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { newId } from "../store/ids.ts";
import { orDieSql } from "../store/Store.ts";
import { sha256HexText } from "./hash.ts";

export type SeedToken =
  | { readonly scope: "worker"; readonly machine: MachineId }
  | { readonly scope: Exclude<TokenScope, "worker"> };

export const seedToken = Effect.fnUntraced(function* (
  input: SeedToken & { readonly secret: string },
) {
  const sql = yield* SqlClient.SqlClient;
  const id = yield* newId("tok");
  const hash = yield* sha256HexText(input.secret);
  const createdAt = yield* DateTime.now;
  const machine = input.scope === "worker" ? input.machine : null;
  const name = machine === null ? input.scope : `worker-${machine}`;

  yield* sql`INSERT INTO tokens (id, name, scope, machine, secret_hash, created_at)
    VALUES (${id}, ${name}, ${input.scope}, ${machine}, ${hash}, ${DateTime.formatIso(createdAt)})`.pipe(
    orDieSql,
  );
});
