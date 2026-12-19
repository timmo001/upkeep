# Upkeep rebuild: plan

Upkeep is rebuilt on its own branch as one system: seven coordinators as the way in, one work tree (Project › Goal › Task, Bug, Feature or Research), automations in place of jobs, one log, one Decisions queue and one dashboard page, all on shared Effect services. A Phase 0 writes the contracts and the spec and he signs it off; then six build waves, one per milestone, merge through one integrator with a review on every merge. A 3-work-day trial on the desktop with every output held proves 12 things, then one cut moves every machine at once onto a new store imported from the old one, which stays as the rollback point for 14 days.

```mermaid
flowchart LR
  P0["Phase 0<br/>branch, wipe, contracts,<br/>spec, sign-off"] --> W1
  subgraph Build["Build: one wave per milestone, integrator + review per merge"]
    W1["Wave 1 · Core"] --> W2["Wave 2 · A script runs"] --> W3["Wave 3 · An agent asks and is answered"] --> W4["Wave 4 · Every step"] --> W5["Wave 5 · Home"] --> W6["Wave 6 · Switch-ready"]
  end
  W6 --> T["Trial on the desktop<br/>3 work days, outputs held,<br/>12 proofs"]
  R2["Off-site backup fix<br/>(own task, in parallel)"] -.-> S
  T --> S["Switch<br/>backup, import, cut runbook,<br/>7 fresh coordinators"]
  S --> A["After<br/>14-day rollback window, clean-up,<br/>Herdr spaces, summaries on"]
```

## Goal

One Upkeep where every piece of work belongs to a coordinator and a piece of work, every automation checks before it spends a model, everything waiting on him sits in one Decisions queue (sent to the Inbox when he chooses), and the old code, stores and pages are gone. Done when the trial's 12 proofs pass, every machine runs the new build, the 14-day rollback window closes cleanly and the legacy data is deleted.

## Not doing

