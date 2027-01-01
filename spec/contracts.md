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
  `"<domain>.<op>"`, and `layerRemote`, built from
  `Rpcs.middleware(Authenticated)` (the group as the server serves it) with
  `call()` and `stream()` from `src/remote.ts`. Over the wire, a transport
  failure and a refused token or scope (`Unauthorized`) are defects, not
  typed errors, so `layerRemote` has the same interface as the server's
  layer; the refusal is the decoded `Unauthorized`, which `unauthorized()`
  finds in the cause. `infra.verify`, whose answer is `Unauthorized`, keeps
  it typed with `callKeepingUnauthorized()`. The CLI, plugin and dashboard
  catch both at their edge.

The server implements each service as `layerSql` in
`server/src/<domain>/`, over its own tables only (one owner per table). The
service's table statements go in `server/src/<domain>/schema.ts`. Tests run
`layerSql` over `:memory:`, never a hand-written fake.

Clock, ids and randomness come from Effect's `Clock` and `Random`, so Tear
can replay a whole system.

One `effect` version, 4.2.2, across the packages, with one exception: the
OpenCode plugin (`packages/opencode`) stays on 4.1.0, the version
`@opencode/plugin` 2.6.4 pins. It moves when the plugin package does.

## Ids

`src/ids.ts` holds the branded ids every service shares: `CoordinatorId`
(a slug; `builtInCoordinators` lists the seven), `RepoSlug`, `Sha`,
`SessionId`, `MachineId`, `ProjectId`, `GoalId`, `WorkId`, `AutomationId`,
`RunId`, `HeldId`, `LogEntryId`, `CheckId`, `MessageId`, `InboxThreadId`,
`InboxMessageId`, `WikiPath` and `DeliveryId`, plus `Instant` (a UTC time as
an ISO string) and `Json`. `MachineId` is a slug, like a coordinator's.

A model profile is the string `<provider>/<id>#<variant>` (`Profile` in
`sessions/Schema.ts`); `spec/models.md` has the six roles and their
profiles, which Infra seeds.

## Services

| Service      | Folder          | Part | Operations                                                                                                                                                                                                          |
| ------------ | --------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Infra        | `infra/`        | S1   | `settings`, `changes`, `setSettings`, `profiles`, `setProfiles`, `tokens`, `issueToken`, `revokeToken`, `verify`, `startPairing`, `completePairing`, `backups`, `backup`, `checkRestore`                            |
| Coordinators | `coordinators/` | S2   | `list`, `get`, `create`, `update`, `route`, `send`, `reply`, `accept`, `decline`, `markRead`, `messages`, `brief`, `attachSession`, `freshSession`, `retire`, `changes` (stream)                                    |
| Work         | `work/`         | S3   | `projects`, `createProject`, `goals`, `createGoal`, `get`, `list`, `create`, `update`, `advance`, `link`, `unlink`, `fanOut`, `workOn`, `release`, `claims`, `ownerOf`, `claimForRun`, `search`, `changes` (stream) |
| Log          | `log/`          | S4   | `append`, `read`, `day`, `rollUp`, `keepRaw`, `raw`, `prune`, `tail` (stream), `search`                                                                                                                             |
| Held         | `held/`         | S5   | `hold`, `get`, `list`, `answer`, `withdraw`, `inboxPayload`, `markSent`, `changes` (stream)                                                                                                                         |
| Automations  | `automations/`  | S6   | `list`, `get`, `reload`, `validate`, `save`, `setEnabled`, `tryIt`, `state`, `states`, `setState`, `clearState`                                                                                                     |
| Runs         | `runs/`         | S7   | `queue`, `get`, `list`, `cancel`, `claim`, `heartbeat`, `progress`, `finish`, `park`, `unpark`, `parks`, `emit`, `workTime`, `changes` (stream)                                                                     |
| Machines     | `machines/`     | S8   | `list`, `get`, `hello`, `setPlacement`, `setName`, `place`, `forget`                                                                                                                                                |
| Sessions     | `sessions/`     | S9   | `start`, `get`, `list`, `ownerOf`, `link`, `wake`, `compact`, `fresh`, `end`, `observe`, `transcript`, `follow` (stream), `say`, `search`, `changes` (stream)                                                       |
| Live         | `live/`         | S9   | `snapshot`, `changes` (stream), `explain`                                                                                                                                                                           |
| Wiki         | `wiki/`         | S10  | `index`, `page`, `search`, `brief`, `propose`, `proposals`, `land`, `reject`, `approve`, `rely`, `notices`, `stamp`, `reindex`                                                                                      |
| Inbox        | `inbox/`        | S11  | `doors`, `setPrimary`, `send`, `sendHeld`, `withdraw`, `ingest`, `threads`                                                                                                                                          |
| GitHub       | `github/`       | S12  | `ingest`, `events`, `token`, `attention`, `refreshAttention`, `attentionChanges` (stream), `shepherdList`, `shepherdAdd`, `shepherdUpdate`, `shepherdStop`, `shepherdRemove`, `shepherdRecord`, `shepherdEvents`    |
| Notifier     | `notifier/`     | S12  | `notify`, `subscribe`, `unsubscribe`, `subscriptions`, `publicKey`                                                                                                                                                  |
| Checks       | `checks/`       | S13  | `start`, `finish`, `fresh`, `list`, `changes` (stream)                                                                                                                                                              |

