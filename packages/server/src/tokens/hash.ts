/**
 * SHA-256 as lowercase hex, for what Infra stores or records: a token
 * secret's hash and a backup file's. It's here once so no caller wires
 * WebCrypto itself.
 */
import { Effect } from "effect";
import { Digest } from "effect/crypto";

export const sha256Hex = (data: Uint8Array) =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;

    return yield* digest.digestHex(Digest.sha256, data);
  }).pipe(Effect.provide(Digest.layerWebCrypto));

export const sha256HexText = (text: string) =>
  sha256Hex(new TextEncoder().encode(text));
