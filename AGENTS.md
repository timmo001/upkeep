# Upkeep

Keeps my repositories and their consumers up to date, and shows what needs
doing: a server that holds the work, coordinators and automations, workers
that run them, and a web dashboard built on groundwork. It was rebuilt to the
plan in `spec/plan.md` and the decisions in
`spec/decisions.md`; `spec/contracts.md` has the services and protocol, and
`spec/<part>.md` each part's brief. The first build was tracked in
timmo001/upkeep#1, now closed. Open decisions are the issues labelled Needs
Decision, and work that depends on one waits for it.

## Stack

- Runtime, package manager and compiler: Bun.
- TypeScript with Effect v4 (4.2.2 in every package but the OpenCode plugin,
  which stays on the version `@opencode/plugin` pins). Read the installed
  `effect` source before writing Effect code, and prefer the Effect platform
  services from `@effect/platform-bun` over hand-written Node or Bun wrappers.
- Task runner: mise.

## Repository

- It's public. Nothing personal goes in: no home paths, machine or host names,
  private repo details or private config.
- Use mise-pinned tools and Bun. Keep `bun.lock` in sync with the workspace's
  `package.json` files, and pin dependencies to exact versions (`bun add -E`).
- Run project tasks through mise. Use `mise run format` and `mise run check`
  for validation.
- Each part is a private Bun workspace package under `packages/<name>/`, plus
  the system harness in `test/system/`; the `upkeep-packages` skill has their
  layout and lint setup.
- Use lowercase filenames for config and scripts, with kebab-case for
  multiword names. Effect modules are named after their service, such as
  `src/work/Service.ts`.
- Open each hand-written source file with a short header comment saying what
  it is and, where it isn't obvious, why it's there: a `/** */` block before
  the imports in TypeScript, the file's own comment syntax elsewhere. Skip
  generated files, data files and one-line configs.

## The words

- Work is a tree: a **Project** has **Goals**, and a goal has work, each a
  **Task**, **Bug**, **Feature** or **Research**. Work has only the
  **stages** it needs, from research, spec, build and review, and a state:
  backlog, todo, in progress, review or done.
- Every piece of work and every session belongs to a **coordinator**: one of
  the seven, or General when nothing else matches. Nothing guesses an owner.
- An **automation** is a definition: when it fires and the steps it runs. A
  **run** is one firing of it. A **step** is a script check, then an agent
  only for what the check found.
- **Held** is everything waiting on the user, shown as **Decisions**.

## Services

The server is a set of services, each with its contract in
`packages/api/src/<domain>/` and its implementation in
`packages/server/src/<domain>/`. Each service owns its own tables, declared in
its `schema.ts`, and nothing else reads or writes them: another service
calls it.

| Service | Owns |
| --- | --- |
| Infra (`store`, `settings`, `tokens`, `pairing`, `backups`) | SQL, the baseline, settings, the model profiles map, tokens, pairing, backups |
| Coordinators | The seven records, remits, routing, messages between them, handover |
| Work | Projects, goals, work, stages, links, branch claims |
| Sessions | Every agent session, its role, owner chain, wakes and compaction |
| Machines | Connected workers, capabilities, placement, the server side of the channel |
| Automations | Definitions from the wiki files, validation, Try it |
| Runs | The queue, the one gate, the one scheduler, leases, parks, Upkeep events |
| Held | Everything waiting on the user; first answer stands; Send to Inbox |
| Log | The one log: notable rows, roll-ups, coordinator talk, check results |
| Live | Who's running, on what, why, and why still there |
| Checks | Test, lint and suite runs, and how fresh they are |
| Wiki | Index, briefs by remit, proposals, landing, notices, verify stamps |
| Inbox | The one Plannotator client: doors, reply routing, questions from Held |
| GitHub | Webhook ingress, App tokens, the Attention cache per remit |
| Notifier | Phone and desktop pushes from one decider |

Decisions that don't need I/O (routing, definition parsing, held order, the
notification decider, output parsing, the gate and the schedule) are pure
modules, not services, and are property-tested. The worker runs steps
(`worker/src/steps/<id>/`, one per id in `api/src/steps.ts`), agents and
checkouts; the CLI, plugin and dashboard call the server over RPC through
each service's `layerRemote`.

## Building a part

- A builder touches only the paths its part owns, as `spec/<part>.md` lists.
  Contracts in `packages/api/`, the baseline order, package manifests and the
  shared harnesses belong to the integrator.
- When the spec or contract doesn't fit, flag it in the part's report and
  carry on with what doesn't depend on it. Don't change a contract to make a
  part build.
- Test the service's real `layerSql` over `:memory:`, never a hand-written
  fake, and read time, ids and randomness through Effect's `Clock` and
  `Random`, so Tear can replay it.

## Replace, don't add beside

Upkeep keeps one way to do each thing. Leaving the old one next to the new
is how it gathers debt, so:

- Upkeep changes; it doesn't add. A request for something new starts with a
  short question and answer with the person on where it goes in what already
  exists: which view, service, automation or store it changes. Nothing becomes
  a new page, service, automation, store or command until they've answered.
- Before building, find what already does part of it (an area, element,
  service, operation, command, step or automation) and change or fold that
  in, rather than adding a second one beside it.