The shapes that carry his decisions are in the plan (0.3) and in the
schemas: `Work` with only the stages it needs and its flow options;
`sessions.start`, where the owner comes from the parent session, then the
work, then the run's `coordinator`, then General flagged as
unowned, never the newest coordinator, and a failed link is the typed
`LinkFailed`; `work.workOn` with its two hard stops, `BranchClaimed` and
`ShepherdFixRunning`.

### Change streams

`changes` streams are how the dashboard and Live hear about anything: each
service publishes every write to an in-process `PubSub` after its
transaction commits, and `changes` subscribes to it. Nothing polls. Runs,
Checks, Sessions, Work, Coordinators (records and messages), Held and
GitHub's Attention (per coordinator) each have one, and Log has `tail`.
Live builds its view from them. A stream starts at the moment it's
subscribed; a caller loads the current state first, then applies changes.
Where rows can go, the stream says so: Live's `LiveChange` and GitHub's
`AttentionChange` are each `Upsert` or `Remove`.

### Idempotency keys

A call that changes state over a link that can drop carries a `key`, and
repeating a key returns the first result: `runs.progress`, `runs.finish`
(repeating it after the run finished succeeds), `held.hold`, `log.append`,
`wiki.propose`, `checks.start`, `sessions.say`, `github.shepherdRecord`, and
on the channel `worker.startSession`, `worker.message` and
`worker.inboxSend`. Keys are the caller's, such as
`<run>:<step>:<what>`; the server keeps them as long as the row they made.

### Imports keep their times

`NewEntry`, `NewHeld`, `NewWork`, `NewProposal`, coordinators' `Send`,
`AddShepherd`, `NewShepherdEvent` and `SetState` take an optional `at`. Only
the import tool (X1) sets it; every other caller leaves it out and gets now.

### Search

Search isn't a service: Work, Sessions, Log and Wiki each search their own
tables with the shared `SearchQuery` (`src/search.ts`), and the dashboard's
header asks each and lists the hits together.

### State steps keep

- Step cursors, release reviews, source state and repository consumers are
  Automations' `StepState`, by automation and key (`cursor/<step>/<repo>`,
  `release-review/<repo>@<version>`, `source/<repo>`, `consumers/<repo>`).
- Shepherd's pull requests (each with its `ShepherdSetting`, hands-off,
  light, standard or strict, and its `ShepherdHours`), their state and their
  events are GitHub's.