- Fixing the off-site backup. It's its own task, running in parallel; the cut waits for its result.
- Agents signing off their own CI checks (timmo001/groundwork#154). It could replace the `ci` automation, and comes after the switch as its own work.
- Patching today's Upkeep. It stays frozen bar emergencies, which are listed and ported by hand.

## Who does what

| Role                 | Who                                                       | Does                                                                                                                                               |
| -------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owner of the rebuild | Coordinator: Upkeep                                       | Runs every phase, writes and keeps the spec, answers builders, routes questions, reports to the task's thread. Only it posts there.                |
| Contracts author     | One session on the investigator role (big thinking model) | Writes Phase 0's contracts, scaffolds, table files and test setup; becomes the integrator.                                                         |
| Researcher           | Researcher role (big thinking model)                      | Models review, wiki decision sort, any question the spec can't answer. Keeps its own context.                                                      |
| Build workers        | Build role (smaller model) with the part's spec           | One per part, in a worktree, touching only its paths. "Here's the spec, do the spec."                                                              |
| Integrator           | The contracts author's session                            | Merges parts in order, swaps fakes for real layers, runs checks in the background, owns contract changes.                                          |
| Reviewer             | Reviewer role, a separate session per merge               | Reads each merge against its spec, light regression check, findings back to the builder. No loops.                                                 |
| Investigator         | Investigator role                                         | Any failing check or bug a builder hits.                                                                                                           |
| Him                  |                                                           | Signs off the spec; approves the model table and the skill wording; answers the wiki sort; uses the trial; picks the cut window; OKs the clean-up. |

All of these run as top-level sessions under Coordinator: Upkeep on the server machine, in worktrees, never in the live plugin checkout (that checkout is the live plugin on every machine). Every session is started with its work and coordinator linked by `ref`, and every link call's result is checked, because today's Upkeep still sends an unlinked worker's wake to the newest coordinator.

---

## Phase 0: contracts, spec and sign-off

Nothing in the build starts until he presses Start on the Phase 0 plan card.

### 0.1 Freeze, branch and tag

- Today's Upkeep is frozen bar emergencies. Each emergency fix on `main` gets a row in `spec/ported-fixes.md` and is ported to the branch by hand.
- Tag today's `main` as `pre-rebuild`, the read-only reference builders may read. Branch `rebuild` from it and open a draft PR to `main`, so CI (`.github/workflows/ci.yml`, which already runs on `pull_request`) checks every push. The merge is the switch.
- Automated bump and deps pushes keep landing on `main`; the branch owns its own `package.json` files.

### 0.2 Wipe on the branch

Delete everything that isn't carried, in one commit, so nothing old sits beside the new code:

- every `packages/*/src` file, the 98 migrations, `Catalogue.ts`, `EventJobs.ts`, the `Command` union, `Reporter`, `Store.ts`, `Server.ts`, `Api.ts`, `Domain.ts`;
- `packages/extension/` (Assist is removed);
- `home-assistant/app/` and its release steps (its only job is server mode, which is dropped);
- the dashboard's page routes and their suites (`Reports`, `Issues`, `LinksUnpaired`, `NewSession` and the rest).

The pure engines kept by his decision (deps engine, release policy and evidence, restack and PR rules, the release and hass scanner) are not copied now. Their builders lift them from `pre-rebuild` into their step folders, reshaped to the new services and reviewed like new code.

### 0.3 Contracts in `@upkeep/api`

One folder per service, `packages/api/src/<domain>/{Schema,Service,Rpc}.ts`: the schemas, ids and typed errors, the `Context.Service` tag and interface, the RPC group, and `layerRemote` built from it. Pure: no runtime code. `src/protocol.ts` sets `protocol = 15`; `src/steps.ts` holds the step registry ids and each step's input schema.

| Service        | Owns                                                                                                                      | Replaces                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Coordinators   | The seven records, descriptions, remits, routing, handover, FYI, ask and reply, fresh-session handovers                   | `findCoordinator`, the coordinator env var, newest-link ownership |
| Work           | Projects, goals, work (Task, Bug, Feature, Research) with stages, states, flow options (skip boxes), links, branch claims | `tasks`, `takeTask`, the collision check                          |
| Sessions       | Every agent session: role, owner chain, why, profile; wakes, compaction and fresh sessions                                | About 12 session stores, the watcher's guessing                   |
| Machines       | Connected workers, capabilities, placement                                                                                | `worker_agents`, `Settings.takes`                                 |
| Automations    | Definitions from the wiki files, validation, Try it                                                                       | `Catalogue.ts`, `report_definitions`, `paused`                    |
| Runs           | The queue, the one gate, the one scheduler, leases, Upkeep events                                                         | Three schedulers, four queue paths, `parked`                      |
| Held           | Everything waiting on him, shown as Decisions; first answer stands; Send to Inbox                                         | Seven approval stores, `entries`                                  |
| Log            | The one log: notable rows, roll-ups, coordinator talk, wiki notices, check results                                        | `activity`, `log.md`, run history, task history                   |
| Live           | Who is running, on what, why, and why still there                                                                         | The rail's counts, `watcher-state.json`                           |
| Checks         | Test, lint and suite runs reported by whoever ran them; freshness                                                         | Nothing today                                                     |
| Wiki           | Index, briefs by remit, proposals, landing, change notices, verify stamps                                                 | `wiki_pages`, `wiki_entries`, `notes`                             |
| Inbox          | The one Plannotator client: doors, reply routing, questions from Held                                                     | `InboxTell`, `InboxReplies` and the other wrappers                |
| GitHub         | Webhook ingress and de-duplication, App tokens, the Attention cache per remit, Core included                              | `github_events` bodies, Attention's own path                      |
| Notifier       | Phone and desktop pushes from one decider                                                                                 | `PushNotifier` plus worker `Notify`                               |
| Infra          | SQL, baseline migration, settings, the model profiles map, tokens, pairing, backups                                       | Nine single-row tables                                            |
| Steps (worker) | `defineStep` and each script step's typed input                                                                           | `handlers.ts`, `jobsFor`                                          |

Rules every contract follows (from `effect-service-design`):

- Remit matching, cron and catch-up, definition parsing, the gate's decision, output parsing and held ordering are pure modules, not services. Services own I/O, tables or lifecycle.
- The server provides each service's `layerSql` (its own tables only); clients use `layerRemote`; tests use `layerSql` over `:memory:`, not hand-written fakes.
- Clock, ids and randomness come from Effect's `Clock` and `Random`, so Tear can replay a whole system.
- One `effect` version across every package but the OpenCode plugin: `@opencode/plugin` pins 4.1.0, so the plugin stays on 4.1.0 with `@effect/tsgo` 0.78.0 and calls the `upkeep` binary for typed work instead of importing `@upkeep/api`.

The shapes that carry his decisions:

```ts
// packages/api/src/work/Schema.ts
Kind  = "task" | "bug" | "feature" | "research"
Stage = "research" | "spec" | "build" | "review"
State = "backlog" | "todo" | "in-progress" | "review" | "done"

Project { id, title }
Goal    { id, project, title }
Work    { id, goal?, kind, stages: Stage[]   // only the stages this work needs
          stage?: Stage, state: State, stale: boolean
          coordinator: CoordinatorId, thread?: InboxThread
          flow: { research: "full" | "light" | "none", agents: "separate" | "one",
                  review: boolean, push: "push" | "commit-only" }
          links: Link[] }
```

```ts
// packages/api/src/sessions/Service.ts, implemented in server/src/sessions/Sql.ts
start(spec) = owner = spec.parent
  ? sessions.ownerOf(spec.parent) // a worker's worker inherits work and coordinator
  : spec.work
    ? work.ownerOf(spec.work)
    : { coordinator: "general", flagged: "unowned" }; // shown in Decisions, never guessed
// there is no "newest coordinator" path; a failed link is a typed LinkFailed error
```

```ts
// packages/api/src/coordinators/route.ts (pure)
route(subject) = first match of
  openWorkOn(subject) | namedCoordinator | exactRepo
  | repoPath            // System Bridge's Core integration, ranked above owner patterns
  | longestOwnerGlob | machine | topic | "general"
```

```ts
// server/src/runs/gate.ts (pure), called by every way of queueing, by hand included
gate(def, state, trigger, now, workTime) =
  !def.enabled                     -> Refused("off")
  parked(state, trigger.repo)      -> Refused("parked")
  trigger.isOwnEcho(def)           -> Refused("own push")      // pushes carry the run that made them
  !workTime.allows(def.when, now)  -> Deferred(workTime.next)  // fixes may run overnight, reads wait
  coalesce(trigger)                -> Merged(intoRun)          // per head SHA, per release burst
  else                             -> Queued
// the run's first step is a script check; an agent step starts only for what it found
```

### 0.4 Scaffolds and table files

- Every package with its `package.json` (all known dependencies added now, so builders never edit them), `tsconfig.json` and `oxlint.config.ts`: `api`, the new `opencode-client`, `server`, `worker`, `dashboard`, `cli`, `opencode`, `events`, `report-page`, `android`, and the new `migrate` (deleted after the switch).
- `server/src/host/` (HTTP for the dashboard, health, backup download and pairing; RPC for everything else), `worker/src/runtime/` entry, and `dashboard/src/shell/` with a panel and sheet registry that imports one placeholder per area.
- One empty `server/src/<domain>/schema.ts` per service, and `server/src/store/baseline.ts`, which imports them in a fixed order and writes a schema generation marker. The restore check refuses any store without it, so a legacy store can never be restored into the new build by mistake.

### 0.5 Test setup

- `test/system/harness.ts`: Tear process hosts for the built server and two workers, with stand-ins speaking the real protocols for OpenCode, GitHub (API and events), the Inbox door and `gh`.
- `packages/dashboard/src/system-harness.ts`: the browser harness runs against the real built server over a seeded store, not today's fixture API, keeping today's `checkEverywhere` rules.
- mise tasks: `test` (unit and property, in CI), `test:tear` (models, background), `test:tear:system <area>` (new), `test:tear:dashboard <Area>`; each suite runs alone.
- `upkeep selftest` is specified here and built in wave 3: boots a server on a temporary folder, connects an in-process worker over the real socket, runs a built-in no-op automation and exits. CI runs it beside `--help` and `--version`.

### 0.6 The RPC spike (one day)

Prove Effect RPC both ways over the one WebSocket a worker dials out (worker to server calls, and server to worker calls on the same socket). Success: a typed call each way and a streamed log, surviving a reconnect. Failure: fall back to RPC worker to server and today's framed channel for server to worker; nothing else in the contracts changes. The result is written into `spec/contracts.md` and the spike code is deleted.

### 0.7 The spec

- `spec/contracts.md`: the services above, the protocol, the step registry, the pure modules, the error shapes.
- `spec/<part>.md` for each of the 31 parts: what it owns (a `paths` block, checked disjoint by `scripts/check-spec-paths.ts`), the operations it implements, the tests it must add (named, sized to the part), and what it must not touch.
- `spec/run-volume.md`: the cuts below, each with the part that builds it and its check.
- `spec/coordinators.md`: the seven descriptions, the remits, the brief, the fresh-session handover rule.
- `spec/ported-fixes.md`: empty, filled as emergencies land on `main`.

### 0.8 The rebuild's AGENTS.md

Rewritten on the branch, keeping what holds and replacing what changes:

- Kept: public repo rules, mise and Bun, exact pins, file headers, "Replace, don't add beside" including "Upkeep changes; it doesn't add", Rollout, Notifications.
- New: the service map and "one owner per table"; the words (Project › Goal › Task, Bug, Feature or Research, stages; automation and run); builders touch only their paths and flag deviations; tests by layer (property, one Tear model per stateful service, system suites over the real binary, browser suites by area against the real server); the dashboard suites become `Chat`, `Sessions`, `Now`, `Work`, `Decisions`, `Automations`, `Log`, `GitHub`, `Settings` and `Header`.

### 0.9 Coordinator descriptions and brief

Drafts as sent to him, editable; the spec carries the final text.

| Coordinator    | Description                                                                                                                                                                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| General        | The general manager. Takes anything, owns what no remit claims, can reach every coordinator, suggests a new one when a topic keeps coming.                                                                                                             |
| Upkeep         | Upkeep itself and the tooling that keeps repositories current: skills, workflows, renovate-config, oxlint-rules, agent-checks; automations, models and the agent workflow.                                                                             |
| Home Assistant | Everything in the Home Assistant workspace (core, frontend, docs, my links, contributors site, installer, apps, bots, webawesome, his cards, dashboards and integrations, ha-bridge, app-opencode) plus the house: automations, ESPHome, the HA Green. |
| Groundwork     | The Groundwork library only; apps on it stay with their own coordinator and hand library fixes here.                                                                                                                                                   |
| Kestrel        | Kestrel: cameras, recordings, its server, Android app and popup.                                                                                                                                                                                       |
| Machines       | The machines and dotfiles: setup, services, disks, OpenCode, Herdr and Plannotator setup, packages. Hands app causes to their owner.                                                                                                                   |
| System Bridge  | System Bridge in full, including its Home Assistant Core integration and its own dashboards.                                                                                                                                                           |

The brief is built by the server at start and after every compaction or fresh session: who it is, its description and remit, every coordinator's description, its open work, others' work on its repositories, unread handovers, and its remit's wiki pages (decisions and fresh facts only). The log is never in it. The stable prompt is the coordinator prompt wording drafted in research, with the model line removed (Sessions sets it from the profiles map) and "Upkeep changes; it doesn't add" added for Coordinator: Upkeep.

### 0.10 Models review

A researcher fills one role table (coordinator, researcher, investigator, builder, reviewer, quick) from real-world use, not benchmarks, and proposes it as a change to the wiki's model choices. It changes his 14 Dec decision, so it waits for him. Builders don't start until it's approved, so wave 1 runs on the right tiers.

### 0.11 Wording owed outside this repository

| Change                                                                                                                                                                                                              | Where                                  | When                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------- |
| `testing`: throwaway checks ask first; size to the change; real over mocked; split suites; big suites by automation; post-push light regression                                                                     | timmo001/skills `testing`              | Phase 0 (true today)                                            |
| Rollout becomes push-first, with a post-push review                                                                                                                                                                 | dotfiles `AGENTS.md` Rollout           | Phase 0 (he named dotfiles push-first; today it's review-first) |
| `coordinator-agent`: the team and roles, take work, research then spec, build on the spec, review after, skip boxes, who answers, when he steps in, live view, handovers; notes move to the coordinator's wiki page | timmo001/skills `coordinator-agent`    | Drafted in Phase 0, lands in the switch rollout                 |
| `session-coordination`: roles from the table under Upkeep; one review after every change under a coordinator; workers report to the coordinator                                                                     | timmo001/skills `session-coordination` | With the switch                                                 |
| `inbox-reporting`, `change-review-handoff`, `groundwork-presenting` questions: workers under a coordinator don't post; "Don't review" beside "Commit only"                                                          | timmo001/skills                        | With the switch                                                 |
| Global AGENTS.md: coordinated work follows `coordinator-agent`'s review and Inbox rules                                                                                                                             | The private dotfiles overlay           | With the switch                                                 |
| Coordinator prompt                                                                                                                                                                                                  | The private dotfiles overlay           | With the switch                                                 |

The wording is drafted from research. Anything that names the new tools lands with the switch, so today's coordinators never read instructions for a system that isn't there yet.

### 0.12 Review and sign-off

A separate reviewer reads the contracts and spec against `spec/decisions.md`. Then Coordinator: Upkeep sends the Phase 0 plan card with `spec/` attached.

**Needs you:** Start on the Phase 0 plan card; approve the model role table; approve the `testing` and dotfiles Rollout changes (both repositories are review-first today).

**Checked by:** `mise run check` and `test` green on the branch with the scaffolds; the spike's result; the reviewer's read against `spec/decisions.md`; every part's paths disjoint (a script over `spec/*.md` that fails on any overlap).

Size: about 6-8k lines including the harness.

---

## Build: six waves, one per milestone

### How every wave runs

- A wave's builders start together, from the branch after the previous milestone merged and passed its checks. Nobody starts a later wave's part early, so no work is done twice when a contract moves.
- Each builder owns only the paths in its spec, tests its service with `layerSql` over `:memory:` and small local fakes for neighbours, and reports test runs to Checks once it exists. A deviation is flagged to Coordinator: Upkeep and the builder carries on with what doesn't depend on it; the integrator alone changes contracts.
- The integrator merges finished parts in the order listed, swaps neighbours' fakes for the real layers, runs `mise run check`, `test` and the touched Tear models in the background, and starts a reviewer on each merge. Fixes go back to the part's builder; a second review only if the fix was large.
- Each part's exact paths are the `paths` block in its `spec/<part>.md`; the tables below summarise them. `mise run check:spec-paths` proves no two parts own one path.
- The system harness and the wave 2 to 4 system suites (`runs`, `agents`, `steps`) are the integrator's, written at each wave's merge; X2 owns only its named suites in wave 6.
- A contract gap found in wave N is fixed by the integrator before wave N+1 starts, and the specs for N+1 are updated to match. That's the cost of waves: one wave, not a rework.
- Failures go to an investigator, never back to the builder to guess.

### Wave 1 · Core

| Part                                                                                                         | Owns                                                  | Size |
| ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- | ---- |
| S1 Infra: SQL layer, baseline, settings, profiles map, tokens, pairing, backups                              | `server/src/{store,settings,tokens,pairing,backups}/` | M    |
| S4 Log: append, read, roll-ups, retention, wording rules, day feed, search                                   | `server/src/log/`                                     | S    |
| S2 Coordinators: records, remits, routing, messages, one bounce then General, retire, fresh-session handover | `server/src/coordinators/`                            | M    |
| S3 Work: tree, stages, states, flow options, links, `workOn` with the two hard stops, fan-out, search        | `server/src/work/`                                    | M    |
| S5 Held: kinds, lifecycle, supersede, first answer stands, Send to Inbox payload                             | `server/src/held/`, `api/src/held/order.ts`           | M    |
| S13 Checks: report, freshness (24 h full suite, session for fast, CI pass on the commit counts)              | `server/src/checks/`                                  | S    |

Proves: the server boots, routes work to the right coordinator (System Bridge's Core integration included), holds and logs. Checks: property tests for route ranks, held ordering and check freshness; Tear models `Coordinators.tear.ts` (deterministic routing, one bounce then General), `Work.tear.ts` (hard stops: same branch claimed, Shepherd fix running), `Held.tear.ts` (first answer stands).

### Wave 2 · A script runs

| Part                                                                                                                                         | Owns                                                           | Size |
| -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ---- |
| S6 Automations: definition parser and validator, index from the wiki, Try it, step state                                                     | `server/src/automations/`, `api/src/automations/definition.ts` | M    |
| S7 Runs: queue, the gate, one scheduler with catch-up, work-time calendar, triggers, Upkeep events, coalescing, leases, parks per repository | `server/src/runs/`, `api/src/runs/bind.ts`                     | L    |
| S8 Machines and the server side of the channel                                                                                               | `server/src/machines/`                                         | M    |
| S12 GitHub ingress, Attention cache per remit, Shepherd's records, and Notifier                                                              | `server/src/{github,notifier}/`, `api/src/notifier/decide.ts`  | M    |
| W4 Checkouts: worktrees, one bare-clone cache, leased push, push tagging with the run                                                        | `worker/src/checkouts/`                                        | M    |
| W1 Runtime: connection, hello, assignments, lanes, retry, log streaming                                                                      | `worker/src/runtime/`                                          | L    |
| W5a Labels step (the first real step)                                                                                                        | `worker/src/steps/labels/`                                     | S    |

Proves: a scheduled script automation runs end to end on a worker through the gate; a disabled one is refused on every path, by hand included. Checks: `Runs.tear.ts` (no double queue across restart, lease and requeue once, the gate refuses every path, own pushes don't queue); property tests for cron catch-up, the gate and coalescing; the first system suite over the built binary (`test:tear:system runs`): server plus two workers, concurrent claims, a worker killed mid-run, a protocol mismatch refused.

### Wave 3 · An agent asks and is answered

| Part                                                                                                                             | Owns                                                                          | Size |
| -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ---- |
| S9 Sessions and Live: registry, owner chain, wakes, compaction and fresh sessions, transcripts, the live view with why and until | `server/src/{sessions,live}/`                                                 | L    |
| S10 Wiki: index, briefs by remit, proposals, landing, notices, verify stamps, the brief rebuilt after compaction                 | `server/src/wiki/`                                                            | L    |
| S11 Inbox: one client, doors, reply routing both ways, questions from Held, withdraw                                             | `server/src/inbox/`                                                           | L    |
| W2 `@upkeep/opencode-client` and Runner adapters (headless, Herdr), relay, the worker end of the Inbox door                      | `packages/opencode-client/`, `worker/src/agents/runners/`, `worker/src/door/` | L    |
| W3 AgentRun: workspaces, prompt composer, output contracts, time-box, outage wait, throwaway asks, check reporting               | `worker/src/agents/run/`, `worker/src/steps/{agent,review}/`                  | L    |
| C4 CLI, ops layer, agent tools, plugin, `upkeep selftest`, the `noop` step                                                       | `packages/cli/`, `packages/opencode/`, `worker/src/steps/noop/`               | M    |

S9 merges first: W2 and W3's models run on its real layer, and S10 and S11 register with the hooks it fills.

Proves: a session under its coordinator asks, is answered once in the session and once in the Inbox, carries on both times, and the Inbox question is withdrawn; a worker started by a worker inherits its owner; compaction rebuilds the brief. Checks: `Sessions.tear.ts` (a reply of his is never archived away; no unowned session goes anywhere but General, flagged), `Inbox.tear.ts` (no reply lost or delivered twice), `Wiki.tear.ts` (rewrite in place, landing guard); system suite `agents` with the OpenCode and Inbox stand-ins; `upkeep selftest` in CI.

### Wave 4 · Every step

| Part                                                                                                 | Owns                                                                      | Size |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---- |
| W9 Steps: wiki filing (with backoff), Wiki check, Decision check, machine stages, hass scan (lifted) | `worker/src/steps/{wiki,wiki-check,decision-check,machines,hass}/`        | M    |
| W6 Steps: releases (lifted policy), ci, notifications, activity, Daily summary, catch-up             | `worker/src/steps/{releases,ci,notifications,activity,summary,catch-up}/` | L    |
| W7 Steps: drift (pins, sources, branches), skills, model check                                       | `worker/src/steps/{drift,skills,models}/`                                 | L    |
| W5 Steps: deps (lifted engine), bump, sync, stalled updates                                          | `worker/src/steps/{deps,bump,sync,stalled}/`                              | L    |
| W8 Steps: Shepherd (watch, fix, restack and PR rules lifted, push policy), and its fixing skill      | `worker/src/steps/shepherd/`, `skills/upkeep-shepherd-fixing/`            | L    |
| C5 One report renderer; `events` and `android` re-pointed                                            | `packages/{report-page,events,android}/`                                  | S    |

Proves: every automation definition validates and runs dry in Try it, with each gate check deciding without a model. Checks: the lifted engines' own tests, reshaped; property tests for each gate check (Drift's sources, CI red-only, catch-up's change rules); Tear model for Shepherd's restack; system suite `steps` with the GitHub stand-in replaying a recorded burst (a release storm becomes one bump per consumer).

### Wave 5 · Home

| Part                                                                                                                                                      | Owns                                                | Size |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ---- |
| C1 Chat, composer, the left column (coordinators, their work, workers under them)                                                                         | `dashboard/src/{chat,sessions}/`                    | L    |
| C2 Right column: Now (live view, summary and detail), coordinator panel, Automations sheet, Log, GitHub panel                                             | `dashboard/src/{rail,live,automations,log,github}/` | L    |
| C3 Work panel, Decisions (with Send to Inbox, permissions' three allow choices plus Deny, the personal/work filter), Settings, Search, the `Header` suite | `dashboard/src/{work,decisions,settings,search}/`   | L    |

The shell (`dashboard/src/shell/`), its contexts and the browser harness are the integrator's. Each part owns its areas' browser suites: C1 `Chat` and `Sessions`; C2 `Now`, `Automations`, `Log` and `GitHub` (the coordinator panel's checks sit in `Now`); C3 `Work`, `Decisions`, `Settings` and `Header`.

Proves: the dashboard is the one page; nothing unmounts the chat; old routes 404. Checks: browser suites by area against the real server (`mise run test:tear:dashboard <Area>`), each with `checkEverywhere`; first paint measured against today's 6.6 MB.

**Needs you:** a look at pictures of the page at the end of the wave. Notes go to C1-C3's builders before the trial; wave 6 doesn't wait for them.

### Wave 6 · Switch-ready

| Part                                                                                                                                                                                      | Owns                                                                                          | Size |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ---- |
| X2 System suites and the trial kit (separate port and state, no event queue or keys, outputs held, event replay from the backup copy)                                                     | `test/system/<suite>.system.ts` (its named suites), `test/system/fixtures/`, `scripts/trial/` | M    |
| X1 Import tool and the cut runbook: manifest, ledger, export of dropped data, log and Decisions prefill, definitions and wiki changes as one landing, coordinator seeding, rollback steps | `packages/migrate/`, `scripts/switch/`                                                        | L    |
| X3 Docs site and the skills Upkeep ships (`upkeep`, `upkeep-shepherd`, and the repo's `.agents/skills/upkeep-*`); it checks W8's `upkeep-shepherd-fixing`                                 | `docs/`, `skills/{upkeep,upkeep-shepherd}/`, `.agents/skills/`                                | M    |

Proves: system suites green; the import rehearsed on a fresh copy of the live store with the ledger balancing per table; docs current. Checks: `Import.tear.ts` (ledger sums equal the manifest; a rerun changes nothing), `test:tear:system` for every area, `mise run docs:check`.

Meanwhile (from wave 4): a researcher prepares the wiki decision sort (three bulk ticks plus about 45 unclear rows, after searching the Inbox for each) as a page. **Needs you:** answer it; the answers go into `spec/wiki-sort.md` and land with the switch.

### Run-volume cuts, built in

Today is about 2,200 runs a day (30-day mean), 65% finding nothing. The target is under 600.

| Cut                                                                                                                   | Built in                                                | Check                                                   |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------- |
| `ci` only on a red workflow (plus green on a repo with an open failure), debounced per head SHA                       | S7, W6                                                  | Replayed burst queues one run per red head SHA          |
| Upkeep's own pushes don't queue `watch`, `sync` or branch drift                                                       | W4 (push tagging), S7 (own-echo refusal)                | Gate property test; replay of a bot push queues nothing |
| Deps daily overnight; one bump per consumer per release burst                                                         | Deps definition, S7 coalescing                          | Replayed release storm                                  |
| Shepherd on events plus an hourly sweep in work time; no schedule while it's off                                      | Shepherd definition, S7                                 | `Runs.tear.ts`: an off automation never queues          |
| Polling reads in work time only; `unreleased` on push; `notifications` hourly; no `releases` schedule                 | Definitions, S7 work-time calendar from `dot work-time` | Scheduler property test across a weekend                |
| Wiki filing backs off after a failure and caps requeues per hour                                                      | W9, S7                                                  | Model test: a failing filing can't loop                 |
| Machine stages less often; `first-party` on publish events, coalesced, any time, daily safety net                     | W9, machine definitions                                 | Replay of a day's publish events                        |
| skill-consumers on events only                                                                                        | Definition                                              | Validation                                              |
| Every run first runs its script check; an agent starts only for what it found; the run records whether it started one | W3, every definition                                    | Try it shows "no agent" on a quiet repo                 |
| Overnight only fixes (deps, bump, heals); reads and Shepherd wait for work time                                       | Work-time calendar on every definition                  | Scheduler property test                                 |

---

## Trial on the desktop

**What:** the branch build on the desktop, on its own port, state folder and machine name, fed the import of a fresh backup copy, for 3 work days (from `dot work-time`). It has no event queue settings, GitHub App or bot keys, Triage tokens or push keys, so it can't take live webhooks, push, comment or notify. Every automation's outputs are forced to held. GitHub events are replayed from the backup copy's raw events, not pulled from the live queue. Its seven coordinators are trial sessions on the desktop's OpenCode, titled `Trial: <name>`, answering in one "Upkeep trial" Inbox thread.

**Who:** Coordinator: Upkeep sets it up with the X2 kit and collects the evidence; an investigator takes each failed proof; fixes go through the integrator and a reviewer, and the proof is rerun.

**Passes when all 12 hold, each with evidence in the trial's log:**

1. The import: verified backup, manifest counts as expected, log and Decisions prefilled, the ledger balances, a restore into the old build works.
2. Every definition validates; the gate refuses a disabled automation on every path, by hand included; Try it holds every output.
3. Each built-in automation runs once to its outcome; a restart doesn't queue a scheduled run twice.
4. Sample work routes as the remits say (System Bridge's Core integration included); a worker started by a worker inherits its owner; a handover bounces once, then goes to General; an FYI wakes nobody.
5. A session keeps its title, asks, is answered once in the session and once in the Inbox, carries on both times, and the Inbox question is withdrawn.
6. Only decisions, permissions, reviews, failures its coordinator couldn't fix, landing reports and the Daily summary reach the Inbox; other decisions wait in Decisions until sent; an empty day sends no summary.
7. Now shows every running session, run and check with why it's running and why it's still there.
8. A coordinator compacts when its work ends, and gets a fresh session from a handover, and either way its rebuilt brief has its remit's wiki pages.
9. A wiki decision change lands only with his approval; a fix lands with a notice; coordinators relying on the entry are told.
10. A worker killed mid-run: the run is requeued once; a worker on the old protocol is refused.
11. A suite that just passed at that commit isn't run again.
12. Budgets: first paint well under 6.6 MB; the store near 25-40 MB; a replayed day of live events and schedules queues under 600 runs.

The rollback runbook is also rehearsed on the desktop at the end of the trial.

**Needs you:** use the trial dashboard during those 3 work days and answer what it holds for you; then say go for the cut.

**Checked by:** the 12 proofs; the live server's event count unchanged through the trial (it can't have taken any).

---

## Switch

### Before the window

- The off-site backup task reports R2 healthy (journal shows a created snapshot, not the status file). The cut waits for this.
- `git log pre-rebuild..main` on Upkeep is empty or every entry is in `spec/ported-fixes.md`.
- The Cloudflare events queue's retention is read, so the window stays inside it.
- The four live coordinators each write a handover per open piece of work: workers, open questions, his recent direction with message ids. General and Upkeep also hand over the Kestrel, machine and System Bridge work they hold, for the three new coordinators.

**Needs you:** pick the window, with the desktop, laptop and server machine on (the NAS is woken by its Home Assistant script).

### The cut runbook

Runs as an idempotent, step-checked script (`scripts/switch/`) in a plain terminal pane on the desktop, visible to him. It isn't an OpenCode session, so the OpenCode restarts during the cut can't end it, and Coordinator: Upkeep, which restarts with the server machine, isn't running it.

1. Confirm idle: Herdr and agent lists idle, no running runs.
2. Pause Shepherd (every watched PR) and every automation; list the OpenCode automations on each machine whose code calls `tools.upkeep.*` and pause them; stop the worker service on every machine. In-flight runs drain; queued runs are logged by the import, not replayed.
3. Back up and verify: wake the NAS; Upkeep backup with workers stopped, its hash and `PRAGMA integrity_check`; the manifest; the export of what the import drops (secrets left out); a pinned `pre-switch` Kopia snapshot; the off-site run; tag `pre-switch` on Upkeep's `main` and on the wiki; restore from the NAS and match the hash and manifest; boot the current binary on the restored copy with no event or GitHub keys.
4. Merge `rebuild` into `main` (publishes the package, docs, events Worker and Android build); cut a release with `protocol = 15` for the NAS.
5. Import on the server machine: stop the server, rename `server.db*` to `server.db.legacy*`, let the new server build its store from the legacy file read-only; check the ledger against the manifest.
6. Land the wiki changes as one commit after the tag: automation definitions (Grok imports off), the decision sort he answered, the trims (`log.md`, restating source pages, broad pages, duplicates), his interests page, each coordinator's page. Coordinators' old notes arrive as held proposals for him, in batches.
7. Every machine: `first-party` (or `upkeep self-update` on the NAS), `git pull` and the plugin build in the live plugin checkout, a delayed OpenCode service restart (the desktop's last), start the worker. Verify: all four machines listed, and a new session on each lists the new `upkeep` tools.
8. Seven fresh coordinator sessions start from their descriptions, briefs and handovers; the old sessions are retired with a successor and stay readable. The skill and prompt wording from 0.11 lands in this same rollout.
9. Bring things back: resume Shepherd per PR and check one PR's next CI event is picked up; turn the built-in automations on (imports stay off); resume or recreate the paused OpenCode automations with the new tool names; one Inbox report.

The window is about 1-2 hours if the NAS answers.

### Rollback (open for 14 days)

Revert the merge on `main` and push (a downgrade alone would be reinstalled by `first-party`); redeploy events and docs at the reverted commit; pin the NAS to the previous release; swap `server.db.legacy*` back; check out `main` in the live plugin checkout and restart OpenCode; reset the wiki to `pre-switch`. Cost: whatever the new system recorded after the cut. Pushes and comments it made on GitHub stay.

**Needs you:** the call to roll back, if it comes to that.

---

## After the switch

- **Days 0-14:** fix forward; the old store, backups and caches stay as the rollback point. Daily summary and Decision check run from the first evening.
- **Day 14:** delete `server.db.legacy*`, the three old backups, old worker caches and `packages/migrate/`. The pinned NAS snapshot and the export stay until he unpins them. **Needs you:** OK the deletion, since it can't be undone.
- **Herdr spaces:** `upkeep spaces open|close|restore|ls`, one space per coordinator on the server machine, following the coordinators table; a closed one stays closed until restore. Machines fixes the dotfiles daemon to look for the Dotfiles space by name, or it stops coming back once coordinator spaces exist.
- **Catch-up:** Coordinator: Home Assistant's catch-up, grouped by area across codebases, frontend first, with time away from `dot work-time` (Machines adds the range version if needed). **Needs you:** add `read:project` to the gh token (one step), then switch it on.
- **Grok Build imports:** already there, switched off; he turns each on when he wants. A reminder a week before the subscription ends on 23 Mar 2027.
- **Next:** agents signing off their own CI checks, timmo001/groundwork#154, as its own work.

---

## Risks and their checks

| Risk                                                                | Check                                                                                                                    |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| The RPC spike fails                                                 | Fallback set in 0.6; contracts change in one place before wave 1                                                         |
| A contract gap mid-wave                                             | Builders flag and carry on; the integrator fixes before the next wave; costs one wave                                    |
| Two builders touch one file                                         | Disjoint paths checked by script in Phase 0; the integrator refuses a merge outside its paths                            |
| Builders' wakes misrouted by today's Upkeep                         | Every session started linked by `ref`; each link call's result checked; strays reported to Coordinator: Upkeep           |
| A build runs in the live plugin checkout and breaks the live plugin | Worktrees only, said in every builder's brief                                                                            |
| Old context or skills bring old behaviour back                      | Fresh coordinator sessions; new wording lands with the switch; notes only through his review                             |
| Stale wiki text treated as fact                                     | Briefs carry only his decisions and fresh verified facts; the Wiki check automation; the decision sort before the switch |
| The trial takes live webhooks, pushes or notifies                   | No event, App, bot, Triage or push keys in its environment; outputs held; live event count unchanged                     |
| Emergency fix on `main` lost at the merge                           | `spec/ported-fixes.md`; `git log pre-rebuild..main` before the merge                                                     |
| No good off-site copy at the cut                                    | The cut waits for the backup task; journal, not status files                                                             |
| The NAS doesn't answer when awake                                   | `kopia repository status` checked before the window                                                                      |
| Import loses rows                                                   | Ledger per table equals the manifest; rehearsed in wave 6 and the trial                                                  |
| Restore accepts a store from the wrong generation                   | Schema generation marker; the new restore refuses legacy stores                                                          |
| Secrets in exports                                                  | Three secret columns left out; grep the export before the snapshot                                                       |
| The runbook dies with an OpenCode restart                           | Plain terminal script, not an agent session; desktop restarts last                                                       |
| The NAS worker can't take runs                                      | Release with `protocol = 15` in the same rollout                                                                         |
| Plugin and binary out of step on a machine                          | Step 7's check: a new session lists the new tools                                                                        |
| OpenCode automations call renamed tools                             | Listed and paused in step 2, resumed or recreated in step 9                                                              |
| Events lost if the window outlasts the queue                        | Retention read before the window                                                                                         |
| Rollback undone by `first-party`                                    | Rollback starts with the revert on `main`; rehearsed in the trial                                                        |
| Run volume creeps back                                              | Proof 12's replayed-day budget; the gate's own-echo and coalescing tests                                                 |
| Dashboard or Android app keeps the old UI                           | Version shown after reload matches the new build                                                                         |

---

## Files

```text
timmo001/upkeep (branch rebuild)
├── AGENTS.md                                   rewritten (0.8)
├── spec/                                       new, Phase 0 (contracts, 31 parts, models, run-volume, coordinators, ported-fixes, wiki-sort)
├── mise.toml                                   test:tear:system added
├── .github/workflows/ci.yml                    selftest step (wave 3)
├── home-assistant/app/                         deleted
├── packages/
│   ├── api/src/<domain>/{Schema,Service,Rpc}.ts, protocol.ts, mux.ts, channel.ts, steps.ts, search.ts
│   ├── opencode-client/                        new (W2)
│   ├── server/src/{host,store,settings,tokens,pairing,backups,coordinators,work,log,held,checks,
│   │               automations,runs,machines,github,notifier,sessions,live,wiki,inbox}/
│   ├── worker/src/{runtime,checkouts,door,agents/{runners,run},steps/<step>}/
│   ├── dashboard/src/{shell,chat,sessions,rail,live,automations,log,github,work,decisions,settings,search}/
│   │               <Area>.system.ts, system-harness.ts
│   ├── cli/, opencode/                         rewritten (C4)
│   ├── report-page/, events/, android/         re-pointed (C5)
│   ├── migrate/                                new, deleted 14 days after the switch (X1)
│   └── extension/                              deleted
├── test/system/                                new (Phase 0 harness; runs, agents, steps suites by the integrator; X2's suites)
├── scripts/{trial,switch}/                     new (X2, X1)
├── docs/                                       rewritten (X3)
└── skills/, .agents/skills/                    rewritten (X3; upkeep-shepherd-fixing by W8)

timmo001/skills: testing (Phase 0); coordinator-agent, session-coordination, inbox-reporting,
                 change-review-handoff, groundwork-presenting (with the switch)
timmo001/dotfiles: AGENTS.md Rollout (Phase 0); Herdr daemon space check, dot work-time range (after)
the private dotfiles overlay: global AGENTS.md lines, the coordinator prompt, the interests copies removed (with the switch)
wiki: automations/*.md, coordinator pages, interests page, decision sort, trims (at the cut)
```

## What he's needed for, in order

1. Start on the Phase 0 plan card.
2. Approve the model role table, and the `testing` and dotfiles Rollout changes.
3. A look at the dashboard pictures at the end of wave 5.
4. Answer the wiki decision sort.
5. Use the trial for 3 work days, then say go.
6. Pick the cut window, with the machines on.
7. OK the clean-up at day 14 (and a rollback call, only if needed).
8. Add `read:project` and switch on the catch-up; turn on Grok imports when he wants.
