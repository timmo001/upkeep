/**
 * Pairing: a short code a new device trades for a token of the scope it was
 * started for, with the name it was given there for a light user or Home
 * Assistant, and a light user's person. A code lasts 10 minutes and works
 * once; completing it issues the token and deletes the pairing in one
 * transaction. A device may say which scopes it takes, and a code for another
 * is left as it was.
 */
import { CurrentCaller } from "@upkeep/api/auth";
import {
  type CompletePairing,
  type IssuedToken,
  NewToken as NewTokenSchema,
  type NewToken,
  PairingExpired,
  PairingWrongKind,
  type Pairing,
  type StartPairing,
  TokenScope,
} from "@upkeep/api/infra/Schema";
import { normalizePairingCode } from "@timmo001/groundwork-pwa/pairing";
import { DateTime, Duration, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { orDieSql } from "../store/Store.ts";
import { Secrets } from "../tokens/Secrets.ts";

/** No 0, O, 1, I or L, so a code read aloud or off a screen isn't misheard. */
const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const codeLength = 8;

/** The largest multiple of the alphabet's size in a byte, so no letter is likelier than another. */
const usable = 256 - (256 % alphabet.length);

const lifetime = Duration.minutes(10);

interface Row {
  readonly scope: string;
  readonly machine: string | null;
  readonly name: string | null;
  readonly person: string | null;
  readonly made_by: string | null;
  readonly expires_at: string;
}

const decodeNewToken = Schema.decodeUnknownEffect(NewTokenSchema);
const decodeScope = Schema.decodeUnknownEffect(TokenScope);

export const make = (
  issueFrom: (
    input: NewToken,
    maker: string | undefined,
  ) => Effect.Effect<IssuedToken>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const secrets = yield* Secrets;

    const newCode = Effect.gen(function* () {
      let code = "";

      while (code.length < codeLength) {
        for (const byte of yield* secrets.bytes(16))
          if (byte < usable && code.length < codeLength)
            code += alphabet.charAt(byte % alphabet.length);
      }

      return code;
    });

    const startPairing = Effect.fn("Pairing.startPairing")(function* (
      input: StartPairing,
    ) {
      const now = yield* DateTime.now;
      const expiresAt = DateTime.addDuration(now, lifetime);
      const code = yield* newCode;

      yield* sql`DELETE FROM pairings WHERE expires_at <= ${DateTime.formatIso(now)}`.pipe(
        orDieSql,
      );

      const name =
        input.scope === "light" || input.scope === "home-assistant"
          ? input.name
          : undefined;

      const person = input.scope === "light" ? input.person : undefined;
      const caller = yield* Effect.serviceOption(CurrentCaller);
      const maker = Option.getOrUndefined(caller)?.token;

      yield* sql`INSERT INTO pairings (code, scope, machine, name, person, made_by, expires_at)
        VALUES (${code}, ${input.scope}, ${input.scope === "worker" ? input.machine : null}, ${name ?? null}, ${person ?? null}, ${maker ?? null}, ${DateTime.formatIso(expiresAt)})`.pipe(
        orDieSql,
      );

      return { code, scope: input.scope, expiresAt } satisfies Pairing;
    });

    const completePairing = Effect.fn("Pairing.completePairing")(function* (
      input: CompletePairing,
    ) {
      const now = yield* DateTime.now;
      // Stored without gaps, so one typed in two groups or lower case still matches
      const code = normalizePairingCode(input.code);

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows =
              yield* sql<Row>`SELECT scope, machine, name, person, made_by, expires_at
              FROM pairings WHERE code = ${code}`;

            const row = rows[0];

            if (row === undefined || row.expires_at <= DateTime.formatIso(now))
              return yield* new PairingExpired({ code: input.code });

            const scope = yield* decodeScope(row.scope).pipe(Effect.orDie);

            // Refused before it's used up, so the right device can still take it
            if (input.scopes !== undefined && !input.scopes.includes(scope))
              return yield* new PairingWrongKind({ scope });

            yield* sql`DELETE FROM pairings WHERE code = ${code}`;

            const fields = {
              name: row.name ?? input.name,
              scope: row.scope,
              ...(row.machine !== null && { machine: row.machine }),
              ...(row.person !== null && { person: row.person }),
            };

            return yield* decodeNewToken(fields).pipe(
              Effect.orDie,
              // Made by whoever started it, never by whoever finishes it
              Effect.flatMap((token) =>
                issueFrom(token, row.made_by ?? undefined),
              ),
            );
          }),
        )
        .pipe(orDieSql);
    });

    return { startPairing, completePairing };
  });
