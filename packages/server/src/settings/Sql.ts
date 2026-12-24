/**
 * Infra's `layerSql`: the one `Infra.Service`, put together from its four
 * parts (settings and profiles, tokens, pairing, backups), each over its own
 * tables. It lives with settings because settings come first, and because
 * backups read `backupsKept` from them and pairing issues tokens through
 * tokens, so this is where those meet.
 */
import * as Infra from "@upkeep/api/infra/Service";
import type { Settings, SettingsSave } from "@upkeep/api/infra/Schema";
import { Effect, Layer, PubSub, Stream } from "effect";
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
    const saved = yield* PubSub.unbounded<Settings>();

    return Infra.Service.of({
      ...settings,
      ...tokens,
      ...pairing,
      ...backups,
      setSettings: (input: SettingsSave) =>
        settings
          .setSettings(input)
          .pipe(Effect.tap((next) => PubSub.publish(saved, next))),
      // Subscribed before the read, so a save between the two still arrives
      changes: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const later = yield* PubSub.subscribe(saved);
            const now = yield* settings.settings();

            return Stream.fromSubscription(later).pipe(Stream.prepend([now]));
          }),
        ),
    });
  }),
);
