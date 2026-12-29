# Automations

Every automation definition that X1's landing (`packages/migrate/src/landing.ts`) emits as a wiki file under `automations/<id>.md`, validated by `parseDefinition` (`packages/api/src/automations/definition.ts`, S6).

This file is public. It names only public repositories and contains no home paths, machine names, private repository names or secrets. Per-machine instantiations (`machine-<machine>-<stage>`) and private repository overrides are expanded by X1 at switch time from the private dotfiles overlay.

## Schema rules

Every definition below conforms strictly to `Definition` (`packages/api/src/automations/Schema.ts`) and `StepCall` (`packages/api/src/steps.ts`) with no excess properties:

- **Front matter fields:** `id`, `title`, `description`, `coordinator`, `enabled`, `triggers`, `when`, `coalesce`, `steps`, optional `machine`, optional `source`.
- **File path:** `automations/<id>.md`, with `id` matching `^[a-z0-9][a-z0-9-]*$`.
- **Coordinator:** one of the seven seeded coordinators (`general`, `upkeep`, `home-assistant`, `groundwork`, `kestrel`, `machines`, `system-bridge`), or `by-repo`. A `by-repo` automation works across repositories, and each run belongs to the coordinator `coordinators.route` gives for its bound repository, and for an Upkeep event with none, for the `machine` and `topic` of its `payload.route` (General with none of them), settled by Runs as `Run.coordinator`; it needs a trigger that names a repository, or an Upkeep event. Sweeps over every repository keep an owning coordinator, and their steps route each per-repository log line or held item with `coordinators.route({ repo })`.
- **Triggers:** single-key maps (`schedule`, `github`, `upkeep`, `by-hand`). Crons are five-field expressions in the server's time zone (`ServerConfig.zone`). A `github` trigger can filter by `actions`, `repos`, `conclusions`, `actors`, `ignoreActors`, `workflow` (one workflow's name) and `defaultBranch: true` (only pushes, workflow runs and check suites on the default branch), and `onlyIf: open-failure`. An `upkeep` trigger can name `repos`, so it fires only for events about them.
- **Steps:** single-key maps from `StepCall`. The first step is never `agent` (`agentOnlySteps`). `agent.prompt` values of the form `section:<name>` resolve to the file's `## Prompt: <name>` body section.
- **Bindings:** a step that omits a `bindable` field (`labels.repo`, `ci.repo/sha`, `bump.repo/package/version`, `sync.repo`, `review.repo/target`) requires at least one binding trigger (`github`, `upkeep` or `by-hand`). Steps whose `repo` is optional (`deps`, `stalled-updates`, `drift`, `releases`, `commits-since`) take the firing's repository when it has one and otherwise sweep every tracked repository, so a schedule can run them.
- **Off-by-default sources:** any definition with `source` set (such as `suggested` or `grok-build`) lands switched off (`definition.enabled && definition.source === undefined`, S6) until turned on with `automations.setEnabled`.

## Sessions end with the run

An agent session a run starts (`owner.run`) ends when the run finishes, with any result, once its Log row is written: the step ends the ones it made, and Sessions ends any that are left (`s9.md`, Finished sessions end). The exception is a session an open held item is about, such as a question for the user or a review of its change, which stays for the answer and ends after it. Ending is `sessions.end`, so the transcript stays readable.

## Summary table

### Built-in core automations (27)

| Id                           | Coordinator      | Enabled | When        | Coalesce        | Triggers                                                                                           | Steps                                                                                                               |
| ---------------------------- | ---------------- | ------- | ----------- | --------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `releases`                   | `by-repo`        | `true`  | `any-time`  | `repo`          | `github` (`release`), `by-hand`                                                                    | `releases` (`released`)                                                                                             |
| `unreleased`                 | `by-repo`        | `true`  | `work-time` | `repo`          | `github` (`push` to the default branch), `by-hand`                                                 | `releases` (`unreleased`)                                                                                           |
| `bump`                       | `upkeep`         | `true`  | `overnight` | `release-burst` | `upkeep` (`release.found`), `by-hand`                                                              | `bump`, `agent` (`builder`, `change`)                                                                               |
| `deps`                       | `upkeep`         | `true`  | `overnight` | `repo`          | `schedule` (`0 2 * * *`), `github` (`push` to the default branch), `by-hand`                       | `deps`, `agent` (`investigator`, `change`)                                                                          |
| `alerts`                     | `by-repo`        | `true`  | `overnight` | `repo`          | `schedule` (`0 4 * * *`), `upkeep` (`alerts.found`), `by-hand`                                     | `alerts`, `agent` (`investigator`, `change`)                                                                        |
| `stalled-updates`            | `upkeep`         | `true`  | `work-time` | `repo`          | `schedule` (`15 * * * *`), `by-hand`                                                               | `stalled-updates`, `agent` (`investigator`, `change`)                                                               |
| `labels`                     | `groundwork`     | `true`  | `work-time` | `repo`          | `github` (`label`), `upkeep` (`repo.inducted`), `by-hand`                                          | `labels`                                                                                                            |
| `sync`                       | `groundwork`     | `true`  | `work-time` | `repo`          | `schedule` (`15 */6 * * *`), `github` (`push` on groundwork), `by-hand`                            | `sync`, `agent` (`builder`, `change`)                                                                               |
| `ci`                         | `by-repo`        | `true`  | `any-time`  | `head-sha`      | `github` (`workflow_run` on the default branch: red, green with `onlyIf: open-failure`), `by-hand` | `ci`, `agent` (`investigator`, `change`)                                                                            |
| `drift`                      | `upkeep`         | `true`  | `work-time` | `repo`          | `upkeep` (`release.found`), `schedule` (`20 */6 * * *`), `by-hand`                                 | `drift` (`pins`), `agent` (`investigator`, `change`), `drift` (`sources`), `agent` (`researcher`, `wiki-proposals`) |
| `drift-branches`             | `by-repo`        | `true`  | `work-time` | `repo`          | `github` (`push`, `ignoreActors: [github-actions[bot]]`), `by-hand`                                | `drift` (`branches`), `agent` (`builder`, `change`)                                                                 |
| `notifications`              | `general`        | `true`  | `work-time` | `none`          | `schedule` (`0 * * * *`), `by-hand`                                                                | `notifications`                                                                                                     |
| `activity`                   | `general`        | `true`  | `work-time` | `repo`          | `schedule` (`30 * * * *`), `github` (`push`), `by-hand`                                            | `activity`                                                                                                          |
| `skill-consumers`            | `upkeep`         | `true`  | `work-time` | `repo`          | `github` (`push` on `timmo001/skills`), `by-hand`                                                  | `skills` (`consumers`)                                                                                              |
| `skill-updates`              | `upkeep`         | `true`  | `work-time` | `repo`          | `schedule` (`40 */3 * * *`), `by-hand`                                                             | `skills` (`changes`), `agent` (`builder`, `change`)                                                                 |
| `shepherd`                   | `by-repo`        | `true`  | `work-time` | `repo`          | `github` (PR, review, comment, check, workflow failures), `by-hand`                                | `shepherd` (`watch`), `shepherd` (`fix`)                                                                            |
| `shepherd-sweep`             | `upkeep`         | `true`  | `any-time`  | `repo`          | `schedule` (`5 * * * *`), `by-hand`                                                                | `shepherd` (`sweep`), `shepherd` (`fix`)                                                                            |
| `review`                     | `by-repo`        | `true`  | `any-time`  | `none`          | `by-hand`                                                                                          | `review`                                                                                                            |
| `wiki-filing`                | `upkeep`         | `true`  | `any-time`  | `none`          | `schedule` (`10 * * * *`), `upkeep` (`wiki.proposed`), `by-hand`                                   | `wiki-filing` (`batch: 10`)                                                                                         |
| `wiki-check`                 | `upkeep`         | `true`  | `work-time` | `none`          | `schedule` (`0 10 * * 1-5`), `by-hand`                                                             | `wiki-check`                                                                                                        |
| `model-check`                | `upkeep`         | `true`  | `work-time` | `none`          | `schedule` (`0 9 * * *`), `by-hand`                                                                | `model-check`, `agent` (`researcher`, `findings`)                                                                   |
| `daily-summary`              | `general`        | `true`  | `any-time`  | `none`          | `schedule` (`0 7 * * *`), `by-hand`                                                                | `daily-summary`, `agent` (`builder`, `report`)                                                                      |
| `decision-check`             | `general`        | `true`  | `work-time` | `none`          | `schedule` (`0 8 * * 1`), `by-hand`                                                                | `decision-check` (`week`), `agent` (`investigator`, `report`)                                                       |
| `ha-frontend-hass-migration` | `home-assistant` | `true`  | `work-time` | `repo`          | `upkeep` (`release.found` for `home-assistant/frontend`), `schedule` (`0 9 * * 1`), `by-hand`      | `hass-scan` (`home-assistant/frontend`)                                                                             |
| `ha-catch-up`                | `home-assistant` | `false` | `work-time` | `none`          | `schedule` (`0 8 * * 1-5`), `by-hand`                                                              | `catch-up` (`home-assistant`), `agent` (`researcher`, `report`)                                                     |
| `heal`                       | `by-repo`        | `true`  | `any-time`  | `none`          | `upkeep` (`automation.failed`), `by-hand`                                                          | `heal`, `agent` (`investigator`, `change`)                                                                          |
| `review-settle`              | `by-repo`        | `true`  | `any-time`  | `none`          | `upkeep` (`review.answered`)                                                                       | `review-settle`                                                                                                     |

