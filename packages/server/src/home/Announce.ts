/**
 * The server's announcement on the home network (DNS-SD), so Home Assistant
 * finds it: `_upkeep._tcp` with its lasting id, its version and its address.
 * Only a server with an https `UPKEEP_PUBLIC_URL` announces, and
 * `UPKEEP_ANNOUNCE=false` turns it off. A network with no multicast is logged
 * and never stops the server.
 */
import { Bonjour } from "bonjour-service";
import { Effect, Layer } from "effect";
import * as Guard from "../host/guard.ts";
import { serverId } from "../store/baseline.ts";
import { ServerConfig } from "../store/Config.ts";

/** What to announce, or nothing when this server shouldn't. */
export const announcementOf = (config: {
  readonly announce: boolean;
  readonly publicUrl: string;
}) => {
  if (!config.announce || !URL.canParse(config.publicUrl)) return undefined;

  const url = new URL(config.publicUrl);

  if (url.protocol !== "https:") return undefined;

  return {
    url: config.publicUrl,
    port: url.port === "" ? 443 : Number(url.port),
  };
};

/** An mDNS responder for as long as the scope lasts, saying goodbye as it goes. */
const responder = Effect.gen(function* () {
  const context = yield* Effect.context();

  const failed = (error: Error) => {
    Effect.runForkWith(context)(
      Effect.logWarning("Announcing on the network failed", error),
    );
  };

  return yield* Effect.acquireRelease(
    Effect.sync(() => {
      const bonjour = new Bonjour(undefined, failed);

      // A socket error is emitted by the responder underneath, which
      // bonjour-service doesn't listen to: unheard, it would stop the server
      bonjour["server"]["mdns"].on("error", failed);

      return bonjour;
    }),
    (bonjour) =>
      Effect.callback<void>((resume) => {
        bonjour.unpublishAll(() => bonjour.destroy(() => resume(Effect.void)));
      }).pipe(Effect.interruptible, Effect.timeout("2 seconds"), Effect.ignore),
  );
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const announcement = announcementOf(config);

    if (announcement === undefined) return;

    const id = yield* serverId;
    const version = yield* Guard.RunningVersion;
    const bonjour = yield* responder;

    bonjour.publish({
      // Two servers on one network need two names
      name: config.announceName || `Upkeep ${id.slice(-4)}`,
      type: "upkeep",
      port: announcement.port,
      txt: { id, version, url: announcement.url },
    });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Announcing on the network failed", cause),
    ),
  ),
);
