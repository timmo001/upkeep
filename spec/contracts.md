# Contracts

The rebuild's contracts live in `@upkeep/api` (`packages/api/src/`). They are
types and schemas only: no runtime code beyond `layerRemote`. Every part
builds against them, and only the integrator changes them. A builder who
needs a change flags it rather than editing here or in `packages/api/`.

This file says what the code holds and why; the code is the source of truth
for the exact fields.

## Conventions

Each service has one folder, `packages/api/src/<domain>/`:

- `Schema.ts`: its records, ids, payloads and typed errors. Records are a
  `Schema.Struct` plus an interface of the same name; errors are
  `Schema.TaggedError`.
- `Service.ts`: `Interface`, with one struct payload per method, and
  `class Service extends Context.Service<Service, Interface>()("@upkeep/api/<domain>/Service")`.
- `Rpc.ts`: `class Rpcs extends RpcGroup.make(...)`, with tags
  `"<domain>.<op>"`, and `layerRemote`, built from the group with `call()`
  and `stream()` from `src/remote.ts`. Over the wire, a transport failure is
  a defect, not a typed error, so `layerRemote` has the same interface as
  the server's layer. The CLI, plugin and dashboard catch it at their edge.

The server implements each service as `layerSql` in
`server/src/<domain>/`, over its own tables only (one owner per table). The
service's table statements go in `server/src/<domain>/schema.ts`. Tests run
`layerSql` over `:memory:`, never a hand-written fake.

Clock, ids and randomness come from Effect's `Clock` and `Random`, so Tear
can replay a whole system.

One `effect` version, 4.2.1, across the packages, with one exception: the
OpenCode plugin (`packages/opencode`) stays on 4.1.0, the version
`@opencode/plugin` 2.6.4 pins. It moves when the plugin package does.

## Ids

`src/ids.ts` holds the branded ids every service shares: `CoordinatorId`
(a slug; `builtInCoordinators` lists the seven), `RepoSlug`, `Sha`,
`SessionId`, `MachineId`, `ProjectId`, `GoalId`, `WorkId`, `AutomationId`,
`RunId`, `HeldId`, `LogEntryId`, `CheckId`, `MessageId`, `InboxThreadId`,
`InboxMessageId`, `WikiPath` and `DeliveryId`, plus `Instant` (a UTC time as
an ISO string) and `Json`.

## Services

| Service      | Folder          | Part | Operations                                                                                                                                                                    |
| ------------ | --------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Infra        | `infra/`        | S1   | `settings`, `setSettings`, `profiles`, `setProfiles`, `tokens`, `issueToken`, `revokeToken`, `verify`, `startPairing`, `completePairing`, `backups`, `backup`, `checkRestore` |
| Coordinators | `coordinators/` | S2   | `list`, `get`, `create`, `update`, `route`, `send`, `reply`, `accept`, `decline`, `markRead`, `messages`, `brief`, `attachSession`, `freshSession`, `retire`                  |
| Work         | `work/`         | S3   | `projects`, `createProject`, `goals`, `createGoal`, `get`, `list`, `create`, `update`, `advance`, `link`, `unlink`, `fanOut`, `workOn`, `release`, `claims`, `ownerOf`        |
| Log          | `log/`          | S4   | `append`, `read`, `day`, `rollUp`, `keepRaw`, `raw`, `prune`, `tail` (stream)                                                                                                 |
| Held         | `held/`         | S5   | `hold`, `get`, `list`, `answer`, `withdraw`, `inboxPayload`, `markSent`, `changes` (stream)                                                                                   |
| Automations  | `automations/`  | S6   | `list`, `get`, `reload`, `validate`, `setEnabled`, `tryIt`                                                                                                                    |
| Runs         | `runs/`         | S7   | `queue`, `get`, `list`, `cancel`, `claim`, `heartbeat`, `progress`, `finish`, `park`, `unpark`, `parks`, `emit`                                                               |
| Machines     | `machines/`     | S8   | `list`, `get`, `hello`, `setPlacement`, `place`, `forget`                                                                                                                     |
| Sessions     | `sessions/`     | S9   | `start`, `get`, `list`, `ownerOf`, `link`, `wake`, `compact`, `fresh`, `end`, `observe`                                                                                       |
| Live         | `live/`         | S9   | `snapshot`, `changes` (stream), `explain`                                                                                                                                     |
| Wiki         | `wiki/`         | S10  | `index`, `page`, `search`, `brief`, `propose`, `proposals`, `land`, `reject`, `approve`, `rely`, `notices`, `stamp`, `reindex`                                                |
| Inbox        | `inbox/`        | S11  | `doors`, `send`, `sendHeld`, `withdraw`, `ingest`, `threads`                                                                                                                  |
| GitHub       | `github/`       | S12  | `ingest`, `events`, `token`, `attention`, `refreshAttention`                                                                                                                  |
| Notifier     | `notifier/`     | S12  | `notify`, `subscribe`, `unsubscribe`, `subscriptions`, `publicKey`                                                                                                            |
| Checks       | `checks/`       | S13  | `start`, `finish`, `fresh`, `list`                                                                                                                                            |

