/**
 * Pairing: a short code a new device trades for a token of the scope it was
 * started for, and for a light user, their name and person. A code lasts 10
 * minutes and works once; completing it issues the token and deletes the
 * pairing in one transaction.
 */
import {
  type CompletePairing,
  type IssuedToken,
  NewToken as NewTokenSchema,
  type NewToken,
  PairingExpired,
  type Pairing,
  type StartPairing,
} from "@upkeep/api/infra/Schema";
import { normalizePairingCode } from "@timmo001/groundwork-pwa/pairing";
import { DateTime, Duration, Effect, Schema } from "effect";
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
  readonly expires_at: string;
}

const decodeNewToken = Schema.decodeUnknownEffect(NewTokenSchema);

export const make = (
  issueToken: (input: NewToken) => Effect.Effect<IssuedToken>,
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

      yield* sql`INSERT INTO pairings (code, scope, machine, name, person, expires_at)
        VALUES (${code}, ${input.scope}, ${input.scope === "worker" ? input.machine : null}, ${name ?? null}, ${person ?? null}, ${DateTime.formatIso(expiresAt)})`.pipe(
        orDieSql,
      );

      return { code, scope: input.scope, expiresAt } satisfies Pairing;
    });

    const completePairing = Effect.fn("Pairing.completePairing")(function* (
      input: CompletePairing,
    ) {
      const now = yield* DateTime.now;
      // Codes are shown as XXXX-XXXX but stored without the dash
      const code = normalizePairingCode(input.code);

      return yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows =
              yield* sql<Row>`SELECT scope, machine, name, person, expires_at
              FROM pairings WHERE code = ${code}`;

            const row = rows[0];

            if (row === undefined || row.expires_at <= DateTime.formatIso(now))
              return yield* new PairingExpired({ code: input.code });

            yield* sql`DELETE FROM pairings WHERE code = ${code}`;

            const fields = {
              name: row.name ?? input.name,
              scope: row.scope,
              ...(row.machine !== null && { machine: row.machine }),
              ...(row.person !== null && { person: row.person }),
            };

            return yield* decodeNewToken(fields).pipe(
              Effect.orDie,
              Effect.flatMap(issueToken),
            );
          }),
        )
        .pipe(orDieSql);
    });

    return { startPairing, completePairing };
  });
