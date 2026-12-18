/**
 * Infra's `layerSql`: the one `Infra.Service`, put together from its four
 * parts (settings and profiles, tokens, pairing, backups), each over its own
 * tables. It lives with settings because settings come first, and because
 * backups read `backupsKept` from them and pairing issues tokens through
 * tokens, so this is where those meet.
 */
import * as Infra from "@upkeep/api/infra/Service";
import { Effect, Layer } from "effect";
import { make as makeBackups } from "../backups/Backups.ts";
import { make as makePairing } from "../pairing/Pairing.ts";
import { make as makeTokens } from "../tokens/Tokens.ts";
import { make as makeSettings } from "./Settings.ts";

export const layerSql = Layer.effect(
  Infra.Service,
  Effect.gen(function* () {
    const settings = yield* makeSettings;
    const tokens = yield* makeTokens;
    const pairing = yield* makePairing(tokens.issueToken);
    const backups = yield* makeBackups(settings.settings);

    return Infra.Service.of({
      ...settings,
      ...tokens,
      ...pairing,
      ...backups,
    });
  }),
);