- A running Shepherd fix claims its branch with `work.claimForRun`, so Work
  sees it and `workOn` stops with `ShepherdFixRunning`; `work.release` frees
  it.

## Protocol

`src/protocol.ts` sets `protocol = 15`. A worker says its machine and
protocol in `machines.hello`; the server refuses another protocol with
`ProtocolMismatch`, and a machine other than its token's with
`WrongMachine`. `GET /api/health` answers `{ version, protocol }`.

Raising it means a release in the same rollout, as `AGENTS.md` says.

### Approved pull requests

`held.hold` with `pull` (a `PullAsk`) makes a `review` item whose
`detail.pull` is the `PullCard`. It's approved only from the dashboard, by a
token with `approves`, with `seen` (`seenOf` the card) and `ticked`. The
`review-settle` step on the folder's machine does it and reports with
`held.settlePull`.

A `blanks` entry names a `{{upkeep:name}}` in the text and the pull request
(`repo`, `headRepo`, `branch`) whose number goes there. A number only comes from
one Upkeep opened from an approved card, the last handed in for that branch.
`held.pullFills` (worker) gives a step its card's numbers and the open pull
requests to write.

`infra.revokeToken` and `infra.setTokenScope` refuse to revoke, or make light,
a token that approves unless the caller does. `infra.claimTokens` works once
from an older token, and again from any dashboard token once none approves.

### Routes and the token

`src/protocol.ts` names them:

| Route                              | What                                                                                                 | Token       |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------- |
| `GET /api/health`                  | `{ version, protocol }`                                                                              | none        |
| `POST /api/rpc` (`rpcPath`)        | `ServerRpcs` for the dashboard, CLI and plugin: Effect RPC over HTTP, NDJSON; streams arrive chunked | any scope   |
| `GET /api/channel` (`channelPath`) | The worker channel's WebSocket upgrade                                                               | `worker`    |
| `POST /api/pairing/start`          | `StartPairing` in, `Pairing` out                                                                     | `dashboard` |
| `POST /api/pairing/complete`       | `CompletePairing` in, `IssuedToken` out: a new device has no token yet                               | none        |
| `GET /*`                           | The dashboard's files; any other path is a 404                                                       | none        |

The token goes in `Authorization: Bearer <token>` (`authHeader`, `bearer`).
A worker token names its machine (`NewToken` and `StartPairing` require
`machine` for the `worker` scope), and the worker sends it on the channel's
upgrade, which is where its identity comes from. The worker's
`Runtime.Options` carry `server`, `machine` and `token`.

### One group for every caller

`src/server.ts` merges every service's `Rpcs` into `ServerRpcs`, behind the
`Authenticated` middleware (`src/auth.ts`). The middleware verifies the
caller's token, from the connection's login on the WebSocket upgrade or the
HTTP request, and provides `CurrentCaller`. A handler refuses a scope that
may not call it, and checks a worker's `machine` fields against its login.
A worker token may call everything a `cli` token may (the `upkeep` command on a
paired machine signs in with it); the `plugin` scope, which agent sessions call
as, is a full admin, with its words and answers recorded as that agent's and
never the user's (the GitHub token and `inbox.markHandled` stay closed to it), and
the `dashboard`-only rows (`notifier.subscribe`, `.unsubscribe`,
`.setCategories`) stay the dashboard's. Where a worker is held to its own
machine or run inside a tag it may call, the handler narrows it.
The dashboard, CLI and plugin call `ServerRpcs` over the server's RPC route;
workers call it over their channel. `src/server.test.ts` checks that no two
tags collide.

### The worker channel

Each worker dials one WebSocket to the server and Effect RPC runs both ways
over it. The worker calls `ServerRpcs`; the server calls `WorkerRpcs`
(`src/channel.ts`) on the same socket:

