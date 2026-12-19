/**
 * The webhook's signature check: `X-Hub-Signature-256` is the HMAC-SHA256 of
 * the body under the GitHub App's webhook secret.
 */
import { Option, Schema } from "effect";

const SignatureHex = Schema.String.check(
  Schema.isPattern(/^(?:[0-9a-f]{2})+$/),
);

const decodeHex = Schema.decodeUnknownOption(SignatureHex);

/**
 * Whether the header is the body's signature under the secret.
 * `crypto.subtle.verify` compares in constant time. An empty secret never
 * passes, so a Worker deployed without one refuses everything.
 */
export const verify = async (
  secret: string,
  body: string,
  signature: string | null,
) => {
  if (secret === "" || signature === null || !signature.startsWith("sha256="))
    return false;

  const hex = decodeHex(signature.slice("sha256=".length));

  if (Option.isNone(hex)) return false;

  const expected = Uint8Array.from(hex.value.match(/../g) ?? [], (pair) =>
    Number.parseInt(pair, 16),
  );

  const encoder = new TextEncoder();

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );

  return crypto.subtle.verify("HMAC", key, expected, encoder.encode(body));
};
