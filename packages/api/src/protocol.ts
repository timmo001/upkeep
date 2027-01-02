/**
 * The protocol workers, the CLI, the plugin and the dashboard speak with the
 * server, and the routes they speak it on. Raise `protocol` with any change
 * to an RPC group's shape; the server refuses a worker on another protocol,
 * and a release ships in the same rollout so mise-installed workers can
 * catch up. A review commit's `message` didn't raise it: an older server drops
 * it and an older worker ignores it, and either way the change lands as
 * before. `sessions.link`'s optional `repo` didn't raise it: an older server
 * ignores it, the plugin retries without it on an older binary, and a bump
 * would strand machines not yet upgraded. Its optional `profile` and `named`
 * and `sessions.subagentModels` didn't either: an older server ignores those
 * two and refuses the other, and a subagent starts on its agent's model. A
 * move's `listed` didn't: an older client reads it as a provider error.
 * `worker.catalog`, `worker.command`,
 * `sessions.catalog` and `sessions.command` didn't either: an older worker
 * answers them `WorkerOutdated`, and `skills` go to a session only from what
 * its catalogue returned, so one that can't list is never sent a field it
 * would drop. A transcript message's `skills` didn't either: an older server
 * or dashboard ignores it, and an older worker never sends it. A message's
 * `media` and `sessions.recordMedia` didn't either: an older worker never
 * calls it, and a newer one logs once that an older server takes no pictures.
 * `infra.changes` didn't either: only the dashboard, which the server itself
 * serves, follows it. A move's plain folder's `scratch` didn't: an older worker
 * ignores it and lands as it did before. `github.coAuthor` didn't: an older
 * worker never calls it, and a newer one pushes without the co-author when an
 * older server can't answer. `inbox.report` and `inbox.waiting` didn't: an
 * older server refuses a worker's report, which the worker logs once. Nor did
 * a report's `resolved`, which an older server ignores, or `work.queue` and
 * `work.update`'s `status`, `place` and `session`: an older server ignores the
 * three and doesn't answer the one, and only newer callers ask.
 * `notifier.computers` and `notifier.setComputer` didn't: only the dashboard,
 * which the server itself serves, calls them. A session list's `since` didn't:
 * an older server drops it and lists every session, as the dashboard did.
 * Nor did `sessions.start`'s `by`: an older server drops it, and the plugin
 * retries without it on an older binary.
 * `sessions.scriptStuck` and `sessions.nudgeFailed` didn't either: an older
 * worker never calls them, and a newer one logs that an older server refused
 * its report. Nor did `worker.stopScript`, which the server only asks of a
 * worker that reported a stuck script. `sessions.start`'s `hint` didn't: an
 * older client ignores it, and an older server never sends it. Nor did its
 * `files`: an older CLI sends none, and an older server would drop them, so the
 * server is updated first. Nor did its `needs`, which an older server drops,
 * or a session's `wished`, which an older client ignores. Nor did
 * `work.counts`: only the dashboard calls it, and an older server refuses that
 * one call, not the connection.
 * `sessions.follow`'s `after`, a transcript message's `unfinished` and the
 * follow's `AfterNotFound` didn't: an older server or worker drops `after`, so
 * it never answers that error and follows as it did; an older server or
 * dashboard drops `unfinished`, an older worker never sends it, and an older
 * dashboard sends no `after` and takes a message sent again in its place.
 * `brief` and `sessions.message` didn't either. An older worker sends messages
 * whole and answers `sessions.message` with `WorkerOutdated`; an older server
 * drops the page's `brief` and asks a newer worker for neither; and an older
 * page asks for neither. The page is bundled into its server, so it's newer
 * than it only after a rollback, until it's loaded again. `loadLimits.machines`
 * and the end of the general `inUse` didn't: an older client ignores the one
 * and what it still sends of the other is dropped. Nor did a load's `limits`.
 * 32: attached files upload over plain HTTP, and messages carry them by id.
 * 33: workers report every permission request and how it ended, and held items
 * carry who has a permission and answers from OpenCode.
 * `askedBy` on `PermissionContext` and `PermissionFacts` (so `AskedPermission`,
 * `RecordedPermission` and `PermissionRecord`) didn't raise it: an older server
 * or dashboard ignores it, and an older worker never sends it. A coordinator's
 * optional `asleepAt` and `coordinators.sleep` didn't either: an older client
 * ignores the one and never calls the other, workers read neither, and a bump
 * would strand machines not yet upgraded.
 */
export const protocol = 33;

/**
 * The dashboard's build version on every request, and the running server's on
 * every response. A server that finds the dashboard behind answers 426 with
 * the running version, and the dashboard shows a Reload prompt (release-17:
 * 3l).
 */
export const clientVersionHeader = "x-upkeep-version";

export const serverVersionHeader = "x-upkeep-server-version";

/**
 * Says a plugin token's call comes from one of the OpenCode plugin's tools,
 * which stamp the calling session themselves, and not from a shell that found
 * the token. The plugin has the CLI send it by setting `toolCallEnv` on the one
 * process it starts. It stops a shortcut, not an agent that forges it.
 */
export const toolCallHeader = "x-upkeep-tool-call";

export const toolCallEnv = "UPKEEP_TOOL_CALL";

/**
 * `ServerRpcs` for the dashboard, CLI and plugin: Effect RPC over HTTP POST
 * with the NDJSON serialization. Streams arrive as a chunked response.
 */
export const rpcPath = "/api/rpc";

/**
 * `ServerRpcs` for the dashboard: the same group over one WebSocket, so every
 * call and stream shares one connection, where HTTP/1.1 would hold one each
 * and a browser opens only six to a server. A browser can't set a header on
 * a WebSocket, so the page offers two subprotocols, `rpcSocketProtocol` then
 * `bearerProtocol(token)`, and the server answers with the first; the token
 * stays out of the URL and so out of every log.
 */
export const rpcSocketPath = "/api/rpc/socket";

export const rpcSocketProtocol = "upkeep.rpc";

export const bearerProtocolPrefix = "upkeep.bearer.";

export const bearerProtocol = (token: string) =>
  `${bearerProtocolPrefix}${token}`;

/**
 * The worker channel: a WebSocket upgrade, with Effect RPC both ways over it
 * through the multiplexer in `mux.ts`.
 */
export const channelPath = "/api/channel";

/**
 * A move's pack, as one file over plain HTTP with a worker token, too big for
 * a message: the old machine `PUT`s it, the new one `GET`s it, and the server
 * keeps it only until the move is over.
 */
export const movePackPath = (move: string) => `/api/moves/${move}/pack`;

/**
 * The server's copy of a session, over plain HTTP with a worker token: its
 * machine's worker `PUT`s it, and no route gives it back.
 */
export const sessionSnapshotPath = (session: string) =>
  `/api/sessions/${encodeURIComponent(session)}/snapshot`;

/**
 * The secrets a copy's pack left on its machine, sent beside the pack so the
 * server can keep it without decoding it: `encodeURIComponent` of a JSON list.
 * Its presence says the body is a pack rather than why there's none.
 */
export const snapshotLeftHeader = "x-upkeep-snapshot-left";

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
 * the channel's upgrade, which is where its identity comes from; the
 * dashboard's socket carries it as `bearerProtocol(token)` instead.
 */
export const authHeader = "authorization";

export const bearer = (token: string) => `Bearer ${token}`;