| Tag                        | Does                                                                               |
| -------------------------- | ---------------------------------------------------------------------------------- |
| `worker.describe`          | What the worker runs now: machine, version, protocol, free lanes, runs, sessions   |
| `worker.nudge`             | There may be runs to claim; the worker calls `runs.claim`                          |
| `worker.cancelRun`         | Stops a run here, or `NotRunningHere`                                              |
| `worker.followRun`         | The run's log as it's written, from the start (stream)                             |
| `worker.startSession`      | Starts a session; repeating its `key` returns the one already started              |
| `worker.message`           | Sends a session a message, keyed                                                   |
| `worker.catalog`           | The commands, skills, agents and references a folder's OpenCode lists              |
| `worker.command`           | Runs a slash command in a session, keyed                                           |
| `worker.transcript`        | A session's transcript, recent first, for `sessions.transcript`                    |
| `worker.transcriptMessage` | One message whole, for `sessions.message`                                          |
| `worker.followSession`     | A session's new messages as the runner writes them (stream), for `sessions.follow` |
| `worker.compact`           | Compacts a session                                                                 |
| `worker.stopSession`       | Stops a session                                                                    |
| `worker.notify`            | A desktop notification on this machine, or its take-back                           |
| `worker.inboxSend`         | Sends through this machine's Inbox door, keyed                                     |
| `worker.inboxWithdraw`     | Withdraws a message through this machine's door                                    |
| `worker.selfUpdate`        | Updates the worker to a version                                                    |

Transcripts stay on the session's machine. The dashboard reads and writes
them through Sessions (`transcript`, `follow`, `say`), which reaches the
session's machine over its channel, and the worker answers from its runner
(W2). The worker end of the Inbox door, its watcher and the
`worker.inboxSend` and `worker.inboxWithdraw` handlers, is W2's, beside the
runners; W1 routes the calls to it.

#### What the RPC spike proved

The spike (plan 0.6) ran Effect RPC from `effect` 4.2.1 both ways over the
worker's one WebSocket: typed calls each way, a streamed response each way,
typed errors, and recovery after a dropped link, a `kill -9` of the server,
a half-open link (the server stopped with `SIGSTOP`) and 20 drops in a row
with calls in flight. The fallback, RPC one way plus the old framed channel
back, isn't needed.

Effect RPC has no two-way mode of its own: `RpcClient` ignores a request
that arrives from the server, and both stock socket protocols want a socket
to themselves. So the link is a small multiplexer we own, `src/mux.ts`
(`openLink`, `makeLinkServer`, `Link`, `Side`), lifted from the spike once
and shared by the server's end (S8) and the worker's (W1). It splits the
one real socket into two virtual ones. Each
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
    SM[Mux] -- "W frames" --> SS[RpcServer ServerRpcs, one per connection]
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
  its login on the upgrade, kept in a map from connection to machine, and
  the server builds one `RpcServer` per connection so each handler knows
  its caller.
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

