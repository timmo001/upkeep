/**
 * Access tokens: issue, verify, revoke and list. A secret is `upk_` and 32
 * random bytes in base64url, shown once; only its SHA-256 is stored. `verify`
 * records when a token was last used, but writes at most once a minute.
 */
import {
  AccessToken,
  Caller,
  type IssuedToken,
  type NewToken,
  type TokenRef,
  TokenNotFound,
  Unauthorized,
  type Verify,
} from "@upkeep/api/infra/Schema";
import { DateTime, Effect, Redacted, Schema } from "effect";
import { Base64Url } from "effect/encoding";
import { SqlClient } from "effect/sql";
import { newId } from "../store/ids.ts";
import { orDieSql } from "../store/Store.ts";
import { sha256HexText } from "./hash.ts";
import { Secrets } from "./Secrets.ts";

/** A token's last use is rewritten only when it's older than this. */
const lastUsedEvery = 60_000;

interface Row {
  readonly id: string;
  readonly name: string;
  readonly scope: string;
  readonly machine: string | null;
  readonly created_at: string;
  readonly last_used: string | null;
}

const decodeToken = Schema.decodeUnknownEffect(AccessToken);
const decodeCaller = Schema.decodeUnknownEffect(Caller);

/** The fields that have a value; a null is left out so the schema sees an absent key. */
const present = (fields: Readonly<Record<string, string | null>>) =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== null),
  );

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* Secrets;

  const tokens = Effect.fn("Tokens.tokens")(function* () {
    const rows =
      yield* sql<Row>`SELECT id, name, scope, machine, created_at, last_used
      FROM tokens ORDER BY created_at DESC, id DESC`.pipe(orDieSql);

    return yield* Effect.forEach(rows, (row) =>
      decodeToken(
        present({
          id: row.id,
          name: row.name,
          scope: row.scope,
          createdAt: row.created_at,
          machine: row.machine,
          lastUsed: row.last_used,
        }),
      ),
    ).pipe(Effect.orDie);
  });

  const issueToken = Effect.fn("Tokens.issueToken")(function* (
    input: NewToken,
  ) {
    const id = yield* newId("tok");
    const secret = `upk_${Base64Url.encode(yield* secrets.bytes(32))}`;
    const hash = yield* sha256HexText(secret);
    const createdAt = yield* DateTime.now;
    const machine = input.scope === "worker" ? input.machine : undefined;

    yield* sql`INSERT INTO tokens (id, name, scope, machine, secret_hash, created_at)
      VALUES (${id}, ${input.name}, ${input.scope}, ${machine ?? null}, ${hash}, ${DateTime.formatIso(createdAt)})`.pipe(
      orDieSql,
    );

    const token: IssuedToken["token"] =
      machine === undefined
        ? { id, name: input.name, scope: input.scope, createdAt }
        : { id, name: input.name, scope: input.scope, machine, createdAt };

    return { token, secret: Redacted.make(secret) } satisfies IssuedToken;
  });

  const revokeToken = Effect.fn("Tokens.revokeToken")(function* (
    input: TokenRef,
  ) {
    const deleted = yield* sql<{
      readonly id: string;
    }>`DELETE FROM tokens WHERE id = ${input.id} RETURNING id`.pipe(orDieSql);

    if (deleted.length === 0) return yield* new TokenNotFound({ id: input.id });
  });

  const verify = Effect.fn("Tokens.verify")(function* (input: Verify) {
    const hash = yield* sha256HexText(Redacted.value(input.secret));

    const rows = yield* sql<
      Pick<Row, "id" | "scope" | "machine" | "last_used">
    >`SELECT id, scope, machine, last_used FROM tokens WHERE secret_hash = ${hash}`.pipe(
      orDieSql,
    );

    const row = rows[0];

    if (row === undefined)
      return yield* new Unauthorized({ message: "Unknown token" });

    const now = yield* DateTime.now;

    if (
      row.last_used === null ||
      DateTime.toEpochMillis(now) - Date.parse(row.last_used) > lastUsedEvery
    )
      yield* sql`UPDATE tokens SET last_used = ${DateTime.formatIso(now)} WHERE id = ${row.id}`.pipe(
        orDieSql,
      );

    return yield* decodeCaller(
      present({ token: row.id, scope: row.scope, machine: row.machine }),
    ).pipe(Effect.orDie);
  });

  return { tokens, issueToken, revokeToken, verify };
});
