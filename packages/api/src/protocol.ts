/**
 * The protocol workers, the CLI, the plugin and the dashboard speak with the
 * server, and the routes they speak it on. Raise `protocol` with any change
 * to an RPC group's shape; the server refuses a worker on another protocol,
 * and a release ships in the same rollout so mise-installed workers can
 * catch up.
 */
export const protocol = 15;

/**
 * `ServerRpcs` for the dashboard, CLI and plugin: Effect RPC over HTTP POST
 * with the NDJSON serialization. Streams arrive as a chunked response.
 */
export const rpcPath = "/api/rpc";

/**
 * The worker channel: a WebSocket upgrade, with Effect RPC both ways over it
 * through the multiplexer in `mux.ts`.
 */
export const channelPath = "/api/channel";

/** Pairing, over plain HTTP: a new device has no token yet. */
export const pairingPaths = {
  /** POST `StartPairing` with a dashboard token; answers `Pairing`. */
  start: "/api/pairing/start",
  /** POST `CompletePairing` with no token; answers `IssuedToken`. */
  complete: "/api/pairing/complete",
} as const;

/**
 * Every route but `/api/health`, `pairingPaths.complete` and the dashboard's
 * static files needs `Authorization: Bearer <token>`. The worker sends it on
 * the channel's upgrade, which is where its identity comes from.
 */
export const authHeader = "authorization";

export const bearer = (token: string) => `Bearer ${token}`;