| Step                  | Input (bound fields in bold)                                                   | Part                      | Folder                  |
| --------------------- | ------------------------------------------------------------------------------ | ------------------------- | ----------------------- |
| `noop`                | nothing                                                                        | C4, for `upkeep selftest` | `steps/noop/`           |
| `labels`              | **`repo`**                                                                     | W5a                       | `steps/labels/`         |
| `wiki-filing`         | `batch?`                                                                       | W9                        | `steps/wiki/`           |
| `wiki-check`          | `coordinator?`                                                                 | W9                        | `steps/wiki-check/`     |
| `decision-check`      | `range`: day or week                                                           | W9                        | `steps/decision-check/` |
| `machine-stages`      | `stage`, `machine?`                                                            | W9                        | `steps/machines/`       |
| `hass-scan`           | `repo?`, `sections?`                                                           | W9                        | `steps/hass/`           |
| `releases`            | `repo?`, `mode`: released or unreleased                                        | W6                        | `steps/releases/`       |
| `ci`                  | **`repo`**, **`sha`**, `workflow?`                                             | W6                        | `steps/ci/`             |
| `notifications`       | nothing                                                                        | W6                        | `steps/notifications/`  |
| `activity`            | `coordinator?`                                                                 | W6                        | `steps/activity/`       |
| `daily-summary`       | nothing                                                                        | W6                        | `steps/summary/`        |
| `catch-up`            | `coordinator`, `areas?`                                                        | W6                        | `steps/catch-up/`       |
| `drift`               | `repo?`, `parts`: pins, sources, branches                                      | W7                        | `steps/drift/`          |
| `skills`              | `repo?`, `mode`: changes or consumers                                          | W7                        | `steps/skills/`         |
| `model-check`         | nothing                                                                        | W7                        | `steps/models/`         |
| `commits-since`       | `repo?`, `paths?`, `ignoreActors?`                                             | W6                        | `steps/commits/`        |
| `projects-candidates` | `owner`                                                                        | W6                        | `steps/projects/`       |
| `triage`              | `labels?`                                                                      | W9                        | `steps/triage/`         |
| `kestrel-health`      | nothing                                                                        | W9                        | `steps/kestrel/`        |
| `deps`                | `repo?`                                                                        | W5                        | `steps/deps/`           |
| `bump`                | **`repo`**, **`package`**, **`version`**                                       | W5                        | `steps/bump/`           |
| `sync`                | **`repo`**                                                                     | W5                        | `steps/sync/`           |
| `stalled-updates`     | `repo?`                                                                        | W5                        | `steps/stalled/`        |
| `shepherd`            | `repo?`, `pr?`, `mode`: watch, fix or sweep                                    | W8                        | `steps/shepherd/`       |
| `review`              | **`repo`**, **`target`** (a PR, a branch or a range), `timeBox?`               | W3                        | `steps/review/`         |
| `agent`               | `role`, `prompt`, `prompts?` (per finding kind), `output`, `repo?`, `timeBox?` | W3                        | `steps/agent/`          |

Folders are under `packages/worker/src/`. Where a folder's name differs
from the id, the registry in `steps/registry.ts` maps the id to it.

### Inputs come from the firing

A definition can leave out the fields in bold. When Runs queues a run, it
works out the firing's `Bindings` (`runs/bind.ts`: a GitHub event's
repository, commit, branch, pull request, workflow, package, version and
actor; an Upkeep event's repository, package, version and payload; what he
gave by hand) and `bind` fills each left-out field from them, never one the
definition set (`review.target` takes `{ pr }`). A field still missing
refuses the run as `unbound`, so a step never runs on a half-filled input.
A step whose `repo` is optional and left out reads the firing's repository
from `CurrentRun.fired` when it has one, and otherwise works over every
tracked repository, so `deps` on a push runs on the pushed repository and
on its overnight schedule on them all.
The claimed `Run` carries the `definition` it was queued with and its
`steps` bound, and the worker runs those, not the wiki's latest; `isBound`
checks the promise before a step runs. `UpkeepEvent` carries `package`,
`version` and a `payload`, so `release.found` can say which release.

A run can be placed on one machine: `Definition.machine`, or `Queue.machine`
over it, sets `Run.machine`, and only that machine's claim leases it.

`agent` has no script check of its own (`agentOnlySteps`), so a definition
can't start with it. `review` has one (it resolves the pull request, branch
or range and finds nothing in an empty one), so a by-hand review automation
such as Bugbot starts with it. `agentSteps` names `agent`, `review`,
`shepherd` and `wiki-check`, whose `act` starts an agent for what their
check found; a machine that can't run agents doesn't take them. `timeBox` is
minutes an agent may take before it's stopped and the step fails.