The shapes that carry his decisions are in the plan (0.3) and in the
schemas: `Work` with only the stages it needs and its flow options;
`sessions.start`, where the owner comes from the parent session, then the
work, then General flagged as unowned, never the newest coordinator, and a
failed link is the typed `LinkFailed`; `work.workOn` with its two hard stops,
`BranchClaimed` and `ShepherdFixRunning`.

## Protocol

`src/protocol.ts` sets `protocol = 15`. A worker says its protocol in
`machines.hello`, and the server refuses another with `ProtocolMismatch`.
`GET /api/health` answers `{ version, protocol }`.

Raising it means a release in the same rollout, as `AGENTS.md` says.

### One group for every caller

`src/server.ts` merges every service's `Rpcs` into `ServerRpcs`, behind the
`Authenticated` middleware (`src/auth.ts`). The middleware verifies the
caller's token, from the connection's login on the WebSocket upgrade or the
HTTP request, and provides `CurrentCaller`. A handler refuses a scope that
may not call it, and checks a worker's `machine` fields against its login.
The dashboard, CLI and plugin call `ServerRpcs` over the server's RPC route;
workers call it over their channel. `src/server.test.ts` checks that no two
tags collide.

### The worker channel

Each worker dials one WebSocket to the server and Effect RPC runs both ways
over it. The worker calls `ServerRpcs`; the server calls `WorkerRpcs`
(`src/channel.ts`) on the same socket:

| Tag                    | Does                                                                             |
| ---------------------- | -------------------------------------------------------------------------------- |
| `worker.describe`      | What the worker runs now: machine, version, protocol, free lanes, runs, sessions |
| `worker.nudge`         | There may be runs to claim; the worker calls `runs.claim`                        |
| `worker.cancelRun`     | Stops a run here, or `NotRunningHere`                                            |
| `worker.followRun`     | The run's log as it's written, from the start (stream)                           |
| `worker.startSession`  | Starts a session; repeating its `key` returns the one already started            |
| `worker.message`       | Sends a session a message                                                        |
| `worker.compact`       | Compacts a session                                                               |
| `worker.stopSession`   | Stops a session                                                                  |
| `worker.notify`        | A desktop notification on this machine                                           |
| `worker.inboxSend`     | Sends through this machine's Inbox door, keyed                                   |
| `worker.inboxWithdraw` | Withdraws a message through this machine's door                                  |
| `worker.selfUpdate`    | Updates the worker to a version                                                  |

#### What the RPC spike proved

The spike (plan 0.6) ran Effect RPC from `effect` 4.2.1 both ways over the
worker's one WebSocket: typed calls each way, a streamed response each way,
typed errors, and recovery after a dropped link, a `kill -9` of the server,
a half-open link (the server stopped with `SIGSTOP`) and 20 drops in a row
with calls in flight. The fallback, RPC one way plus the old framed channel
back, isn't needed.

Effect RPC has no two-way mode of its own: `RpcClient` ignores a request
that arrives from the server, and both stock socket protocols want a socket
to themselves. So the link is a small multiplexer we own (about 90 lines in
the spike), which splits the one real socket into two virtual ones. Each
frame starts with the side that made the call, `W` for the worker or `S` for
the server, then the stock JSON message. Each side sends frames that start
with its own letter to its `RpcClient` and its peer's to its `RpcServer`.
Request ids are separate per direction, so they never collide. Above the
multiplexer, the stock `RpcClient.layerProtocolSocket` and
`RpcServer.layerProtocolSocketServer` run unchanged on both ends.

```mermaid
flowchart LR
  subgraph Worker
    WC[RpcClient ServerRpcs] -- "W frames" --> WM[Mux]
    WM -- "S frames" --> WS[RpcServer WorkerRpcs]
  end
  WM <== one WebSocket ==> SM
  subgraph Server
    SM[Mux] -- "W frames" --> SS[RpcServer ServerRpcs, one for all workers]
    SC[RpcClient WorkerRpcs, one per connection] -- "S frames" --> SM
  end
```