- A change that supersedes something removes it in the same change: its area,
  element, operation, command, step, docs and tests. Never keep the old one
  under a new path, behind a link or "for now".
- The dashboard is one page around the chat with a coordinator: the
  coordinators, their work, what's running, Decisions and the Log sit in that
  one page, and sheets open over it. A new view is an area in the shell's
  registry (`dashboard/src/shell/registry.ts`), not a page or route of its
  own, unless its issue asks for one. Nothing unmounts the chat.
- Shared dashboard state goes in a Lit context (`@lit/context`), never a
  module-level variable. Memoise derived values, subscribe to the smallest
  stream that answers the question, and apply streams incrementally: an
  update changes one row; nothing refetches or redraws the whole list.
- Leave nothing unused behind: no dead routes, redirects for old paths, unused
  exports or compatibility code, unless the `protocol` rule below needs it.
- When an issue's words and what was built differ, follow the issue, or ask
  in its thread; don't ship the difference and close it.

## Development

- Start dev processes only through the `serve:*` tasks, never in the
  foreground; the `upkeep-dev-servers` skill has them.
- A worker run by hand against a scratch server sets `tools` in its config
  and leaves out `plannotator`: otherwise its door sends that server's cards
  to the user's real Inbox, where nothing ever takes them back. Use the
  system suites' Inbox stand-in to test the door.
- CI runs `mise run check`, `test` and `build` through the shared Bun CLI
  workflow, then smoke-tests the binary, plus the shared lint workflows. The
  hk pre-push hook runs the shared Markdown, YAML, Actions and shell lints;
  run them by hand with `hk check --all`. Oxlint runs per package through
  `mise run lint`.
- Tests by layer, all on Tear:
  - Property tests (`@anomaly/tear/pbt/bun`) for every pure module and
    stateless invariant, inside `mise run test`, in CI.
  - One Tear model (`<Service>.tear.ts`) per stateful service, driving its
    real layer through seeded, overlapping actions.
  - System suites (`test/system/<area>.system.ts`) over the real server and
    two workers, with stand-ins speaking the real protocols for OpenCode,
    GitHub (API and events), the Inbox door and `gh`, sharing
    `test/system/harness.ts`. Run one with `mise run test:tear:system <area>`.
  - Browser suites by area against the real built server over a seeded store,
    one per area: `Chat`, `Sessions`, `Now`, `Work`, `Decisions`,
    `Automations`, `Log`, `GitHub`, `Settings`, `Header`, `Commits`, `App` (the page as
    the Android app opens it, with a stand-in bridge and no token in
    `localStorage`) and `Light` (the page a light token gets, in that same
    app) (`packages/dashboard/src/<Area>.system.ts`), sharing
    `src/system-harness.ts`. Put a new check in its area's suite, or in the
    harness's `checkEverywhere` when it must hold in every area, and run only
    that suite: `mise run test:tear:dashboard <Area>`. A suite seeds and
    changes the store through the real services (`seed`, `act` for
    `{ server: action }`, `observe` read back with `serverView`), and counts
    the page's RPC calls by tag (`rpcCalls`) to show nothing refetches.
- Models and suites run with `mise run test:tear`, not in CI (slower, and the
  browser suites need Chromium). Add or update a property test, model or suite
  only when it earns its place (`testing`), not automatically on every change.
  No Playwright tests outside Tear's browser host.

## Rollout

`main` is the live branch (Try-first pace): changes land there quickly once
`mise run check` passes, and long package suites and the thorough review run
after it's live rather than blocking the swap or push. CI is a check that runs
after the push, not the way a change gets proved. Once `mise run check` passes
for a change:

1. Commit the session's own changes through `dot git commit`, leaving other
   sessions' work alone, but don't push yet.
2. When the change touches what the server, dashboard or worker does on
   Station, prove it on your branch build first: rebase onto what you'll
   push, commit, then `mise run live:swap` (`--check` runs and records
   `mise run check`) puts that build live on Station's server and worker, with
   the old one kept for `mise run live:rollback`. Look at it running, then push
   the same commit: the first-party stage hands Station back to the published
   package once it contains the commit, and a package older than the swap
   leaves the swap alone. The swap also puts the plugin live (the live
   checkout, fast-forwarded when clean and on `main`, and rebuilt); OpenCode
   sessions load it on their next reload or restart, which is Machines' call.
   Every first-party run does the same for the installed package's commit, so
   the plugin can't fall behind it.
   A swap refuses with runs mid-step, and on another
   `protocol` without `--allow-protocol`. Other machines keep the packaged
   path. `mise run live:status` shows where Station is.
3. Push to `main`. That updates
   the server through the package, not a release. Check it picked it up as the
   `upkeep-release` skill says.
4. When the change raises `protocol` in `packages/api/src/protocol.ts` on
   `main`, release in the same rollout, as the `upkeep-release` skill says.
   The server refuses older workers, and those installed from releases
   through mise can only catch up through a new one.
5. When the change has an issue, tick it off there, with a link to the commit.
6. Report what landed and anything flagged.

## Notifications

This project moves fast, so clear its GitHub notifications as soon as the
work settles them, without asking: a failed CI run once a later run on the
same branch passes, an issue or pull request once it's closed or answered.
List them with `dot git notifications --bar-json`, matching the repository and
title, and clear each with `dot git notifications --mark-read <id>`. Leave the
ones the work didn't settle.
