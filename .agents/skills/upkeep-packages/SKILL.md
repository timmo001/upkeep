---
name: upkeep-packages
description: Structure and conventions for Upkeep's Bun workspace packages under packages/ and the system harness in test/system/. Use when adding a package, moving code between packages, adding a dependency or CLI command, or changing a package's tsconfig, oxlint config or scripts.
license: Apache-2.0
compatibility: Needs mise and Bun from the upkeep repository root.
---

# Upkeep packages

Each part is a private Bun workspace package under `packages/<name>/`, named
`@upkeep/<name>`. Nothing is published.

| Package           | Is                                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `api`             | The contracts: every service's schemas, RPC tags and pure modules (routing, definition parsing, the gate's types), the step registry, `protocol` |
| `opencode-client` | The client for OpenCode's server, as an Effect service                                                                   |
| `server`          | The services' implementations, over SQL, and the HTTP host                                                               |
| `worker`          | The worker: runs, steps (`src/steps/<id>/`), agents and checkouts                                                        |
| `dashboard`       | The one page, built on Groundwork, with the areas in `src/shell/registry.ts`                                             |
| `cli`             | The `upkeep` binary: `serve`, `worker`, `selftest`, `self-update`, `pair`, `token`, `ops`, and a group for each service  |
| `opencode`        | The OpenCode plugin: the `upkeep_*` tools, the session link and the brief after a compaction                             |
| `events`          | The Cloudflare Worker for GitHub's webhooks                                                                              |
| `report-page`     | The one renderer of a report as a Groundwork page                                                                        |
| `android`         | The Android shell and its address page                                                                                   |
| `migrate`         | The import from the old store. It's removed 14 days after the switch                                                     |

`test/system/` is the system harness: Tear suites over the real server and two
workers, with stand-ins for OpenCode, GitHub and the Inbox. It's a workspace
package of its own, with its own lint and typecheck.

## Layout

- Keep every package portable: its own `package.json` with the dependencies and
  the lint, typecheck and test scripts it needs, its own `tsconfig.json` and
  `oxlint.config.ts`, and source in its own `src/`.
- Packages use each other through `workspace:*` dependencies and public
  exports, never relative imports across packages.
- A service's contract is in `packages/api/src/<domain>/` and its
  implementation in `packages/server/src/<domain>/`. Its tables are in its own
  `schema.ts`, and nothing else reads or writes them: another service calls it.
- Add dependencies with `bun add -E` in the package, and keep `bun.lock` in
  sync.
- The CLI's commands are in `packages/cli/src/commands.ts`. A server operation
  needs no command of its own: the `<service> <op>` groups are generated from the
  contract's RPC tags (`ops/table.ts`).
- Open each hand-written source file with a short header comment saying what it
  is and, where it isn't obvious, why.

## Lint and types

- Lint with the shared `@timmo001/oxlint-rules/configs/recommended-effect`
  preset, with type-aware rules, type checking and `maxWarnings: 0`. Fix a type
  error or a finding rather than turning a check off; each package's
  `src/types/` holds declarations for dependencies that ship none.
- `mise run lint` runs Oxlint per package, and `mise run check` runs it with
  typecheck, format, the docs check and `check:spec-paths`.

## Effect

Every package is on `effect` 4.2.2, bar the OpenCode plugin. `@upkeep/opencode`
stays on the `effect` its OpenCode plugin package (`@opencode/plugin`) pins,
and imports nothing from Upkeep's packages: it calls the `upkeep` binary and
reads the tools from `upkeep ops --json`. Don't bump its `effect` to match the
rest, or import `@upkeep/api` into it.
