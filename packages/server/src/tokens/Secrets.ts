/**
 * Where token secrets and pairing codes come from, and nothing else: real
 * random bytes in the server, Effect's `Random` in tests so Tear can replay.
 */
import { Context, Effect, Layer, Random } from "effect";

export class Secrets extends Context.Service<
  Secrets,
  { readonly bytes: (length: number) => Effect.Effect<Uint8Array> }
>()("@upkeep/server/tokens/Secrets") {}

export const layer = Layer.succeed(
  Secrets,
  Secrets.of({
    bytes: (length) =>
      Effect.sync(() => crypto.getRandomValues(new Uint8Array(length))),
  }),
);

export const layerRandom = Layer.succeed(
  Secrets,
  Secrets.of({
    bytes: (length) =>
      Effect.forEach(Array.from({ length }), () =>
        Random.nextIntBetween(0, 255),
      ).pipe(Effect.map((values) => Uint8Array.from(values))),
  }),
);
