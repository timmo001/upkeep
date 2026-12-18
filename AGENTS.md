# Upkeep

Keeps my repositories and their consumers up to date, and shows what needs
doing: a worker that runs jobs, and a web dashboard built on groundwork. The
first build was tracked in timmo001/upkeep#1, now closed, with its working
document attached; read it for why things are the way they are. Open
decisions are the issues labelled Needs Decision, and work that depends on one
waits for it.

## Stack

- Runtime, package manager and compiler: Bun.
- TypeScript with Effect v4. Read the installed `effect` source before writing
  Effect code, and prefer the Effect platform services from
  `@effect/platform-bun` over hand-written Node or Bun wrappers.
- Task runner: mise.

## Repository

- It's public. Nothing personal goes in: no home paths, machine or host names,
  private repo details or private config.
- Use mise-pinned tools and Bun. Keep `bun.lock` in sync with the workspace's
  `package.json` files, and pin dependencies to exact versions (`bun add -E`).
- Run project tasks through mise. Use `mise run format` and `mise run check`
  for validation.
- Each part is a private Bun workspace package under `packages/<name>/`; the
  `upkeep-packages` skill has their layout and lint setup.
- Use lowercase filenames for config and scripts, with kebab-case for
  multiword names. Effect modules are named after their service, such as
  `src/jobs/Runner.ts`.
- Open each hand-written source file with a short header comment saying what
  it is and, where it isn't obvious, why it's there: a `/** */` block before
  the imports in TypeScript, the file's own comment syntax elsewhere. Skip
  generated files, data files and one-line configs.

## Replace, don't add beside

Upkeep keeps one way to do each thing. Leaving the old one next to the new
is how it gathers debt, so:

- Upkeep changes; it doesn't add. A request for something new starts with a
  short question and answer with the person on where it goes in what already
  exists: which view, service, automation or store it changes. Nothing becomes
  a new page, job, store or command until they've answered.

- Before building, find what already does part of it (a page, element, atom,
  endpoint, command or job) and change or fold that in, rather than adding a
  second one beside it.
- A change that supersedes something removes it in the same change: its page,
  route, element, atom, endpoint, command, docs and tests. Never keep the old
  one under a new path, behind a link or "for now".
- The dashboard is one app around the chat with the general agent: Upkeep's
  status, tasks, workers and Inbox threads sit in that one page. A new view
  goes into it, not onto a page of its own, unless its issue asks for one.
- Leave nothing unused behind: no dead routes, redirects for old paths, unused
  exports or compatibility code, unless the `protocol` rule below needs it.
- When an issue's words and what was built differ, follow the issue, or ask
  in its thread; don't ship the difference and close it.

## Development

- Start dev processes only through the `serve:*` tasks, never in the
  foreground; the `upkeep-dev-servers` skill has them.
- CI runs `mise run check`, `test` and `build` through the shared Bun CLI
  workflow, then smoke-tests the binary, plus the shared lint workflows. The
  hk pre-push hook runs the shared Markdown, YAML, Actions and shell lints;
  run them by hand with `hk check --all`. Oxlint runs per package through
  `mise run lint`.
- Tear models (`*.tear.ts`) and browser system tests (`*.system.ts`) drive the
  store's run lifecycle, heals and coordinator tasks, the worker's watcher and
  notification deduplication, and the dashboard's action tracker and Chromium UI
  (`@anomaly/tear-browser` with Tear's in-band stand-in API/SSE service)
  through seeded, overlapping actions. They run with `mise run test:tear`, not
  in CI (slower and needs Chromium for the browser host). Stateless invariants
  live as Tear property tests (`@anomaly/tear/pbt/bun`) inside `mise run test`.
  Any change to what the dashboard, server or worker does adds or updates a
  Tear model or property test.
- The dashboard's browser tests are one suite per area, `Chat`, `Rail`,
  `TaskDrawer`, `Links`, `Header`, `Sessions`, `ChatSettings` and `Reports`
  (`packages/dashboard/src/<Area>.system.ts`), sharing
  `src/system-harness.ts`. Put a new check in its area's suite, or in the
  harness's `checkEverywhere` when it must hold in every area, and run only
  that suite: `mise run test:tear:dashboard <Area>`.

## Rollout

Changes made here are pushed as they land, with no go-ahead needed and no
Plannotator review. Once `mise run check` passes for a change:

1. Commit the session's own changes through `dot git commit`, leaving other
   sessions' work alone, and push.
2. When the change touches what the server or dashboard serves, check the
   server picked it up, forcing its update when it hasn't, as the
   `upkeep-release` skill says. A push to main is what updates it, not a
   release.
3. When the change raises `protocol` in `packages/api/src/Api.ts`, release
   in the same rollout, as the `upkeep-release` skill says. The server refuses
   older workers, and those installed from releases through mise can only
   catch up through a new one.
4. When the change has an issue, tick it off there, with a link to the commit.
5. Report what landed and anything flagged.

## Notifications

This project moves fast, so clear its GitHub notifications as soon as the
work settles them, without asking: a failed CI run once a later run on the
same branch passes, an issue or pull request once it's closed or answered.
List them with `dot git notifications --bar-json`, matching the repository and
title, and clear each with `dot git notifications --mark-read <id>`. Leave the
ones the work didn't settle.
