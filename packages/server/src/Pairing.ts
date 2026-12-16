/**
 * One-time pairing codes for phones and other devices: an 8-character
 * Crockford base32 code valid for 5 minutes in memory, consumed atomically on
 * first use and issuing a standard admin token named after the device. Ten
 * failed attempts within 5 minutes clear every open code.
 */
import { randomBytes } from "node:crypto";
import { pairingUrl } from "@timmo001/groundwork-pwa/pairing";
import { Api } from "@upkeep/api";
import { Clock, Context, Effect, Layer, Option, Redacted, Ref } from "effect";
import type { HttpServerRequest } from "effect/http";
import { Tokens } from "./Tokens";

/** Crockford's base32: no I, L, O or U, so codes read back without mix-ups. */
const codeAlphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** How long a pairing code stays open, in milliseconds. */
export const codeTtlMs = 5 * 60_000;

/** Wrong codes allowed in `codeTtlMs` before every open code is cleared. */
export const maxFailedAttempts = 10;

const maxSlugLength = 63;

/** Generate an 8-character Crockford base32 code. */
const newCode = () =>
  Array.from(randomBytes(8), (byte) => codeAlphabet[byte % 32]).join("");

/** Format an 8-character code as `ABCD-EFGH`. */
export const formatCode = (code: string) =>
  `${code.slice(0, 4)}-${code.slice(4)}`;

/** Normalise a typed code: any case, O as 0, I/L as 1, no dashes or spaces. */
export const normalizeCode = (typed: string) =>
  typed
    .toUpperCase()
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1")
    .replace(/[^0-9A-Z]/g, "");

/** Normalise a device name into a valid `TokenName` slug, falling back to `phone`. */
export const slugifyDeviceName = (name: string | undefined): string => {
  const cleaned = (name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxSlugLength)
    .replace(/-+$/, "");

  return cleaned.length > 0 ? cleaned : "phone";
};

/** Strip trailing slashes from a public URL, returning `none` when blank. */
export const normalizePublicUrl = (
  value: Option.Option<string>,
): Option.Option<string> =>
  Option.flatMap(value, (raw) => {
    const trimmed = raw.trim().replace(/\/+$/, "");

    return trimmed === "" ? Option.none() : Option.some(trimmed);
  });

const firstHeader = (value: string | undefined) =>
  value?.split(",")[0]?.trim() ?? "";

/** Derive the public origin (`scheme://host`) from an incoming HTTP request. */
export const originOf = (
  request: HttpServerRequest.HttpServerRequest,
): string => {
  const forwardedProto = firstHeader(request.headers["x-forwarded-proto"]);
  const forwardedHost = firstHeader(request.headers["x-forwarded-host"]);
  const host = forwardedHost || firstHeader(request.headers["host"]);

  if (host !== "") {
    const proto = forwardedProto || "http";

    return `${proto}://${host}`.replace(/\/+$/, "");
  }

  const parsed = URL.parse(request.url);

  return parsed !== null ? parsed.origin : "http://localhost";
};

const withCollisionSuffix = (base: string, suffix: number): string => {
  const tail = `-${suffix}`;

  const head = base
    .slice(0, Math.max(1, maxSlugLength - tail.length))
    .replace(/-+$/, "");

  return `${head.length > 0 ? head : "phone"}${tail}`;
};

export class Pairing extends Context.Service<
  Pairing,
  {
    /** Issue a new one-time pairing code and link for the given request origin. */
    readonly code: (requestOrigin: string) => Effect.Effect<Api.PairingCode>;
    /** Redeem a one-time pairing code for a phone-named admin token. */
    readonly redeem: (
      input: Api.PairingRedeem,
    ) => Effect.Effect<Api.PairingRedeemed, Api.PairingRefused>;
  }
>()("@upkeep/server/Pairing") {
  static readonly layer = (publicUrl: Option.Option<string> = Option.none()) =>
    Layer.effect(
      Pairing,
      Effect.gen(function* () {
        const tokens = yield* Tokens;
        const configuredBase = normalizePublicUrl(publicUrl);

        // Open codes mapped to their expiry timestamp in epoch milliseconds
        const pending = yield* Ref.make(new Map<string, number>());
        const failedAt = yield* Ref.make<ReadonlyArray<number>>([]);

        const code = Effect.fn("Pairing.code")(function* (
          requestOrigin: string,
        ) {
          const now = yield* Clock.currentTimeMillis;
          const raw = newCode();
          const expires = now + codeTtlMs;

          yield* Ref.update(pending, (codes) => {
            const kept = new Map([...codes].filter(([, until]) => until > now));

            kept.set(raw, expires);

            return kept;
          });

          const formatted = formatCode(raw);

          const base = Option.getOrElse(configuredBase, () =>
            requestOrigin.trim().replace(/\/+$/, ""),
          );

          return {
            code: formatted,
            link: pairingUrl(
              { service: `${base}/pair`, code: formatted },
              "fragment",
            ),
            expires: new Date(expires).toISOString(),
          };
        });

        const consumeCode = Effect.fnUntraced(function* (typed: string) {
          const now = yield* Clock.currentTimeMillis;
          const normalized = normalizeCode(typed);

          const used = yield* Ref.modify(pending, (codes) => {
            const until = codes.get(normalized);

            if (until === undefined || until <= now) return [false, codes];

            const kept = new Map(codes);

            kept.delete(normalized);

            return [true, kept];
          });

          if (used) return;

          const recent = [
            ...(yield* Ref.get(failedAt)).filter((at) => at > now - codeTtlMs),
            now,
          ];

          if (recent.length >= maxFailedAttempts) {
            yield* Ref.set(pending, new Map());
            yield* Ref.set(failedAt, []);
            yield* Effect.logWarning(
              "Cleared every open pairing code after too many wrong attempts",
            );
          } else {
            yield* Ref.set(failedAt, recent);
          }

          return yield* new Api.PairingRefused({
            message: "That pairing code is wrong, used or expired",
          });
        });

        const issueUniqueAdminToken = Effect.fnUntraced(function* (
          baseSlug: string,
        ) {
          for (let attempt = 1; ; attempt += 1) {
            const candidate =
              attempt === 1 ? baseSlug : withCollisionSuffix(baseSlug, attempt);

            const issued = yield* tokens.issue("admin", candidate).pipe(
              Effect.map((token) => Option.some({ token, name: candidate })),
              Effect.catchTag("TokenExists", () =>
                Effect.succeed(Option.none()),
              ),
              Effect.orDie,
            );

            if (Option.isSome(issued)) return issued.value;
          }
        });

        const redeem = Effect.fn("Pairing.redeem")(function* (
          input: Api.PairingRedeem,
        ) {
          yield* consumeCode(input.code);

          const baseSlug = slugifyDeviceName(input.name);
          const { token, name } = yield* issueUniqueAdminToken(baseSlug);

          yield* Effect.logInfo(`Paired device as admin token ${name}`);

          return {
            token: Redacted.value(token),
            name,
            service: { id: "upkeep", name: "Upkeep" },
          };
        });

        return Pairing.of({ code, redeem });
      }),
    );
}
