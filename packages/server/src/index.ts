/**
 * The Upkeep server, as the CLI's `upkeep serve` runs it: the host on Bun's
 * HTTP server, with the dashboard built into the binary. Other packages,
 * such as the system tests, import its modules by path (`@upkeep/server/
 * host/Host`) so they never build the dashboard.
 */
import { BunHttpServer } from "@effect/platform-bun";
import { Duration, Layer } from "effect";
import * as Bundled from "./host/bundled.ts";
import * as Host from "./host/Host.ts";

export { version } from "./version.ts";

export interface ServeOptions {
  readonly hostname: string;
  readonly port: number;
}

/** Runs the server until it's interrupted. */
export const serve = (options: ServeOptions) =>
  Host.layer.pipe(
    Layer.provide(Bundled.layer),
    Layer.provide(
      BunHttpServer.layer({
        hostname: options.hostname,
        port: options.port,
        gracefulShutdownTimeout: Duration.seconds(3),
      }),
    ),
    Layer.launch,
  );
