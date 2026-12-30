/**
 * The Upkeep server, as the CLI's `upkeep serve` runs it: the host on Bun's
 * HTTP server, with the dashboard built into the binary, the events
 * queue's poller, which starts only when the environment names the queue, and
 * the GitHub App key's start check, which holds a failure when it can't sign,
 * the daily backup, and the announcement on the home network.
 * Other packages, such as the system tests, import its modules by path
 * (`@upkeep/server/host/Host`) so they never build the dashboard.
 */
import { BunHttpServer } from "@effect/platform-bun";
import { Duration, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import * as Daily from "./backups/Daily.ts";
import * as GitHubConfig from "./github/config.ts";
import * as EventsQueue from "./github/Queue.ts";
import * as GitHubTokens from "./github/Tokens.ts";
import * as Bundled from "./host/bundled.ts";
import * as Announce from "./home/Announce.ts";
import * as Host from "./host/Host.ts";
import * as Services from "./host/services.ts";
import * as Probes from "./coordinators/Probes.ts";
import * as HomeAssistant from "./requests/HomeAssistant.ts";
import * as Config from "./store/Config.ts";
import * as Store from "./store/Store.ts";
import * as Secrets from "./tokens/Secrets.ts";

export { version } from "./version.ts";

export interface ServeOptions {
  readonly hostname: string;
  readonly port: number;
}

export { ServerMachine } from "./inbox/waiting.ts";

/** Runs the server until it's interrupted, over the store `ServerConfig` names. */
export const serve = (options: ServeOptions) =>
  Layer.mergeAll(
    Host.layer.pipe(Layer.provide(Bundled.layer)),
    EventsQueue.layer.pipe(Layer.provide(FetchHttpClient.layer)),
    GitHubTokens.layerStartCheck,
    Daily.layer,
    Announce.layer,
  ).pipe(
    Layer.provideMerge(Services.layer),
    Layer.provideMerge(GitHubConfig.layer),
    Layer.provide(Probes.layerHost),
    Layer.provide(HomeAssistant.layerBridge),
    Layer.provide(Secrets.layer),
    Layer.provideMerge(Store.layer),
    Layer.provideMerge(Config.layer),
    Layer.provide(
      BunHttpServer.layer({
        hostname: options.hostname,
        port: options.port,
        gracefulShutdownTimeout: Duration.seconds(3),
      }),
    ),
    Layer.launch,
  );
