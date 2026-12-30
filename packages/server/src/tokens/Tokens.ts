/**
 * Access tokens: issue, verify, revoke and list. A secret is `upk_` and 32
 * random bytes in base64url, shown once; only its SHA-256 is stored. `verify`
 * records when a token was last used, but writes at most once a minute. A
 * light token can be made a full one and back, keeping its secret.
 *
 * Each keeps who made it and whether it can approve what's opened in the
 * user's name, so a token an agent makes can't approve for them. That makes a
 * faked approval harder, not impossible: a session can read a saved sign-in.
 */
import { CurrentCaller } from "@upkeep/api/auth";
import {
  AccessToken,
  Caller,
  type ClaimTokens,
  type IssuedToken,
  type NewToken,
  type SetTokenScope,
  type TokenRef,
  TokenNotFound,
  Unauthorized,
  type Verify,
  type Whoami,
} from "@upkeep/api/infra/Schema";
import { DateTime, Effect, Option, Redacted, Schema } from "effect";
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
  readonly person: string | null;
  readonly created_at: string;
  readonly last_used: string | null;
  readonly made_by: string | null;
  readonly approves: number | null;
}

const decodeToken = Schema.decodeUnknownEffect(AccessToken);
const decodeCaller = Schema.decodeUnknownEffect(Caller);

/** The fields that have a value; a null is left out so the schema sees an absent key. */
const present = (fields: Readonly<Record<string, string | null>>) =>
  Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== null),
  );

