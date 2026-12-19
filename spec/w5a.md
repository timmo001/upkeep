# W5a The `labels` step

- **Wave:** 2 (A script runs). **Size:** S.
- **Depends on:** W1 (`defineStep` registry, `RunLog`, `WorkerConfig`, `GitHubAccess`, `CurrentRun`), W4 (`Checkouts` for the manifest's checkout).
- **Merge order in wave 2:** S6, S7, S8, S12, W4, W1, **W5a** (last).

The first real step: bring one repository's GitHub labels in line with the manifest groundwork's conventions print. Renames go through a label's aliases so issues and pull requests keep their labels; a label the manifest doesn't know is deleted only when nothing uses it.

## Owns

```paths
packages/worker/src/steps/labels/**
```

## Must not touch

- `packages/api/**`, every `package.json`, `bun.lock`, `tsconfig.json`, `oxlint.config.ts`.
- `packages/worker/src/steps/registry.ts` (the integrator adds this step to it), every other step folder, `packages/worker/src/runtime/**`, `packages/worker/src/checkouts/**`, `packages/worker/src/agents/**`.
- `packages/server/**`, `test/system/**`.

## Contracts implemented

- Step `labels` with input `{ repo: RepoSlug }` (`packages/api/src/steps.ts`), made with `defineStep`, exported as `step` from `steps/labels/index.ts`. `repo` is bindable: a definition may leave it out and Runs fills it from the firing.
- Outputs `Output.Labels { repo, changed }` and, under `hold`, `Output.Held` (after `held.hold`).
- Calls `github.token({ repo, use })` through W1's `GitHubAccess`, and `held.hold` (keyed). **No tables.**

## Files

| File          | Holds                                                   |
| ------------- | ------------------------------------------------------- |
| `index.ts`    | The step                                                |
| `plan.ts`     | Pure: `plan(wanted, current, keep)`, `Change`, `Wanted` |
| `Manifest.ts` | Reading the manifest from a checkout of groundwork      |
| `config.ts`   | The step's config section schema                        |

## Behaviour and edge cases

### Config section `labels`

`{ manifestRepo: RepoSlug (default "timmo001/groundwork"), manifestPath: string (default "packages/conventions") }`.

### `plan.ts` (lifted)

- A label matches by name first, then by an alias, ignoring case and treating `-` and `_` as spaces. A match is updated in place (name, colour and description at once): `Change.Update { from, label }`. Colour compares case-insensitively.
- A wanted label nothing matches: `Change.Create { label }`.
- A current label no wanted label claimed and not on `keep`: `Change.Unknown { name }`.
- One current label is claimed at most once, so two wanted labels with overlapping aliases never both rename it.

### `check(input, context)`

1. Manifest: a worktree of `manifestRepo` at its default branch (W4, name `labels-manifest`), then `mise exec -- bun run src/cli.ts labels --all` in `<worktree>/<manifestPath>` with `MISE_YES=1`, decoded as `[{ repo, labels: [{ name, color, description, aliases? }], keep: [string] }]`. A decode or exit failure is `StepFailed { transient: false }` with the first stderr line.
2. The entry for `input.repo` (compared case-insensitively). None: no findings, and a run log line `<repo> isn't in the labels manifest`.
3. Current labels from GitHub with a `read` token. A rate limit or 5xx: `StepFailed { transient: true }` (W1's `githubFailure`).
4. `plan(...)`. For each `Unknown`, count its issues and pull requests (one GraphQL query per label, as `pre-rebuild` does); used ones are logged as left (`left <name>, on <n> issues and pull requests`) and dropped from the findings.
5. Findings, one per change: key `labels:<repo>:create:<name>`, `:update:<from>` or `:delete:<name>`, `summary` in plain words ("Rename bugfix to Bug Fix"), `repo`, `data` the change.

No findings: the run says "Nothing found" and `act` doesn't run.

### `act(findings, input, context)`

- `hold`: change nothing; `held.hold` one item (key `"<run>:<step>:<repo>"`, title `Label changes for <repo>`, summary listing every finding's summary) and return `held` with `Output.Held` carrying its `HeldId`.
- Otherwise apply each change in order (create, update, delete) with a token for `use: "labels"`, one run log line each. A label deleted or renamed by someone since `check` (404) is logged and skipped. One failing change doesn't stop the rest; any failures make the outcome `failed` with them named.
- Return `done` with `Output.Labels { repo, changed }` (the final names touched) and a summary like "Created 2, renamed 1, deleted 1".

### Firing

A firing that names a repository (a push to it, or one he queues by hand with `bindings.repo`) binds `repo`, so one `labels` call with no `repo` follows whatever fired. A schedule names no repository, so a daily sweep lists one `labels` call per repository, or Coordinator: Groundwork's definition is generated per repository. Don't loop over every repository inside the step: one repository per call keeps parks per repository.

## Lifted from `pre-rebuild`

`packages/worker/src/jobs/labels.ts` (the `plan` function, `Wanted`, `Change`, the usage query and `apply`) and `packages/worker/src/jobs/labels.test.ts` (its cases), reshaped for the step, W1's services and W4's checkout in place of the `UPKEEP_GROUNDWORK` path.

## Tests required

- `steps/labels/plan.test.ts` (property, `@anomaly/tear/pbt/bun`), keeping the lifted cases as named examples: applying `plan`'s changes to `current` gives exactly `wanted` plus the kept and used unknowns; `plan` on its own result is empty; a label on `keep` is never `Unknown`; a label reachable by alias is renamed, never created beside the old one; no current label is claimed twice.
- `steps/labels/labels.tear.ts` (Tear model, `@anomaly/tear/mbt`): the step's `check` and `act` against Tear's GitHub stand-in (the one `test/system/harness.ts` declares), with a manifest worktree from a local `file://` repository. Seeded actions: someone adds, renames or deletes a label between `check` and `act`, a label gains or loses issues, a rate limit, `hold`. Invariants: a used label is never deleted; under `hold` nothing on GitHub changes; after a clean `act`, a second `check` finds nothing.

## Acceptance check

```sh
mise run format
mise run check
mise run test
mise run test:tear
mise run test:tear:system boot
```

Once the integrator has added the `runs` suite: `mise run test:tear:system runs`.

## Settled since the first draft

- **G1:** `repo` is bindable from the firing. A schedule still names no repository, so a daily sweep keeps one call per repository.
- **G28:** `TokenRequest.use` has `labels`, the App's issues write permission, plus pull requests read for `Api.usage`.