What every contract and caller has to allow for:

- A call in flight when the link drops fails with `RpcClientError` and isn't
  replayed; the handler on the far side is interrupted. So every call that
  changes state carries a `key`, and repeating a key returns the first
  result, which makes a retry after a drop safe.
- A call made while disconnected fails at once; it doesn't wait for the link.
  Callers that should wait retry on a schedule.
- The stock ping timeout only fails the client's own reader, so the worker
  wires `onPingTimeout` to close the real WebSocket, and a half-open link
  redials. The server's per-connection client does the same or relies on
  the worker redialling.
- Handlers only see a connection number. The worker's identity comes from
  its login on the upgrade, kept in a map from connection to machine.
- The server makes one `WorkerRpcs` client per connection and looks it up by
  machine. A dead link's writer fails, so an old reply can't cross into a
  new connection.
- The worker dials each attempt with `Socket.fromWebSocket(..., {
disableReconnects: true })` through `Socket.WebSocketConstructor`, so it can
  send its login header.
- The multiplexer's queues are unbounded. RPC streams have per-chunk
  backpressure already, so only a flood of separate calls could grow them;
  bounding them is a later change if it's needed.
- JSON only: the side marker is a character. MessagePack would need a byte
  instead.

The spike didn't cover Tear models of the multiplexer, TLS or a proxy in
between, more than one worker at once, or load. W1 adds a Tear model of the
multiplexer (seeded drops and kills against concurrent calls both ways), and
the `runs` system suite covers two workers.

## The step registry

`src/steps.ts` holds every step an automation can run, by id, with its typed
input, as the `StepCall` tagged union. The definition parser decodes each
step call with it, so a wrong input is a validation error, not a failed run.

| Step              | Input                                       | Part                      |
| ----------------- | ------------------------------------------- | ------------------------- |
| `noop`            | nothing                                     | C4, for `upkeep selftest` |
| `labels`          | `repo`                                      | W5a                       |
| `wiki-filing`     | `batch?`                                    | W9                        |
| `wiki-check`      | `coordinator?`                              | W9                        |
| `decision-check`  | `range`: day or week                        | W9                        |
| `machine-stages`  | `stage`, `machine?`                         | W9                        |
| `hass-scan`       | `repo?`                                     | W9                        |
| `releases`        | `repo?`, `mode`: released or unreleased     | W6                        |
| `ci`              | `repo`, `sha`, `workflow?`                  | W6                        |
| `notifications`   | nothing                                     | W6                        |
| `activity`        | `coordinator?`                              | W6                        |
| `daily-summary`   | nothing                                     | W6                        |
| `catch-up`        | `coordinator`, `areas?`                     | W6                        |
| `drift`           | `repo?`, `parts`: pins, sources, branches   | W7                        |
| `skills`          | `repo?`, `mode`: changes or consumers       | W7                        |
| `model-check`     | nothing                                     | W7                        |
| `deps`            | `repo`                                      | W5                        |
| `bump`            | `repo`, `package`, `version`                | W5                        |
| `sync`            | `repo`                                      | W5                        |
| `stalled-updates` | `repo?`                                     | W5                        |
| `shepherd`        | `repo?`, `pr?`, `mode`: watch, fix or sweep | W8                        |
| `review`          | `repo`, a PR, a branch or a range           | W3                        |
| `agent`           | `role`, `prompt`, `output`, `repo?`         | W3                        |

`agent` and `review` start sessions; every other step is a script. A step is
declared with `defineStep({ id, check, act })`: `check` is a script that
returns findings, and `act` runs only when `check` found something, so a
quiet repository costs no agent. `act` returns a `StepOutcome` (`nothing`,
`done`, `held` or `failed`, with its findings and outputs, and whether a
session was started). Every output a step makes is an `Output`: a push, a
pull request, a comment, labels, a report, a held item or work. Try it and
the trial set `hold` in the step's context, and the step holds its outputs
instead of making them.

An agent step is held to one of the output contracts: `findings`, `change`,
`review`, `report`, `wiki-proposals` or `answer`.

## Pure modules

These decide without I/O, so they are plain functions that take everything
as values, are property-tested, and are shared where both ends need them.
Phase 0 names their signatures; their parts implement them.

