/**
 * The worker's runtime: the one WebSocket it dials out to the server, the
 * hello with its machine and protocol, assignments onto its lanes, retry and
 * log streaming. W1 builds it in wave 2. Until then this is the entry the
 * CLI's `upkeep worker` and the system harness start, and it does nothing.
 */
import { Layer } from "effect";

export interface Options {
  /** The server's base URL, such as `https://upkeep.example`. */
  readonly server: string;
  /** This machine's name, as the server knows it. */
  readonly machine: string;
}

export const layer = (_options: Options): Layer.Layer<never> => Layer.empty;
