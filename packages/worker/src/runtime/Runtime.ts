/**
 * The worker's runtime: the one WebSocket it dials out to the server at
 * `channelPath`, sending its token in `authHeader` on the upgrade, then the
 * hello with its machine and protocol, assignments onto its lanes, retry and
 * log streaming, over the multiplexer in `@upkeep/api/mux`. W1 builds it in
 * wave 2. Until then this is the entry the CLI's `upkeep worker` and the
 * system harness start, and it does nothing.
 */
import type { MachineId } from "@upkeep/api/ids";
import { Layer, type Redacted } from "effect";

export interface Options {
  /** The server's base URL, such as `https://upkeep.example`. */
  readonly server: string;
  /** This machine's name, as its token names it. */
  readonly machine: MachineId;
  /** The worker token this machine was paired with. */
  readonly token: Redacted.Redacted;
}

export const layer = (_options: Options): Layer.Layer<never> => Layer.empty;