A step is declared with `defineStep({ id, check, act })`: `check` is a
script that returns findings, and `act` runs only when `check` found
something, so a quiet repository costs no agent. A `Finding` can carry a
`kind`, which picks the `agent` step's prompt from `prompts`. `act` returns
a `StepOutcome` (`nothing`, `done`, `held` or `failed`, with its findings
and outputs, and whether a session was started). Every output a step makes
is an `Output`: a push, a pull request, a comment, labels, a report (with a
stable `id` and, once shared, its `link`), a held item (with its `HeldId`)
or work. Try it and the trial set `hold` in the step's context, and the
step holds its outputs instead of making them.

Upkeep's pushes carry the commit trailer `Upkeep-Run: <run id>`
(`madeByTrailer` in `github/Schema.ts`). The events Worker (C5) reads it
from a push's head commit into `Event.madeBy`; the server only reads
`madeBy`, and the gate refuses a push echo of a run that pushed. A commit
pushed without the user's approval also carries `Co-authored-by` with the
GitHub App's bot, which the worker reads from the server (`github.coAuthor`).

A `GitHub` trigger can filter by actor (`actors`, `ignoreActors`), so a
push by GitHub Actions to a followed branch fires nothing, and can say
`onlyIf: open-failure`: it then fires only while the repository has an
open CI failure in GitHub's Attention cache. That keeps green builds out of
the queue except the one that clears a failure (the run-volume cut). It can
also name one `workflow` (for `workflow_run` and `check_suite`), and say
`defaultBranch: true` to take only events on the repository's default
branch, so a failure on a feature branch or a push to one queues nothing.
S12's `match` applies all of these before anything is queued. An `Upkeep`
trigger can name `repos`, so it fires only for events about them, such as
one repository's `release.found`.

An automation's `coordinator` is a coordinator or `by-repo`. A `by-repo`
automation works across repositories, and each of its runs belongs to the
coordinator `coordinators.route` gives for the run's bound repository (and,
for an Upkeep event with none, the `machine` and `topic` of its
`payload.route`), or General when it has none. Runs settles it when it queues the
run, as `Run.coordinator`, which everything after reads. `CoordinatorId`
never matches `by-repo`, so no coordinator can take the name.

An agent step is held to one of the output contracts: `findings`, `change`,
`review`, `report`, `wiki-proposals` or `answer`.

## Pure modules

These decide without I/O, so they are plain functions that take everything
as values, are property-tested, and are shared where both ends need them.
Phase 0 names their signatures; their parts implement them.

