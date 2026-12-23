/**
 * The server's own configuration, read once through Effect `Config`: where
 * its state and the wiki checkout live, its time zone, and the trial switch.
 * `hold` makes every run's outputs held; the Inbox door isn't config, it's
 * set through the Inbox service.
 */
import { Config, Context, DateTime, Effect, Layer, Option } from "effect";

export class ServerConfig extends Context.Service<
  ServerConfig,
  {
    readonly stateDir: string;
    readonly wikiDir: string;
    readonly zone: DateTime.TimeZone;
    readonly hold: boolean;
    /** The dashboard's address as people reach it, so a link can be absolute; empty when it isn't set. */
    readonly publicUrl: string;
    /** Whether an https `publicUrl` is announced on the home network. */
    readonly announce: boolean;
    /** The name it's announced under; empty for one made from the server's id. */
    readonly announceName: string;
  }
>()("@upkeep/server/store/ServerConfig") {}

/** `UPKEEP_STATE_DIR`, `UPKEEP_WIKI_DIR`, `UPKEEP_ZONE` (the host's zone by default), `UPKEEP_HOLD` (false), `UPKEEP_PUBLIC_URL` (none), `UPKEEP_ANNOUNCE` (true) and `UPKEEP_ANNOUNCE_NAME` (none). */
export const layer = Layer.effect(
  ServerConfig,
  Effect.gen(function* () {
    const stateDir = yield* Config.String("UPKEEP_STATE_DIR");
    const wikiDir = yield* Config.String("UPKEEP_WIKI_DIR");

    const hold = yield* Config.Boolean("UPKEEP_HOLD").pipe(
      Config.withDefault(false),
    );

    const named = yield* Config.option(Config.String("UPKEEP_ZONE"));

    const zone = Option.isNone(named)
      ? DateTime.zoneMakeLocal()
      : yield* Option.match(DateTime.zoneFromString(named.value), {
          onNone: () =>
            Effect.die(`UPKEEP_ZONE is not a time zone: ${named.value}`),
          onSome: Effect.succeed,
        });

    const publicUrl = yield* Config.String("UPKEEP_PUBLIC_URL").pipe(
      Config.withDefault(""),
    );

    const announce = yield* Config.Boolean("UPKEEP_ANNOUNCE").pipe(
      Config.withDefault(true),
    );

    const announceName = yield* Config.String("UPKEEP_ANNOUNCE_NAME").pipe(
      Config.withDefault(""),
    );

    return ServerConfig.of({
      stateDir,
      wikiDir,
      zone,
      hold,
      publicUrl,
      announce,
      announceName,
    });
  }),
);

/**
 * Only `UPKEEP_STATE_DIR`, for `upkeep token issue`, which opens the store
 * and nothing else: it has no wiki folder, runs in the host's zone and
 * holds nothing, so it doesn't ask for the rest.
 */
export const layerStore = Layer.effect(
  ServerConfig,
  Effect.gen(function* () {
    const stateDir = yield* Config.String("UPKEEP_STATE_DIR");

    return ServerConfig.of({
      stateDir,
      wikiDir: "",
      zone: DateTime.zoneMakeLocal(),
      hold: false,
      publicUrl: "",
      announce: false,
      announceName: "",
    });
  }),
);

/** A fixed configuration for tests; `overrides` replace the defaults. */
export const layerTest = (overrides: Partial<ServerConfig["Service"]> = {}) =>
  Layer.succeed(
    ServerConfig,
    ServerConfig.of({
      stateDir: "/tmp/upkeep-test/state",
      wikiDir: "/tmp/upkeep-test/wiki",
      zone: DateTime.zoneMakeOffset(0),
      hold: false,
      publicUrl: "",
      announce: false,
      announceName: "",
      ...overrides,
    }),
  );