| Module                              | Signature         | Part | Rule                                                                                                                                                                                                    |
| ----------------------------------- | ----------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api/src/coordinators/route.ts`     | `Route`           | S2   | First match: open work on the subject, a named coordinator, the exact repository, a repository path entry (ranked above owner globs), the longest owner glob, the machine, the topic, otherwise General |
| `api/src/automations/definition.ts` | `ParseDefinition` | S6   | A wiki file in, a `Definition` or its issues out; the server's index and the dashboard's editor both use it                                                                                             |
| `api/src/held/order.ts`             | `HeldOrder`       | S5   | Urgent first, then items that ask him by age, then the rest by age; superseded and withdrawn never show                                                                                                 |
| `api/src/notifier/decide.ts`        | `Decide`          | S12  | Whether and where a notification goes, from work time, away, targets and recent keys                                                                                                                    |
| `api/src/outputs.ts`                | `ParseOutput`     | W3   | An agent's final message in, its contract's outcome or what's wrong out; a broken contract is a failed step, never a guess                                                                              |
| `server/src/runs/gate.ts`           | `Gate`            | S7   | Off, parked and an own push are refused; a time `when` doesn't allow is deferred; a matching open run merges; anything else is queued. Every way of queueing calls it, by hand included                 |
| `server/src/runs/schedule.ts`       | `Due`, `WorkTime` | S7   | Which cron firing is due, with catch-up firing a missed schedule once; the work-time calendar the gate defers by                                                                                        |

## Error shapes

Every typed error is a `Schema.TaggedError` in its service's `Schema.ts`, so
it crosses the wire as itself and callers match on `_tag`. Errors name what
went wrong with the thing asked for, not how the server failed:

| Service      | Errors                                                                                                                  |
| ------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Infra        | `TokenNotFound`, `Unauthorized`, `PairingExpired`, `BackupNotFound`, `BackupFailed`, `RestoreRefused`                   |
| Coordinators | `CoordinatorNotFound`, `CoordinatorExists`, `CoordinatorRetired`, `MessageNotFound`, `AlreadyDeclined`, `MessageClosed` |
| Work         | `WorkNotFound`, `GoalNotFound`, `ProjectNotFound`, `StageNotAllowed`, `BranchClaimed`, `ShepherdFixRunning`             |
| Log          | `RawLogGone`                                                                                                            |
| Held         | `HeldNotFound`, `AlreadyAnswered`, `HeldClosed`, `InvalidAnswer`                                                        |
| Automations  | `AutomationNotFound`, `InvalidDefinition`                                                                               |
| Runs         | `RunNotFound`, `LeaseLost`                                                                                              |
| Machines     | `MachineNotFound`, `ProtocolMismatch`, `NoMachine`                                                                      |
| Sessions     | `SessionNotFound`, `LinkFailed`, `NoRunner`, `SessionEnded`                                                             |
| Live         | `LiveItemGone`                                                                                                          |
| Wiki         | `PageNotFound`, `ProposalNotFound`, `NotApproved`, `LandingFailed`                                                      |
| Inbox        | `InboxUnreachable`, `ThreadNotFound`                                                                                    |
| GitHub       | `NoInstallation`, `GitHubUnavailable`                                                                                   |
| Notifier     | `SubscriptionNotFound`                                                                                                  |
| Checks       | `CheckNotFound`                                                                                                         |
| Channel      | `NotRunningHere`, `RunnerFailed`, `UpdateFailed`                                                                        |
| Steps        | `StepFailed`, with `transient` for a failure that will pass, such as a rate limit                                       |

Transport failures (`RpcClientError`) are defects in `layerRemote`, as above,
and a store failure (`SqlError`) is a defect in `layerSql`: neither is part of
any interface.

## The store

`server/src/store/baseline.ts` is the one migration the rebuild starts from.
It runs each service's `statements` from its `schema.ts` in a fixed order
(Infra first, then each service in the order its part is built, so a later
service's foreign keys find their tables), in one transaction, then writes
`schemaGeneration` (`"rebuild-1"`, in `api/src/infra/Schema.ts`) to the `meta`
table. Running it again changes nothing. The restore check
(`infra.checkRestore`) refuses any store without the marker, so a legacy
store can't be restored into the rebuild by mistake.

## The host

`server/src/host/Host.ts` serves `GET /api/health` and the dashboard at
`/*`; any other path is a 404, so old routes 404 too. The dashboard comes from
`DashboardFiles`: `fromBundle` in the binary, through the `host/bundled.ts`
macro, and `fromDirectory` in tests, so loading the server doesn't build the
dashboard. S1 adds backup download and pairing over HTTP; everything else is
RPC.