### Built-in machine stage templates (11)

Instantiated per connected machine by X1 from the private dotfiles overlay for the stages that machine runs, with `id: machine-<machine>-<stage>` and `machine: <machine>`.

| Stage         | Coordinator | Enabled | When        | Coalesce | Triggers                                                                                                                                            | Step                                          |
| ------------- | ----------- | ------- | ----------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `first-party` | `machines`  | `true`  | `any-time`  | `repo`   | `github` (`workflow_run` `completed` `success` of `<publish-workflow>` on `<packages-repo>`'s default branch), `schedule` (`35 8 * * *`), `by-hand` | `machine-stages` (`first-party`, `<machine>`) |
| `repos`       | `machines`  | `true`  | `any-time`  | `none`   | `schedule` (`20 3,7,10,13,16,19 * * *`), `by-hand`                                                                                                  | `machine-stages` (`repos`, `<machine>`)       |
| `dotfiles`    | `machines`  | `true`  | `any-time`  | `none`   | `schedule` (`5 3,7,10,13,16,19 * * *`), `by-hand`                                                                                                   | `machine-stages` (`dotfiles`, `<machine>`)    |
| `skills`      | `machines`  | `true`  | `any-time`  | `none`   | `schedule` (`50 3,7,10,13,16,19 * * *`), `by-hand`                                                                                                  | `machine-stages` (`skills`, `<machine>`)      |
| `tools`       | `machines`  | `true`  | `overnight` | `none`   | `schedule` (`10 5 * * *`), `by-hand`                                                                                                                | `machine-stages` (`tools`, `<machine>`)       |
| `plugins`     | `machines`  | `true`  | `overnight` | `none`   | `schedule` (`20 5 * * *`), `by-hand`                                                                                                                | `machine-stages` (`plugins`, `<machine>`)     |
| `containers`  | `machines`  | `true`  | `overnight` | `none`   | `schedule` (`0 2 * * *`), `by-hand`                                                                                                                 | `machine-stages` (`containers`, `<machine>`)  |
| `gh`          | `machines`  | `true`  | `overnight` | `none`   | `schedule` (`10 2 * * *`), `by-hand`                                                                                                                | `machine-stages` (`gh`, `<machine>`)          |
| `packages`    | `machines`  | `true`  | `overnight` | `none`   | `schedule` (`20 2 * * *`), `by-hand`                                                                                                                | `machine-stages` (`packages`, `<machine>`)    |
| `system`      | `machines`  | `true`  | `overnight` | `none`   | `schedule` (`30 2 * * *`), `by-hand`                                                                                                                | `machine-stages` (`system`, `<machine>`)      |
| `clean`       | `machines`  | `true`  | `overnight` | `none`   | `schedule` (`40 2 * * *`), `by-hand`                                                                                                                | `machine-stages` (`clean`, `<machine>`)       |

### Suggested automations, switched off (4)

From `spec/decisions.md` (Automations): the four suggested automations that land switched off (`enabled: false`, `source: suggested`), each starting with its own script check so the agent starts only when there's something to do.

| Id                     | Coordinator | Enabled | Source      | When        | Coalesce | Triggers                                                          | Steps                                                                      |
| ---------------------- | ----------- | ------- | ----------- | ----------- | -------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `post-merge-bug-sweep` | `by-repo`   | `false` | `suggested` | `work-time` | `repo`   | `github` (`push` to the default branch, ignoring bots), `by-hand` | `commits-since`, `agent` (`investigator`, `change`)                        |
| `triage-to-fix`        | `by-repo`   | `false` | `suggested` | `work-time` | `none`   | `schedule` (`0 * * * *`), `upkeep` (`triage.found`), `by-hand`    | `triage`, `agent` (`investigator`, `change`)                               |
| `kestrel-health`       | `kestrel`   | `false` | `suggested` | `any-time`  | `none`   | `schedule` (`0 */2 * * *`), `by-hand`                             | `kestrel-health`, `agent` (`investigator`, `report`)                       |
| `docs-drift`           | `general`   | `false` | `suggested` | `work-time` | `repo`   | `schedule` (`0 9 * * 1`), `by-hand`                               | `commits-since` (CLI, schema and API paths), `agent` (`builder`, `change`) |

---

## Built-in core definitions

### 1. `automations/releases.md`

```markdown
---
id: releases
title: Releases
description: Spot every release a tracked repository publishes or follows, including prereleases, and emit release.found
coordinator: by-repo
enabled: true
when: any-time
coalesce: repo
triggers:
  - github:
      event: release
      actions:
        - released
        - prereleased
  - by-hand: {}
steps:
  - releases:
      mode: released
---

Script only. No schedule (run-volume cut 5): owned repositories fire on GitHub `release` events, and upstream tools named in `tooling.yml` are checked by `drift` and by-hand runs.
```

### 2. `automations/unreleased.md`

```markdown
---
id: unreleased
title: Unreleased
description: Compare each release-tracked branch against its last stable tag after pushes and flag when a release is due
coordinator: by-repo
enabled: true
when: work-time
coalesce: repo
triggers:
  - github:
      event: push
      defaultBranch: true
  - by-hand: {}
steps:
  - releases:
      mode: unreleased
---

Script only. Runs on pushes to the default branch (own-push echoes refused by the gate), deferred to work time and coalesced per repository (run-volume cut 5). Emits `release.due` once per evidence hash.
```

### 3. `automations/bump.md`

```markdown
---
id: bump
title: Bump
description: Roll a published release out to every consumer repository, batched overnight per release burst
coordinator: upkeep
enabled: true
when: overnight
coalesce: release-burst
triggers:
  - upkeep:
      event: release.found
  - by-hand: {}
steps:
  - bump: {}
  - agent:
      role: builder
      prompt: section:bump-consumer
      output: change
      timeBox: 30
---

Bindings: `repo`, `package` and `version` bind from `release.found` (or by-hand bindings). `release-burst` coalescing gathers bursts over a 30-minute window and defers to overnight (run-volume cut 3).

## Prompt: bump-consumer

The `bump` step updated a package version in this consumer repository, and either its checks failed or the release needs a regression check.

Inspect the failure reason and the package release notes in the findings. Update the consumer for any breaking change or fix the failing check with the smallest change that keeps the repository clean. Run the repository's checks before finishing, and do not push. If the consumer cannot be updated safely without a product decision, stop with `result: "needs-you"` and a clear question and recommendation.
```

### 4. `automations/deps.md`

```markdown
---
id: deps
title: Dependencies
description: Apply planned dependency updates once a day overnight and fix groups whose checks fail
coordinator: upkeep
enabled: true
when: overnight
coalesce: repo
triggers:
  - schedule:
      cron: "0 2 * * *"
  - github:
      event: push
      defaultBranch: true
  - by-hand: {}
steps:
  - deps: {}
  - agent:
      role: investigator
      prompt: section:fix-deps
      output: change
      timeBox: 30
---

The overnight schedule sweeps every tracked repository; a push to a repository's default branch, or a by-hand run naming one, runs on that repository alone. Both are deferred to overnight and coalesced per repository (run-volume cut 3).

## Prompt: fix-deps

The `deps` step planned and attempted one or more dependency update groups in this repository, and the groups listed in the findings failed their checks or require a regression check.

Investigate each group's changelog and the exact check failure. Apply the group cleanly, adapt callers for any intentional breaking change, and verify with the repository's checks. Keep changes scoped strictly to the dependency update, and do not push. If an upgrade requires a design decision or breaks something outside this repository, stop with `result: "needs-you"` and a clear question and recommendation.
```

### 4a. `automations/alerts.md`

```markdown
---
id: alerts
title: Security alerts
description: Fix the Dependabot alerts that have a fix, once a day overnight, one change and one thread per repository
coordinator: by-repo
enabled: true
when: overnight
coalesce: repo
triggers:
  - schedule:
      cron: "0 4 * * *"
  - upkeep:
      event: alerts.found
  - by-hand: {}
steps:
  - alerts: {}
  - agent:
      role: investigator
      prompt: section:alerts-fix
      output: change
      timeBox: 30
---

The overnight schedule, or by hand without a repository, reads the open Dependabot alerts of every tracked repository (forks, archived and parked ones left out) with your own GitHub login, after the 02:00 updates. An alert counts when a fixed version exists or the package has a known replacement. Each repository with one is sent on as an `alerts.found` event, which runs this automation on it alone: the alerts are read again and an agent makes one change for them all. Its review, any question and the line saying it landed go to one Inbox thread for that repository. No alert is ever dismissed.

A repository is left out while a change or question about it from this automation or `deps` waits, and for 7 days once the same alerts were tried (a failed run doesn't count). A change you turn down stays turned down until its alerts change. Running it by hand on a repository tries again. Under Try it, the sweep sends and remembers nothing, and its log says which repositories would go and why others wouldn't.

## Prompt: alerts-fix

The findings list this repository's open Dependabot alerts that can be fixed, one entry per package and manifest. Fix them all in one change. For each package, take the first of these that works:

1. Refresh it in the lockfile, when what needs it allows the fixed version.
2. Update what brings it in, when a newer release allows the fixed version and isn't a breaking change for this repository.
3. Override it, with a range that starts at the fixed version, never one exact version (in JavaScript a caret range, so it stays in that major version), in the place this repository's package manager reads, with a comment naming what holds it back and when the override can go.
4. Use the replacement the finding gives.

Look for the real pin, as an alert can name the wrong file. Make one change for the whole repository and touch nothing the alerts don't need. Don't chase alerts with no fix. Never dismiss an alert and never write to GitHub. Do not push.

Run the checks you're given, or the repository's own when none are. When an override crosses a major version, also build or run what uses the package.

When no safe fix exists, return `result: "nothing"` and say why. Return `result: "needs-you"` only for a real decision: the fix breaks this repository's own behaviour, or undoes a pin whose comment says why it's there. Name the packages and the versions they'd move to in the question, give a recommendation, and make one of its choices `leave` ("Leave it as it is").

The review's title and text are for the owner: plain words, no ids, which packages, what the risk was and what you checked.
```

### 5. `automations/stalled-updates.md`

```markdown
---
id: stalled-updates
title: Stalled updates
description: Take over stalled Renovate and Dependabot pull requests whose checks failed and land or fix them
coordinator: upkeep
enabled: true
when: work-time
coalesce: repo
triggers:
  - schedule:
      cron: "15 * * * *"
  - by-hand: {}
steps:
  - stalled-updates: {}
  - agent:
      role: investigator
      prompt: section:stalled-pr
      output: change
      timeBox: 30
---

Runs hourly in work time across tracked repositories. Clean rebases that pass checks are committed, pushed and closed by script; only pull requests whose checks still fail reach the agent.

## Prompt: stalled-pr

The `stalled-updates` step squashed a stalled dependency pull request onto the default branch and its checks failed.

Inspect the pull request details and failure output in the findings. Diagnose the root cause, fix the compatibility issue cleanly, and run the repository's checks to verify. Do not push and do not comment on GitHub. If the update should be dropped or needs a decision, stop with `result: "needs-you"` and a clear question and recommendation.
```

### 6. `automations/labels.md`

```markdown
---
id: labels
title: Labels
description: Keep each repository's GitHub labels aligned with the Groundwork conventions manifest
coordinator: groundwork
enabled: true
when: work-time
coalesce: repo
triggers:
  - github:
      event: label
  - upkeep:
      event: repo.inducted
  - by-hand: {}
steps:
  - labels: {}
---

Script only. `repo` binds from the GitHub `label` event, `repo.inducted` or by-hand bindings: one repository per run, so a park on one repository holds back only that one (`spec/w5a.md`).
```

### 7. `automations/sync.md`

```markdown
---
id: sync
title: Sync
description: Keep shared Groundwork copies in step between groundwork and its consumer apps
coordinator: groundwork
enabled: true
when: work-time
coalesce: repo
triggers:
  - schedule:
      cron: "15 */6 * * *"
  - github:
      event: push
      repos:
        - timmo001/groundwork
  - by-hand: {}
steps:
  - sync:
      repo: timmo001/groundwork
  - agent:
      role: builder
      prompt: section:sync-flagged
      output: change
      timeBox: 30
---

Pinned to `timmo001/groundwork` so every run sweeps Groundwork and all tracked apps with `sync.json`, avoiding idle runs on unrelated repository pushes while working on both schedules and pushes (own-push echoes refused by the gate, run-volume cut 2).

## Prompt: sync-flagged

The `sync` step found flagged copies that were edited both in `timmo001/groundwork` and in the consumer app.

Reconcile each flagged file listed in the findings so app-specific behaviour is preserved while adopting the Groundwork update. Run the repository's checks before finishing, and do not push. If the two sides make conflicting design choices, stop with `result: "needs-you"` and a clear question and recommendation.
```

### 8. `automations/ci.md`

```markdown
---
id: ci
title: CI
description: Investigate and fix failing default-branch workflows, and clear open failures when builds turn green
coordinator: by-repo
enabled: true
when: any-time
coalesce: head-sha
triggers:
  - github:
      event: workflow_run
      actions:
        - completed
      conclusions:
        - failure
        - timed_out
        - startup_failure
      defaultBranch: true
  - github:
      event: workflow_run
      actions:
        - completed
      conclusions:
        - success
      onlyIf: open-failure
      defaultBranch: true
  - by-hand: {}
steps:
  - ci: {}
  - agent:
      role: investigator
      prompt: section:fix-ci
      output: change
      timeBox: 30
---

Run-volume cut 1: fires only on red default-branch workflow completions and on green ones for a repository with an open CI failure in GitHub's Attention cache, coalesced per head SHA; a failure on another branch is Shepherd's and queues nothing here. `repo` and `sha` bind from the firing, and each run belongs to the repository's coordinator. Green findings clear in `ci` and pass no findings to the agent.

## Prompt: fix-ci

A default-branch workflow failed on this commit. The findings contain the failed workflow names, failed jobs, log tails, and the result of running the repository's checks locally at this SHA.

Investigate the root cause. Distinguish a genuine code or configuration bug from a flaky or CI-only environment issue. If there is a real bug to fix in the repository, implement a minimal, well-verified fix and run the repository's checks before finishing. Do not push. If the failure is transient or outside this repository's code, return `result: "nothing"` with the evidence. If a product or policy decision is needed, return `result: "needs-you"` with a question and recommendation.
```

### 9. `automations/drift.md`

```markdown
---
id: drift
title: Drift
description: Keep each repository in step with the tools pinned in tooling.yml and the outside sources it follows
coordinator: upkeep
enabled: true
when: work-time
coalesce: repo
triggers:
  - upkeep:
      event: release.found
  - schedule:
      cron: "20 */6 * * *"
  - by-hand: {}
steps:
  - drift:
      parts:
        - pins
  - agent:
      role: investigator
      prompt: section:review-pins
      output: change
      timeBox: 30
  - drift:
      parts:
        - sources
  - agent:
      role: researcher
      prompt: section:review-sources
      output: wiki-proposals
      timeBox: 30
---

Folds `drift`, `drift-review`, `sources`, `sources-review` and `source-review` into one automation (`spec/decisions.md`, Automations). Pin-only moves are applied by script; tool releases needing review reach `review-pins`, and changed external sources reach `review-sources` (at most `sourcesPerRun` per run). Each broken repository parks only itself.

## Prompt: review-pins

The `drift` step found newer releases for one or more tools pinned in this repository's `tooling.yml` that could not be settled as a plain pin move.

For each tool in the findings, read its release notes and follow the tool's `review:` instruction in `tooling.yml`. Apply any required updates to the repository, update `reviewed:` in `tooling.yml` to the new tag once checked, and run the repository's checks. Do not push. If nothing in the release affects this repository, update `reviewed:` in `tooling.yml` so it is not re-checked. If a change needs a decision, stop with `result: "needs-you"` with a question and recommendation.

## Prompt: review-sources

The `drift` step detected changes in one or more outside sources followed in `tooling.yml` (docs, specs, releases or feeds).

Read the changed links in the findings and compare what changed against this repository and its wiki pages. Propose concise wiki updates (`wiki-proposals`) rewriting only the affected facts or quirks to their current state, never stacking history. If a change contradicts a marked design decision, propose it as `kind: "decision"` so it is held for review. If the change is irrelevant to this repository, return empty proposals.
```

### 10. `automations/drift-branches.md`

```markdown
---
id: drift-branches
title: Branch drift
description: Keep follower branches declared in .dot-branch.yml rebased onto their parent branches
coordinator: by-repo
enabled: true
when: work-time
coalesce: repo
triggers:
  - github:
      event: push
      ignoreActors:
        - github-actions[bot]
  - by-hand: {}
steps:
  - drift:
      parts:
        - branches
  - agent:
      role: builder
      prompt: section:rebase-branch
      output: change
      timeBox: 30
---

Run-volume cut 9: ignores Upkeep's own rebase push echoes (via the gate's `madeBy` refusal) and pushes by `github-actions[bot]`. Child branches wait while their parent is behind; stuck branches wait 24 hours between attempts. After the agent rebases, Upkeep compares the branch's commits before and after (`git range-diff`). A **clean** rebase (the branch sits on the parent's tip, every replayed commit has the patch it had, none added or dropped, nothing uncommitted) is pushed over the tip read with no review. Any other rebase that git can account for in full (**sound**: on the parent's tip, no merges, nothing tracked dirty) goes to the same caller-change review as any change (`reviewAndRework`), given the range-diff of what changed, the conflicts and how they were resolved, the agent's summary and the result of the repository's `mise run check` on the rebase. It lands with the lease when the review has no open points and the check ran and passed; it is held when the review has open points, the check failed, didn't run or the repository has no check, or git can't account for the rebase (a rebase that isn't sound is never landed unasked). If the review itself can't run, it is held the old way. A question the reviewer asks instead of judging is an open point, whatever its verdict says, so it never lets a change land. Either landing writes a notable Log row naming the branch, the old and new parent tips, the old tip of the branch, the commits picked up (a count, with the newest named) and the pushed commit; its detail pane has an **Undo**, which force-pushes the old tip back leased on the pushed tip, and refuses when the branch has moved since. The Undo is a hand firing of the drift automation carrying `{ undo: { branch, parent, oldTip, newTip } }` in `bindings.payload`, which the drift step only honours when the firing is a ByHand one by the dashboard or the CLI and names one repository in its bindings (a session's or an event's firing, or one without a repository, writes a warn Log row and does nothing, and never falls back to every tracked repository); it reads the parent's tip before pushing and refuses, pushing nothing, when it can't; the drift step handles it before looking for anything, and afterwards records `undone: { parentTip }` on that branch's state (`branch/<repo>`), so drift leaves the branch alone until the parent's tip differs from that one. The Log row of the undo ("Undone. Drift leaves this branch alone until <parent> moves again.") has an **Unpark**, a firing carrying `{ unpark: { branch, parent } }`, which clears it. The held review starts with one plain sentence on why it is held, then the review's points, then the range-diff of only the changed commits: the commits picked up fold into a count ("Caught up with 501 commits from <parent>", the newest named), and the dropped ones are told by kind (already upstream by patch-id, the bot's regenerate commits, or other), only the other ones listed.

One run at a time for a repository: `coalesce: repo` merges a firing only into a run still waiting, so a firing that arrives while a run is working queues its own, and `claim` (`s7.md`) leaves it in the queue until the run working on that repository has ended, on any machine (a run with no repository, which sweeps every one, waits for every working run, and every one waits for it). That covers every branch of the repository, so two runs never rebase one branch at once, and the one that waited starts from what the first left. A lease refusal because the branch moved isn't a failure (`branchMoved` in `drift/Problem.ts`): it happens when a person pushes the branch by hand during a run too. The run fetches and looks again (`agents/run/Moved.ts`). When the branch now has the parent's tip the rebase went onto, which is what another run's push does, it finishes with outcome `nothing` and a quiet Log note, and no failure. Otherwise it redoes the rebase once from the branch's new tip, and pushes that, leased on the new tip, when the rebase is clean; when it conflicts, isn't clean, the branch moves again or is gone, it gives up with the same quiet note, and the next firing picks the branch up from where it is. A refusal that isn't a moved branch (a protected branch, a denied push) is still a failure.

## Prompt: rebase-branch

The `drift` step found a follower branch declared in `.dot-branch.yml` whose parent branch has moved ahead.

You are checked out on the follower branch named in the findings (`data.ref`). Rebase it cleanly onto `data.parent`, preserving every branch-specific commit and resolving conflicts without dropping intentional overrides. Run the repository's checks on the rebased branch before finishing. Do not push (Upkeep performs the leased force push). If a conflict cannot be resolved safely without guessing intent, abort the rebase and return `result: "needs-you"` with a clear question and recommendation.
```

### 11. `automations/notifications.md`

```markdown
---
id: notifications
title: Notifications
description: Dismiss merged dependency pull request notifications and bot-only threads, and mark merged pull requests read
coordinator: general
enabled: true
when: work-time
coalesce: none
triggers:
  - schedule:
      cron: "0 * * * *"
  - by-hand: {}
steps:
  - notifications: {}
---

Script only. Runs hourly in work time (run-volume cut 5) as the owner's GitHub login. Logs merged pull requests to their owning coordinator's log; never posts to the Inbox.
```

### 12. `automations/activity.md`

```markdown
---
id: activity
title: GitHub activity
description: Record repository commits, assignments and review requests into each coordinator's log and refresh Attention
coordinator: general
enabled: true
when: work-time
coalesce: repo
triggers:
  - schedule:
      cron: "30 * * * *"
  - github:
      event: push
  - by-hand: {}
steps:
  - activity: {}
---

Script only. Folds `watch`, `timeline` and `attention`. Skips commits carrying an `Upkeep-Run` trailer and refuses own-push echoes (run-volume cut 2); polling runs hourly in work time (run-volume cut 5).
```

### 13. `automations/skill-consumers.md`

```markdown
---
id: skill-consumers
title: Skill consumers
description: Sync shared skills from timmo001/skills to consumer repositories when skills change
coordinator: upkeep
enabled: true
when: work-time
coalesce: repo
triggers:
  - github:
      event: push
      repos:
        - timmo001/skills
  - by-hand: {}
steps:
  - skills:
      mode: consumers
---

Script only. Events only with no schedule (run-volume cut 10, `spec/s6.md`).
```

### 14. `automations/skill-updates.md`

```markdown
---
id: skill-updates
title: Skill updates
description: Check upstream skill sources, apply clean imports and review skill changes needing judgement
coordinator: upkeep
enabled: true
when: work-time
coalesce: repo
triggers:
  - schedule:
      cron: "40 */3 * * *"
  - by-hand: {}
steps:
  - skills:
      repo: timmo001/skills
      mode: changes
  - agent:
      role: builder
      prompt: section:review-skill
      output: change
      repo: timmo001/skills
      timeBox: 30
---

Clean upstream imports are applied and validated by script. Skills flagged for review reach `review-skill` and are held for approval after review (the skills repository is review-first).

## Prompt: review-skill

The `skills` step found upstream skill updates or tool release changes in `timmo001/skills` that need review before applying.

Review each finding carefully against the repository's skill conventions, apply only changes that improve or keep the skill accurate, rebuild the catalogue and run `mise run validate`. Do not push. If an upstream change conflicts with local conventions or needs a choice, return `result: "needs-you"` with a question and recommendation.
```

### 15. `automations/shepherd.md`

```markdown
---
id: shepherd
title: Shepherd
description: Watch opted-in pull requests on GitHub events and fix trusted review feedback, checks and conflicts
coordinator: by-repo
enabled: true
when: work-time
coalesce: repo
triggers:
  - github:
      event: pull_request
      actions:
        - opened
        - synchronize
        - reopened
        - ready_for_review
        - edited
  - github:
      event: pull_request_review
      actions:
        - submitted
        - edited
  - github:
      event: pull_request_review_comment
      actions:
        - created
        - edited
  - github:
      event: issue_comment
      actions:
        - created
        - edited
  - github:
      event: check_suite
      actions:
        - completed
      conclusions:
        - failure
        - timed_out
        - action_required
  - github:
      event: workflow_run
      actions:
        - completed
      conclusions:
        - failure
        - timed_out
        - startup_failure
  - by-hand: {}
steps:
  - shepherd:
      mode: watch
  - shepherd:
      mode: fix
---

Event-driven half of Shepherd (run-volume cut 4). Acts only on pull requests explicitly handed to Shepherd (`github.shepherdAdd`). No schedule here; the hourly sweep is `shepherd-sweep`.
```

### 16. `automations/shepherd-sweep.md`

```markdown
---
id: shepherd-sweep
title: Shepherd sweep
description: Hourly sweep of watched pull requests to catch missed events, resume off-hours PRs and drop merged ones; outside work time only for those set to any hours
coordinator: upkeep
enabled: true
when: any-time
coalesce: repo
triggers:
  - schedule:
      cron: "5 * * * *"
  - by-hand: {}
steps:
  - shepherd:
      mode: sweep
  - shepherd:
      mode: fix
---

Replaces the legacy `*/5` Shepherd schedule (run-volume cut 4). Runs hourly, and queues nothing while disabled. Outside work time the server drops the scheduled firing unless a pull request is set to `hours: any`, and the sweep reads only those.
```

### 17. `automations/review.md`

```markdown
---
id: review
title: Code review
description: On-demand code review of a pull request, branch or commit range, reporting findings to the coordinator without posting to GitHub
coordinator: by-repo
enabled: true
when: any-time
coalesce: none
triggers:
  - by-hand: {}
steps:
  - review:
      timeBox: 15
---

Bugbot's replacement (`spec/decisions.md`, Automations). `repo` and `target` (`{ pr }`, `{ branch }` or `{ from, to }`) bind from by-hand input. `review` has its own script check (empty ranges start no agent). Nothing is posted to GitHub without explicit consent.
```

### 18. `automations/wiki-filing.md`

```markdown
---
id: wiki-filing
title: Wiki filing
description: Land queued wiki proposals in batches with server-side backoff on failure
coordinator: upkeep
enabled: true
when: any-time
coalesce: none
triggers:
  - schedule:
      cron: "10 * * * *"
  - upkeep:
      event: wiki.proposed
  - by-hand: {}
steps:
  - wiki-filing:
      batch: 10
---

Script only. Run-volume cut 6: hourly backstop schedule (down from `*/30`), never requeues itself on failure, backed off exponentially by the gate up to 1 hour and capped at 12 runs per hour.
```

### 19. `automations/wiki-check.md`

```markdown
---
id: wiki-check
title: Wiki check
description: Verify stale wiki entries against the real world and flag work in progress with no activity for 14 days
coordinator: upkeep
enabled: true
when: work-time
coalesce: none
triggers:
  - schedule:
      cron: "0 10 * * 1-5"
  - by-hand: {}
steps:
  - wiki-check: {}
---

Script check selects up to 10 pages unverified for over 30 days plus stale in-progress work, and starts a `researcher` session inside the step only when something is found. Fixes land automatically; contradicted marked decisions are held in batches.
```

### 20. `automations/model-check.md`

```markdown
---
id: model-check
title: Model check
description: Check configured model profiles against served models daily, read public model rankings weekly for Settings > Models, and produce a monthly research sheet
coordinator: upkeep
enabled: true
when: work-time
coalesce: none
triggers:
  - schedule:
      cron: "0 9 * * *"
  - by-hand: {}
steps:
  - model-check: {}
  - agent:
      role: researcher
      prompt: section:model-check
      output: findings
      timeBox: 45
---

No model picks another model (`spec/decisions.md`, Models). A model in a profile that is retired or no longer served is held at once by script, and so is a place that contradicts a profile; new served models wait 14 days before reaching `candidate-ready`. The step also reads FrontierCode, LiveBench and Arena weekly and writes what they say per role to Settings > Models > Recommended, with coding ordered by FrontierCode; that is read-only, and only the user's Apply puts a model into a list.

## Prompt: model-check

The `model-check` step flagged served model changes, candidate models that have passed the 14-day window, missing models, or the monthly review pass. It has already read the public rankings (FrontierCode, which orders coding, LiveBench and Arena) into Settings > Models > Recommended and filed them with the wiki's model-choices page, so don't repeat that; look beyond them.

Research real-world coding, review and reasoning performance for each finding against the current role table in `spec/models.md` and the wiki's model-choices page. Never switch a model or edit config. Return concise, evidence-backed findings. Raise a `question` with a recommendation only when a model in use is going away or a `candidate-ready` model clearly warrants updating a role's profile.
```

### 21. `automations/daily-summary.md`

```markdown
---
id: daily-summary
title: Daily summary
description: "Write the day before as release notes: changed behaviour first, fixes folded, what was asked for, and what waits"
coordinator: general
enabled: true
when: any-time
coalesce: none
triggers:
  - schedule:
      cron: "0 7 * * *"
  - by-hand: {}
steps:
  - daily-summary: {}
  - agent:
      role: builder
      prompt: section:write-summary
      output: report
      timeBox: 15
---

Runs at 07:00 daily and covers the day before (`when: any-time` so weekend runs are not deferred to Monday morning). `daily-summary` skips quiet days with no notable entries, answered decisions or pushes so no agent starts.

## Prompt: write-summary

Write the Daily summary as release notes for the day the findings name (`data.day`, the day before this run), using only the gathered findings. Leave out anything without a link or evidence in the findings. Title it `Daily summary: <that date>`, such as `Daily summary: 21 December 2026`.

Structure the report in this order:

1. Lead with a two-line overview. Keep everything before the folds under 400 words.
2. **Without your say-so** (`section: "unasked"`): put items that change behaviour (`kind: "behaviour"`) on top with links and screenshots where available. Put fixes and dependency patches (`kind: "fix"`, `kind: "patch"`) in one `<details>` fold, one line each.
3. **What you asked for** (`section: "asked"`): one short section per piece of work that moved that day (what was asked, what landed, current state, review verdict, screenshots where helpful). Behaviour changes first, fixes folded.
4. **Home Assistant catch-up**: if a `kind: "catch-up"` finding is present, include it as one folded `<details>` card linking to its report.
5. **Waiting on you**: counts and links to open held items and decisions. Do not re-ask questions here.
6. **Repeats** (`section: "repeats"`, `kind: "repeat"`): one line per automation and repository that failed more than once in the last 7 days, with the count, the latest failure and what the coordinator is doing about it. Leave the section out when there are none.

Include pictures from the findings where they help; never include videos unless explicitly requested. If the findings have `data.previous`, link back to the previous summary with it, using that address as given.
```

### 22. `automations/decision-check.md`

```markdown
---
id: decision-check
title: Decision check
description: Recap recent decisions and check for regressions, unapproved changes and lost decisions
coordinator: general
enabled: true
when: work-time
coalesce: none
triggers:
  - schedule:
      cron: "0 8 * * 1"
  - by-hand: {}
steps:
  - decision-check:
      range: week
  - agent:
      role: investigator
      prompt: section:check-decisions
      output: report
      timeBox: 30
---

Runs Mondays at 08:00 in work time and on demand (`spec/decisions.md`, Summaries and catch-ups). Read-only: never edits a decision.

## Prompt: check-decisions

The `decision-check` step gathered decisions answered in Held, marked wiki decisions updated in the range, and notable talk and work entries.

Produce a concise Decision check report covering:

1. **Recap**: every decision made in the range, with its link and coordinator.
2. **Lost decisions**: any decision answered in Held that never reached the wiki.
3. **Unapproved changes**: any decision entry modified without approval.
4. **Regressions**: check each relevant decision against current code and wiki state. Mark each as `holds`, `regressed` (citing the exact code or commit that diverges), or `cannot verify` (stating what could not be checked).
5. **Repeats** (`kind: "repeat"`): one line per automation and repository that failed more than once in the last 7 days, with the count and the latest failure. Leave the section out when there are none.

Never invent or apply a new decision. If a regression or conflict needs resolution, raise a clear `question` with a recommendation.
```

### 23. `automations/ha-frontend-hass-migration.md`

```markdown
---
id: ha-frontend-hass-migration
title: Home Assistant frontend hass migration
description: Track remaining files taking the hass object in home-assistant/frontend across releases
coordinator: home-assistant
enabled: true
when: work-time
coalesce: repo
triggers:
  - upkeep:
      event: release.found
      repos:
        - home-assistant/frontend
  - schedule:
      cron: "0 9 * * 1"
  - by-hand: {}
steps:
  - hass-scan:
      repo: home-assistant/frontend
---

Script only. Replaces the legacy `hass-removal` report. Scans each new `home-assistant/frontend` release, betas included, at its tag, with a weekly scan of the default branch as a backstop. Proposes updates to `repos/home-assistant/frontend/hass-migration` and emits a report per new ref.
```

### 24. `automations/ha-catch-up.md`

```markdown
---
id: ha-catch-up
title: Home Assistant catch-up
description: Summarise Home Assistant changes across tracked areas and codebases, frontend first
coordinator: home-assistant
enabled: false
when: work-time
coalesce: none
triggers:
  - schedule:
      cron: "0 8 * * 1-5"
  - by-hand: {}
steps:
  - catch-up:
      coordinator: home-assistant
  - agent:
      role: researcher
      prompt: section:ha-catch-up
      output: report
      timeBox: 45
---

Starts switched off (`spec/decisions.md`, Summaries and catch-ups) until `read:project` is added to the GitHub token and it is turned on. The script gate respects `runs.workTime()` (holding across leave) and starts the agent only when at least one `behaviour` or `assigned` item falls in the window.

## Prompt: ha-catch-up

Write the Home Assistant catch-up report from the gathered findings, grouped by area across codebases (Core, frontend, docs, bots and related repositories), with **frontend first**.

Order within each area:

1. Items assigned to or requesting review from him (`tag: "assigned"`).
2. New features, integrations, breaking changes and deprecations (`tag: "behaviour"`), including screenshots from `pictures` where available.
3. Fixes (`tag: "fix"`) folded in one `<details>` block per area, plus a count of skipped routine items.

If a `tag: "dabble"` finding is present (activity in an unfollowed area), include one short question asking whether to add that area to his interests or treat it as a one-off, with a recommendation.
```

### 24a. `automations/heal.md`

```markdown
---
id: heal
title: Heal
description: Settle a failed run by rule or send it to an investigator under the failed run's coordinator, and hold a failure only when nothing could fix it
coordinator: by-repo
enabled: true
when: any-time
coalesce: none
triggers:
  - upkeep:
      event: automation.failed
  - by-hand: {}
steps:
  - heal: {}
  - agent:
      role: investigator
      prompt: section:heal
      output: change
      timeBox: 30
---

The consumer of `automation.failed`, which Runs emits when a run fails, with the failed run, its automation, coordinator and failure text, and the firing that made it, so it can be replayed. Each run belongs to the coordinator `coordinators.route({ repo })` gives for the failed run's repository, and to the failed run's own coordinator when it has no repository. `coalesce: none` keeps each failure its own run.

`heal` classifies the failure text (`@upkeep/api/runs/heal`) and decides, in order:

1. A lost lease or a rate limit is retried once: the firing is replayed through the gate, and the firing is marked so a second failure isn't retried. A by-hand run has no firing to replay.
2. A rate limit after that gets a Log note and waits for the automation's next firing, which comes after GitHub's limit resets. Only once rate limits have stopped three of its firings in a row, with no clean run of the automation between them, over 75 minutes or more, so the limit outlasted a reset, does it go on to the rules below. However far apart the firings are, they stay in the streak until a clean run; with no clean run Upkeep still keeps (7 days), only the last 7 days' firings count. Each by-hand run counts as a firing of its own.
3. A missing token, permission or tool parks the repository for the failed automation for 24 hours (nothing is parked for a run with no repository) and holds a `failure` on the coordinator naming what's missing. If a failure for the same automation, repository and cause is still open, the Log notes it again and nothing new is held. An empty list of followed repositories isn't held: the coordinator that has `timmo001/upkeep` in its remit is woken about it, once however many automations fail, and it's held this way only when no coordinator has it.
4. Any other failure for the same automation, repository and cause that is already open gets a Log note and no investigator.
5. One an investigator was already sent since it happened, whether it's still running or has finished, gets a Log note as in hand and no second investigator.
6. One with no repository is held as a `failure` on the coordinator with its cause: an investigator could only end with `needs-you`, as its prompt says, and its change step needs a checkout.
7. Anything else goes to the `agent` step as a finding.

A heal never triggers a heal: Runs doesn't emit `automation.failed` for a run fired by it, and `heal` itself leaves such a firing and a trial's alone. A question the investigator asks is held as a `failure`, not a decision.

## Prompt: heal

A run failed, and the rules couldn't settle why. The finding says which automation, which run, the coordinator it belongs to, the failure text and the repository, if there is one.

Find the cause: read the run's log with `upkeep log read` filtered to that run, and the repository's code that the failure points to. If the cause is obvious and the fix belongs in this repository, make the fix, run the repository's checks and commit. Upkeep pushes it in a push-first repository and holds it for him to review otherwise.

If you can't fix it, the fix isn't this repository's, or it needs a decision, change nothing and end with `result: "needs-you"` and a question that names the cause and recommends a fix. When the finding has no repository, always do that: there is nothing to change here.
```

### 24b. `automations/review-settle.md`

```markdown
---
id: review-settle
title: Review settle
description: Land, send back or drop a code or skill review once it's answered
coordinator: by-repo
enabled: true
when: any-time
coalesce: none
triggers:
  - upkeep:
      event: review.answered
steps:
  - review-settle: {}
---

Runs queues this itself when a `review` item that carries a change (`held.detail`) is answered, with the item in the firing's `payload.held` and its repository, so the run belongs to the repository's coordinator. Shepherd's held fixes are left to Shepherd's own loop. `coalesce: none` keeps each answer its own run.

- **Approve & push** applies the stored patch with `git am --3way` onto a fresh checkout of the branch it was made for (the kept worktree's own commits when the stored patch was cut to the cap), runs the item's `validateCmd` (else `mise run check` when the repository has it, else nothing; the Log says which), and pushes under the repository's lock, pulling in whatever moved and trying again up to four times with a growing wait. Any failure holds the review again with the error. The Log names the pushed commit and the worktree is released. A change a patch can't carry, a rebase (the kept worktree's tip doesn't hold the commit the change was made on) or one holding a merge, or one that says `rebased`, is never applied as a patch, and its Approve is placed on the builder's machine, as is any Approve of a change with a kept worktree: once the worktree's commits are checked to be the ones shown, its tip is pushed as it is, leased on the tip the change started from and forced only for a rebase, so a branch that moved since isn't overwritten. If that worktree is gone or has moved, or the branch has, the review is held again recommending Start fresh. A rebase review (`detail.rebase`) holds only the range-diff of what the rebase changed, which is why it always lands from the kept worktree. The server ends the builder's session as soon as the review is answered Drop or Start fresh; after Approve it stays, as a failed Approve is held again and may be resumed, and the server's sweep of idle sessions of finished runs ends it once nothing waits on it (Request changes is left to the run that resumes it), so the settle run never ends it. A session an open review is about is the one session of a finished run that stays; every other session of a run ends the moment the run finishes (s9.md, Finished sessions end).
- **Request changes** sends the note back to the builder: `revise-resume` resumes its session in the kept worktree, `revise-fresh` starts a new builder on a fresh checkout with the note, and the earlier change applied when a patch can carry it. A resumed builder is told why the change came back (the error a failed landing held it again with, and the reviewer's notes) as well as the note, so the recommended Request changes pressed with no note still says what to revise. It's prompted once per answer. Either holds the new change as a review, except when the resumed builder's turn leaves its worktree's commits as they were: it had nothing to change, so the settle ends `nothing` with its account, nothing is held again, and its session ends.
- **Drop** releases the kept worktree and changes nothing else.
```

---

## Built-in machine stage definitions

X1 instantiates one file per `(machine, stage)` pair configured for that machine in the private dotfiles overlay, replacing `<machine>` with the machine's `MachineId` and `<packages-repo>` with the packages repository slug and `<publish-workflow>` with the name of its workflow that publishes them. Run-volume cuts 7 and 8 reduce `repos`, `dotfiles` and `skills` to every 3 hours by day plus once at night, move `first-party` to publish events (coalesced while a run waits, with a daily safety net, and any time, so a push-first fix goes live overnight and at weekends), and keep the remaining 7 stages daily overnight.

### 25. `automations/machine-<machine>-first-party.md`

```markdown
---
id: machine-<machine>-first-party
title: "Machine <machine>: first-party"
description: Upgrade first-party packages on <machine> after publishes, any time, with a daily safety net
coordinator: machines
enabled: true
when: any-time
coalesce: repo
machine: <machine>
triggers:
  - github:
      event: workflow_run
      actions:
        - completed
      conclusions:
        - success
      repos:
        - <packages-repo>
      workflow: <publish-workflow>
      defaultBranch: true
  - schedule:
      cron: "35 8 * * *"
  - by-hand: {}
steps:
  - machine-stages:
      stage: first-party
      machine: <machine>
---

Run-volume cuts 7 and 8, changed: `any-time`, not `work-time`, because Upkeep is push-first and a pushed fix is only live once this stage has upgraded the machine, so a publish on an evening or weekend mustn't wait for Monday. Every other stage keeps its own `when`. Instantiated only for machines that run the `first-party` stage. Fires when `<packages-repo>`'s publish workflow succeeds on its default branch, coalesced per repository while a run waits, with a daily safety net. The stage upgrades the package its own worker runs from, and the package's install script (and `systemctl reload`) sends that worker a SIGHUP, which drains it (`w1.md`): the run finishes and reports `succeeded` first, then the worker restarts on the new binary. A run that's deferred (backoff, or a definition still on `work-time`) leaves one note on `machines` saying when, and a held `failure` when it waits more than 2 hours (`s7.md`). A builder on the machine can start it by hand (`runs.queue` with its worker token, `s7.md`), and that run stands in for the publish it follows: a publish arriving while it waits merges into it. Its gate never holds it back for queueing often (`s7.md`: the 12-an-hour cap leaves it out), so a busy hour of pushes can't leave a fix off the machine.
```

### 26. `automations/machine-<machine>-repos.md`

```markdown
---
id: machine-<machine>-repos
title: "Machine <machine>: repos"
description: Fast-forward tracked local repositories on <machine>
coordinator: machines
enabled: true
when: any-time
coalesce: none
machine: <machine>
triggers:
  - schedule:
      cron: "20 3,7,10,13,16,19 * * *"
  - by-hand: {}
steps:
  - machine-stages:
      stage: repos
      machine: <machine>
---

Run-volume cut 7: every 3 hours during the day plus once at night (6 runs/day).
```

### 27. `automations/machine-<machine>-dotfiles.md`

```markdown
---
id: machine-<machine>-dotfiles
title: "Machine <machine>: dotfiles"
description: Pull and stow dotfiles updates on <machine>
coordinator: machines
enabled: true
when: any-time
coalesce: none
machine: <machine>
triggers:
  - schedule:
      cron: "5 3,7,10,13,16,19 * * *"
  - by-hand: {}
steps:
  - machine-stages:
      stage: dotfiles
      machine: <machine>
---

Run-volume cut 7: every 3 hours during the day plus once at night (6 runs/day).
```

### 28. `automations/machine-<machine>-skills.md`

```markdown
---
id: machine-<machine>-skills
title: "Machine <machine>: skills"
description: Update shared agent skills on <machine>
coordinator: machines
enabled: true
when: any-time
coalesce: none
machine: <machine>
triggers:
  - schedule:
      cron: "50 3,7,10,13,16,19 * * *"
  - by-hand: {}
steps:
  - machine-stages:
      stage: skills
      machine: <machine>
---

Run-volume cut 7: every 3 hours during the day plus once at night (6 runs/day). Automatically runs the `agents` stage follow-up when skills or agent plugins change (`spec/w9.md`).
```

### 29. `automations/machine-<machine>-tools.md`

```markdown
---
id: machine-<machine>-tools
title: "Machine <machine>: tools"
description: Upgrade mise-managed tools on <machine> overnight
coordinator: machines
enabled: true
when: overnight
coalesce: none
machine: <machine>
triggers:
  - schedule:
      cron: "10 5 * * *"
  - by-hand: {}
steps:
  - machine-stages:
      stage: tools
      machine: <machine>
---

Daily overnight stage on `<machine>`.
```

### 30. `automations/machine-<machine>-plugins.md`

```markdown
---
id: machine-<machine>-plugins
title: "Machine <machine>: plugins"
description: Upgrade editor and shell plugins on <machine> overnight
coordinator: machines
enabled: true
when: overnight
coalesce: none
machine: <machine>
triggers:
  - schedule:
      cron: "20 5 * * *"
  - by-hand: {}
steps:
  - machine-stages:
      stage: plugins
      machine: <machine>
---

Daily overnight stage on `<machine>`.
```

### 31. `automations/machine-<machine>-containers.md`

```markdown
---
id: machine-<machine>-containers
title: "Machine <machine>: containers"
description: Update container images on <machine> overnight
coordinator: machines
enabled: true
when: overnight
coalesce: none
machine: <machine>
triggers:
  - schedule:
      cron: "0 2 * * *"
  - by-hand: {}
steps:
  - machine-stages:
      stage: containers
      machine: <machine>
---

Daily overnight stage on `<machine>`.
```

### 32. `automations/machine-<machine>-gh.md`

```markdown
---
id: machine-<machine>-gh
title: "Machine <machine>: gh"
description: Upgrade GitHub CLI extensions on <machine> overnight
coordinator: machines
enabled: true
when: overnight
coalesce: none
machine: <machine>
triggers:
  - schedule:
      cron: "10 2 * * *"
  - by-hand: {}
steps:
  - machine-stages:
      stage: gh
      machine: <machine>
---

Daily overnight stage on `<machine>`.
```

### 33. `automations/machine-<machine>-packages.md`

```markdown
---
id: machine-<machine>-packages
title: "Machine <machine>: packages"
description: Upgrade system packages on <machine> overnight
coordinator: machines
enabled: true
when: overnight
coalesce: none
machine: <machine>
triggers:
  - schedule:
      cron: "20 2 * * *"
  - by-hand: {}
steps:
  - machine-stages:
      stage: packages
      machine: <machine>
---

Daily overnight stage on `<machine>`.
```

### 34. `automations/machine-<machine>-system.md`

```markdown
---
id: machine-<machine>-system
title: "Machine <machine>: system"
description: Run system maintenance updates on <machine> overnight
coordinator: machines
enabled: true
when: overnight
coalesce: none
machine: <machine>
triggers:
  - schedule:
      cron: "30 2 * * *"
  - by-hand: {}
steps:
  - machine-stages:
      stage: system
      machine: <machine>
---

Daily overnight stage on `<machine>`.
```

### 35. `automations/machine-<machine>-clean.md`

```markdown
---
id: machine-<machine>-clean
title: "Machine <machine>: clean"
description: Clean package caches and temporary artefacts on <machine> overnight
coordinator: machines
enabled: true
when: overnight
coalesce: none
machine: <machine>
triggers:
  - schedule:
      cron: "40 2 * * *"
  - by-hand: {}
steps:
  - machine-stages:
      stage: clean
      machine: <machine>
---

Daily overnight stage on `<machine>`.
```

---

## Switched-off suggested definitions

These four land with `enabled: false` and `source: suggested` (`spec/decisions.md`, Automations). Each starts with its own script check, so turning one on starts an agent only when the check finds something.

### S1. `automations/post-merge-bug-sweep.md`

```markdown
---
id: post-merge-bug-sweep
title: Post-merge bug sweep
description: Inspect new non-bot default-branch commits for critical correctness bugs, replacing the weekly bug finders once retired
coordinator: by-repo
enabled: false
source: suggested
when: work-time
coalesce: repo
triggers:
  - github:
      event: push
      defaultBranch: true
      ignoreActors:
        - renovate[bot]
        - dependabot[bot]
        - github-actions[bot]
  - by-hand: {}
steps:
  - commits-since: {}
  - agent:
      role: investigator
      prompt: section:bug-sweep
      output: change
      timeBox: 30
---

`commits-since` finds the commits pushed to the repository's default branch since the last sweep, leaving out bots' commits, Upkeep's own and docs- or lockfile-only changes, so the agent starts only when people changed code. Each run belongs to the repository's coordinator.

## Prompt: bug-sweep

Inspect the non-bot commits listed in the findings for critical correctness bugs that escaped review: data loss, crashes, security holes, auth or permission bypasses, write-losing races, infinite loops, resource leaks or silent data truncation.

Trace full call paths and verify a concrete trigger scenario. Ignore style issues, low-severity edge cases and speculative concerns. If a real critical bug is found, implement a minimal fix with a regression test and run the repository's checks. Do not push. If no critical bug is found, return `result: "nothing"`.
```

### S2. `automations/triage-to-fix.md`

```markdown
---
id: triage-to-fix
title: Triage to fix proposal
description: Investigate Triage issues worth fixing, new, regressed or ongoing with many events, under the coordinator that owns each, and hold a minimal fix proposal
coordinator: by-repo
enabled: false
source: suggested
when: work-time
coalesce: none
triggers:
  - schedule:
      cron: "0 * * * *"
  - upkeep:
      event: triage.found
  - by-hand: {}
steps:
  - triage: {}
  - agent:
      role: investigator
      prompt: section:triage-fix
      output: change
      timeBox: 30
---

Two kinds of run share the definition, told apart by what fired them. The hourly one (and by hand, and Try it) is only a script check: `triage` reads Triage's new, regressed and ongoing issues and picks those worth a fix, that is, not labelled `noise`, and either labelled `worth` by hand or scored by Triage's own decision at 0.8 or more (the bar its own suggestions use; an issue Triage hasn't scored yet waits for its score). New and regressed issues are picked as they come; ongoing ones only on a daily sweep, and only with 50 or more events. An issue already passed on is left out unless it regressed after, and so is one whose fix is being worked (a run of this automation is open) or held (an open item about that run), so each issue has one open fix. Issues of one cause (the same program or unit and the same message once ids, ports, addresses and numbers are normalised, such as a proxy refusing connections, one fingerprint per request) count as one: the newest is picked, carrying the others, and a cause with a fix open waits. At most 5 are picked a run.

Each pick is placed and routed through `coordinators.route`: the followed repository (or one a coordinator's remit names) its unit or program is named after, else the Upkeep machine the host it happened on is (Triage's `station` is the machine whose id ends `-station`, and the worker config's `triage.hosts` names the rest), else a topic of the host's own name (`home-assistant` is `home assistant`, held by the Home Assistant coordinator), else the `host issues` topic, which Machines holds. It is sent on as one `triage.found` event, which fires the definition again as a run of that coordinator (`by-repo`, routed by the event's repository, and by the `machine` and `topic` of its `payload.route` when there is none). That run's `triage` check reads the issue from the event and the agent starts only for it. Under Try it, nothing is sent or remembered: the run log and summary say where each would go.

## Prompt: triage-fix

Investigate the Triage issue in the findings: its title, state, hosts and event count are in the finding, and its page is the `url`. Read its events and notes, match it to the repository and code that own it (or, for a problem on a host, to the service or configuration behind it), and confirm the root cause.

Add a note to the Triage issue saying what you found and that a fix is in progress, with the Triage tools or `triage note <id> "<note>"`.

Implement a minimal, verified fix for a root cause that is clear, and run the repository's checks. Do not push. Do not resolve the Triage issue yourself: once the fix is in place, follow the `triage-resolve` skill, which confirms each host and asks before resolving, with a note saying what fixed it and where. If the issue cannot be fixed safely without a decision, belongs to an upstream package, or needs hands (a full disk, a missing token), stop with `result: "needs-you"` and a clear explanation and recommendation.
```

### S3. `automations/kestrel-health.md`

```markdown
---
id: kestrel-health
title: Kestrel health
description: Check Kestrel camera sources, clocks, storage and recording gaps if Kestrel's own alerts do not reach you
coordinator: kestrel
enabled: false
source: suggested
when: any-time
coalesce: none
triggers:
  - schedule:
      cron: "0 */2 * * *"
  - by-hand: {}
steps:
  - kestrel-health: {}
  - agent:
      role: investigator
      prompt: section:kestrel-health
      output: report
      timeBox: 15
---

Check first whether Kestrel's own alerts already reach you; if they do, drop this definition (`spec/decisions.md`, Automations). `kestrel-health` checks Kestrel's status against its thresholds and reports each problem once until it clears.

## Prompt: kestrel-health

The `kestrel-health` check detected a disconnected camera source, clock skew, storage pressure or a recording gap.

Explain what failed, when it started, what footage or cameras are affected, and the likely cause from the status payload and recent logs. Recommend the concrete recovery step. Do not restart services or modify configuration.
```

### S4. `automations/docs-drift.md`

```markdown
---
id: docs-drift
title: Docs drift
description: Detect documentation drift when code changes touch CLI flags, schemas or exported APIs and hold updates
coordinator: general
enabled: false
source: suggested
when: work-time
coalesce: repo
triggers:
  - schedule:
      cron: "0 9 * * 1"
  - by-hand: {}
steps:
  - commits-since:
      paths:
        - "**/cli/**"
        - "**/cli.ts"
        - "**/Schema.ts"
        - "**/*.schema.json"
        - "**/index.ts"
  - agent:
      role: builder
      prompt: section:docs-drift
      output: change
      timeBox: 30
---

`commits-since` sweeps every tracked repository for commits since the last run that touch CLI code, schemas or exported entry points, so the agent starts only where something a reader relies on may have changed.

## Prompt: docs-drift

Review the code changes listed in the findings against this repository's documentation (README, docs site, reference pages and generated docs).

Update outdated flags, schemas, examples and behaviour descriptions using the repository's documentation conventions, and run any docs check or build task. Keep edits strictly scoped to what drifted. Do not push. If no documentation actually drifted, return `result: "nothing"`.
```

---

## Open points

Cross-checking the definitions against `packages/api/src/automations/Schema.ts`, `packages/api/src/steps.ts` and the part specs leaves these for the parts that own them:

1. **`section:<name>` in `agent.prompts`:** S6 replaces `section:<name>` only in `agent.prompt`, not in the values of `agent.prompts`. The definitions above use `agent.prompt` alone; S6 should resolve `agent.prompts` values the same way.
2. **`wiki.proposed` isn't emitted:** S10 never calls `runs.emit({ event: "wiki.proposed" })`. `wiki-filing` works on its hourly schedule and by hand, and keeps the `upkeep` trigger so filing is immediate once S10 emits it.
3. **Settings times and definition crons:** the scheduler reads `Schedule` triggers from the definitions, not `Settings.decisionCheck.cron`, while the `daily-summary` and `decision-check` steps read only `Settings.*.enabled`. Changing the cron in Settings won't move the schedule unless Settings rewrites the definition or the scheduler reads that field.
4. **`shepherdAdd` queues every automation with a `shepherd` step:** with `shepherd` (`watch`, `fix`) and `shepherd-sweep` (`sweep`, `fix`) split, `github.shepherdAdd` queues both. S12 should queue only those whose `shepherd` step is `mode: watch`.
5. **`decision-check`'s `range` is fixed:** `range` isn't bindable, so a by-hand run uses the definition's `week` unless `range` becomes bindable or a daily definition is added.
6. **`bump` on followed releases:** `release.found` covers the tools a repository follows as well as its own releases. `bump` looks for consumers of the released package among tracked repositories, so a followed tool's release only bumps something when a tracked repository depends on it, which overlaps `deps`.