| Module                              | Signature            | Part | Rule                                                                                                                                                                                                                                                                        |
| ----------------------------------- | -------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api/src/coordinators/route.ts`     | `Route`              | S2   | First match: open work on the subject, a named coordinator, the exact repository, a repository path entry (ranked above owner globs), the longest owner glob, the machine, the topic, otherwise General                                                                     |
| `api/src/automations/definition.ts` | `ParseDefinition`    | S6   | A wiki file in, a `Definition` or its issues out; the server's index and the dashboard's editor both use it                                                                                                                                                                 |
| `api/src/held/order.ts`             | `HeldOrder`          | S5   | Urgent first, then items that ask him by age, then the rest by age; superseded and withdrawn never show                                                                                                                                                                     |
| `api/src/notifier/decide.ts`        | `Decide`             | S12  | Whether and where a notification goes, from work time, away, targets and recent keys                                                                                                                                                                                        |
| `api/src/outputs.ts`                | `ParseOutput`        | W3   | An agent's final message in, its contract's outcome or what's wrong out; a broken contract is a failed step, never a guess                                                                                                                                                  |
| `api/src/runs/bind.ts`              | `BindingsOf`, `Bind` | S7   | A firing's bindings, and the definition's steps with the left-out `bindable` fields filled from them; a field still unset is `Unbound`                                                                                                                                      |
| `server/src/runs/gate.ts`           | `Gate`               | S7   | Off, parked and an own push are refused; a matching open run merges; a time `when` doesn't allow is deferred; a release burst gathers; backoff defers an automation that keeps failing or firing; anything else is queued. Every way of queueing calls it, by hand included |
| `server/src/runs/schedule.ts`       | `Due`, `WorkTime`    | S7   | Which cron firing is due, with catch-up firing a missed schedule once; the work-time calendar the gate defers by, from `Settings.workTime` and his leave                                                                                                                    |

## Error shapes

Every typed error is a `Schema.TaggedError` in its service's `Schema.ts`, so
it crosses the wire as itself and callers match on `_tag`. Errors name what
went wrong with the thing asked for, not how the server failed:

| Service      | Errors                                                                                                                                                                                                                      |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Infra        | `TokenNotFound`, `Unauthorized`, `PairingExpired`, `BackupNotFound`, `BackupFailed`, `RestoreRefused`                                                                                                                       |
| Coordinators | `CoordinatorNotFound`, `CoordinatorExists`, `CoordinatorRetired`, `MessageNotFound`, `AlreadyDeclined`, `MessageClosed`, `RemitClash`, `CannotRetire`; `freshSession` also fails with Sessions' `NoRunner` and `LinkFailed` |
| Work         | `WorkNotFound`, `GoalNotFound`, `ProjectNotFound`, `StageNotAllowed`, `BranchClaimed`, `ShepherdFixRunning`                                                                                                                 |
| Log          | `RawLogGone`                                                                                                                                                                                                                |
| Held         | `HeldNotFound`, `AlreadyAnswered`, `HeldClosed`, `InvalidAnswer`                                                                                                                                                            |
| Automations  | `AutomationNotFound`, `InvalidDefinition`, `SaveFailed`, `StateNotFound`                                                                                                                                                    |
| Runs         | `RunNotFound`, `LeaseLost`                                                                                                                                                                                                  |
| Machines     | `MachineNotFound`, `ProtocolMismatch`, `WrongMachine`, `NoMachine`                                                                                                                                                          |
| Sessions     | `SessionNotFound`, `LinkFailed`, `NoRunner`, `SessionEnded`                                                                                                                                                                 |
| Live         | `LiveItemGone`                                                                                                                                                                                                              |
| Wiki         | `PageNotFound`, `ProposalNotFound`, `NotApproved`, `LandingFailed`                                                                                                                                                          |
| Inbox        | `InboxUnreachable`, `ThreadNotFound`, `DoorNotFound`                                                                                                                                                                        |
| GitHub       | `NoInstallation`, `GitHubUnavailable`, `NotShepherded`                                                                                                                                                                      |
| Notifier     | `SubscriptionNotFound`                                                                                                                                                                                                      |
| Checks       | `CheckNotFound`                                                                                                                                                                                                             |
| Channel      | `NotRunningHere`, `RunnerFailed`, `UpdateFailed`                                                                                                                                                                            |
| Steps        | `StepFailed`, with `transient` for a failure that will pass, such as a rate limit                                                                                                                                           |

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

`server/src/host/Host.ts` serves the routes above. Phase 0 answers health
and the dashboard, and 503 on `rpcPath`, `channelPath` and the pairing
routes until their services land; the integrator wires each as its part
merges: `rpcPath` (with the `Authenticated` middleware over Infra's
`verify`) and pairing in wave 1, `channelPath` (S8's upgrade handler) in
wave 2. Any other path is a 404, so old routes 404 too. The dashboard comes
from `DashboardFiles`: `fromBundle` in the binary, through the
`host/bundled.ts` macro, and `fromDirectory` in tests, so loading the
server doesn't build the dashboard. Everything but health, pairing, backup
download (S1, added with pairing) and the dashboard is RPC.

## The dashboard shell

`dashboard/src/shell/contexts.ts` holds the page's Lit contexts:
`serverContext`, `openContext` (the open sheet, `?sheet=`),
`selectedContext` (the coordinator whose chat is open, `?coordinator=`) and
`remoteContext`, the one `ManagedRuntime` of every service's `layerRemote`
over `rpcPath` (`shell/remote.ts`), absent until the page has a token.
Areas run their calls and streams on it, never a runtime of their own.