const tokenOf = (row: Row) =>
  decodeToken({
    ...present({
      id: row.id,
      name: row.name,
      scope: row.scope,
      createdAt: row.created_at,
      machine: row.machine,
      person: row.person,
      lastUsed: row.last_used,
      madeBy: row.made_by,
    }),
    ...(row.approves !== null && { approves: row.approves === 1 }),
  }).pipe(Effect.orDie);

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* Secrets;

  const tokens = Effect.fn("Tokens.tokens")(function* () {
    const rows =
      yield* sql<Row>`SELECT id, name, scope, machine, person, created_at, last_used, made_by, approves
      FROM tokens ORDER BY created_at DESC, id DESC`.pipe(orDieSql);

    return yield* Effect.forEach(rows, tokenOf);
  });

  const calling = Effect.map(
    Effect.serviceOption(CurrentCaller),
    (caller) => Option.getOrUndefined(caller)?.token,
  );

  const standing = (token: string | undefined) =>
    token === undefined
      ? Effect.succeed(undefined)
      : sql<
          Pick<Row, "scope" | "approves">
        >`SELECT scope, approves FROM tokens WHERE id = ${token}`.pipe(
          Effect.map((rows) => rows[0]),
          orDieSql,
        );

  /** Whether that sign-in can approve what's opened in the user's name. */
  const counts = (token: string | undefined) =>
    Effect.map(
      standing(token),
      (row) => row?.scope === "dashboard" && row.approves === 1,
    );

  const claimed = sql`SELECT 1 FROM token_claim`.pipe(
    Effect.map((rows) => rows.length > 0),
    orDieSql,
  );

  const anyCounts =
    sql`SELECT 1 FROM tokens WHERE scope = 'dashboard' AND approves = 1 LIMIT 1`.pipe(
      Effect.map((rows) => rows.length > 0),
      orDieSql,
    );

  /**
   * Whether that sign-in may say which are the user's: once, from an older one,
   * and again from any dashboard sign-in once none that counts is left.
   */
  const mayClaim = (row: Pick<Row, "scope" | "approves"> | undefined) =>
    Effect.gen(function* () {
      if (row?.scope !== "dashboard") return false;

      if (!(yield* claimed)) return row.approves === null;

      return !(yield* anyCounts);
    });

  /**
   * Whether that sign-in may revoke or lower that dashboard sign-in. One an
   * agent is known to have made, anyone may. Any other may be the user's: it
   * takes a sign-in that counts, or, before the first choice, an older one.
   */
  const mayTake = (caller: string | undefined, id: string) =>
    Effect.gen(function* () {
      const target = yield* standing(id);

      if (target?.approves === 0) return true;

      const mine = yield* standing(caller);

      if (mine?.scope !== "dashboard") return false;

      if (mine.approves === 1) return true;

      return (
        target?.approves === null && !(yield* claimed) && mine.approves === null
      );
    });

  // Why nothing was revoked or lowered: the row is there, so it's protected
  const kept = (id: string) =>
    Effect.gen(function* () {
      const row = yield* standing(id);

      if (row?.scope === "dashboard" && row.approves !== 0)
        return yield* new Unauthorized({
          message:
            row.approves === 1
              ? "That sign-in can approve what's opened in the user's name: only one that can may revoke it or make it light"
              : "That sign-in may be the user's: only the user, from a sign-in of their own, may revoke it or make it light",
        });

      return yield* new TokenNotFound({ id });
    });

  // One made with a sign-in counts only if that one does. One made with none,
  // as on the server's own host, can only be claimed when it's the first
  // dashboard token there is: otherwise any session there could make its own
  const standsAs = (maker: string | undefined) =>
    maker === undefined
      ? sql`SELECT 1 FROM tokens WHERE scope = 'dashboard' LIMIT 1`.pipe(
          Effect.map((rows) => (rows.length === 0 ? null : 0)),
          orDieSql,
        )
      : Effect.map(counts(maker), (counting) => (counting ? 1 : 0));

  const issueFrom = Effect.fn("Tokens.issueFrom")(function* (
    input: NewToken,
    maker: string | undefined,
  ) {
    const id = yield* newId("tok");
    const secret = `upk_${Base64Url.encode(yield* secrets.bytes(32))}`;
    const hash = yield* sha256HexText(secret);
    const createdAt = yield* DateTime.now;
    const machine = input.scope === "worker" ? input.machine : undefined;
    const person = input.scope === "light" ? input.person : undefined;
    const approves = yield* standsAs(maker);

    yield* sql`INSERT INTO tokens (id, name, scope, machine, person, secret_hash, created_at, made_by, approves)
      VALUES (${id}, ${input.name}, ${input.scope}, ${machine ?? null}, ${person ?? null}, ${hash}, ${DateTime.formatIso(createdAt)}, ${maker ?? null}, ${approves})`.pipe(
      orDieSql,
    );

    const token: IssuedToken["token"] = {
      id,
      name: input.name,
      scope: input.scope,
      ...(machine !== undefined && { machine }),
      ...(person !== undefined && { person }),
      createdAt,
      ...(maker !== undefined && { madeBy: maker }),
      ...(approves !== null && { approves: approves === 1 }),
    };

    return { token, secret: Redacted.make(secret) } satisfies IssuedToken;
  });

  const issueToken = (input: NewToken) =>
    Effect.flatMap(calling, (maker) => issueFrom(input, maker));

  const revokeToken = Effect.fn("Tokens.revokeToken")(function* (
    input: TokenRef,
  ) {
    const may = (yield* mayTake(yield* calling, input.id)) ? 1 : 0;

    const deleted = yield* sql<{
      readonly id: string;
    }>`DELETE FROM tokens WHERE id = ${input.id}
      AND (${may} = 1 OR scope <> 'dashboard' OR approves IS 0)
      RETURNING id`.pipe(orDieSql);

    if (deleted.length === 0) return yield* kept(input.id);
  });

  const setTokenScope = Effect.fn("Tokens.setTokenScope")(function* (
    input: SetTokenScope,
  ) {
    const caller = yield* calling;
    const counting = yield* counts(caller);
    const may = (yield* mayTake(caller, input.id)) ? 1 : 0;

    // Raised to dashboard by a sign-in that doesn't count, it doesn't either
    const rows = yield* sql<Row>`UPDATE tokens SET scope = ${input.scope},
      approves = CASE
        WHEN scope = 'light' AND ${input.scope} = 'dashboard' AND ${counting ? 1 : 0} = 0 THEN 0
        ELSE approves
      END
      WHERE id = ${input.id} AND scope IN ('light', 'dashboard')
      AND (${may} = 1 OR ${input.scope} <> 'light' OR scope <> 'dashboard' OR approves IS 0)
      RETURNING id, name, scope, machine, person, created_at, last_used, made_by, approves`.pipe(
      orDieSql,
    );

    const row = rows[0];

    if (row === undefined) return yield* kept(input.id);

    return yield* tokenOf(row);
  });

  const countToken = Effect.fn("Tokens.countToken")(function* (
    input: TokenRef,
  ) {
    if (!(yield* counts(yield* calling)))
      return yield* new Unauthorized({
        message: "Only a sign-in that counts can make another one count",
      });

    const rows =
      yield* sql<Row>`UPDATE tokens SET approves = 1 WHERE id = ${input.id} AND scope = 'dashboard'
      RETURNING id, name, scope, machine, person, created_at, last_used, made_by, approves`.pipe(
        orDieSql,
      );

    const row = rows[0];

    if (row === undefined) return yield* new TokenNotFound({ id: input.id });

    return yield* tokenOf(row);
  });

  const claimTokens = Effect.fn("Tokens.claimTokens")(function* (
    input: ClaimTokens,
  ) {
    const caller = yield* calling;
    const at = DateTime.formatIso(yield* DateTime.now);

    const rows = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const mine = yield* standing(caller);

          if (caller === undefined || !(yield* mayClaim(mine)))
            return yield* new Unauthorized({
              message: (yield* claimed)
                ? "Which sign-ins are yours has been said already, once. Make another one count from one that does"
                : "Only a sign-in from before this was recorded can say which are yours, and only once",
            });

          // The first time only the older ones are unknown. Once none counts,
          // any dashboard sign-in can be the user's
          const older = (yield* claimed) ? 0 : 1;

          const picked = yield* sql<Row>`UPDATE tokens SET approves = 1
            WHERE id IN ${sql.in(input.ids)} AND scope = 'dashboard'
            AND (${older} = 0 OR approves IS NULL)
            RETURNING id, name, scope, machine, person, created_at, last_used, made_by, approves`;

          // Refused inside the transaction, so it isn't used up
          if (picked.length === 0)
            return yield* new Unauthorized({
              message: "None of those is a sign-in that could count",
            });

          yield* sql`INSERT INTO token_claim (id, by_token, at) VALUES (1, ${caller}, ${at})
            ON CONFLICT (id) DO UPDATE SET by_token = excluded.by_token, at = excluded.at`;

          return picked;
        }),
      )
      .pipe(orDieSql);

    return yield* Effect.forEach(rows, tokenOf);
  });

  const whoami = Effect.fn("Tokens.whoami")(function* () {
    const caller = yield* Effect.serviceOption(CurrentCaller);

    if (Option.isNone(caller))
      return yield* Effect.die("Nobody is calling to be named");

    const rows =
      yield* sql<Row>`SELECT id, name, scope, machine, person, created_at, last_used, made_by, approves
      FROM tokens WHERE id = ${caller.value.token}`.pipe(orDieSql);

    const row = rows[0];

    if (row === undefined)
      return yield* Effect.die("The caller's token is gone");

    const token = yield* tokenOf(row);
    const claims = yield* mayClaim(row);
    const reopened = claims && (yield* claimed);

    return {
      token: token.id,
      scope: token.scope,
      name: token.name,
      ...(token.person !== undefined && { person: token.person }),
      ...(token.scope === "dashboard" && {
        approves: row.approves === 1,
        claims,
        ...(claims && { reopened }),
      }),
    } satisfies Whoami;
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

  return {
    tokens,
    issueToken,
    issueFrom,
    revokeToken,
    setTokenScope,
    countToken,
    claimTokens,
    whoami,
    verify,
  };
});
