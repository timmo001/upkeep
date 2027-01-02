---
title: Automations
description: How an automation is written, how the gate decides whether a firing becomes a run, how Try it works, and every step an automation can run.
---

An **automation** is a definition: when it fires and the steps it runs. A
**run** is one firing of it. A **step** is a script check, then an agent only
for what the check found, so a quiet repository costs no model.

## The definition

Each automation is a file in the wiki, `automations/<id>.md`: YAML front matter
and free Markdown after it. The server reloads them every 10 minutes and
whenever one is saved from the dashboard. A file that doesn't parse is listed
with its issues and nothing of it runs.

```markdown
---
id: ci-red
title: CI went red
description: Look into a failed workflow on the default branch
coordinator: by-repo
enabled: true
triggers:
  - github:
      event: workflow_run
      actions:
        - completed
      conclusions:
        - failure
      defaultBranch: true
when: any-time
coalesce: head-sha
steps:
  - ci:
  - agent:
      role: investigator
      prompt: section:fix
      output: change
---

## Prompt: fix

Find why the workflow failed and fix it in the checkout.
```

| Key           | Is                                                                                           |
| ------------- | -------------------------------------------------------------------------------------------- |
| `id`          | Must match the file's name                                                                   |
| `title`       | A name for the dashboard                                                                     |
| `description` | One line on what it does                                                                     |
| `coordinator` | The coordinator its runs belong to, or `by-repo` to route each run by its repository         |
| `enabled`     | Whether the definition asks to be on. Once someone switches it in the dashboard, that wins   |
| `triggers`    | What fires it. See below                                                                     |
| `when`        | When a run may start: `work-time`, `any-time` or `overnight`, asked again when it's claimed  |
| `coalesce`    | How a burst folds into one run: `none`, `head-sha`, `release-burst` or `repo`                |
| `steps`       | The steps, in order. The first is always a script check                                      |
| `machine`     | Optional. Runs only on this machine, such as a machine's own update stages                   |
| `source`      | Optional. Where the definition came from. An imported one lands switched off, in plain sight |

Scheduled runs still waiting that would do the same work always fold into one, whatever `coalesce` says.

A push that fires an automation with a `deps` step is treated apart. One that
changed no manifest, lock file or updater config fires nothing. Otherwise the
repository's run waits until it has had no push for an hour, each push starting
the hour again, though never past three hours after the first push it waits for,
and a scheduled sweep of every repository takes its place.

### Triggers

Each trigger is a map with one key. An automation may have several.

| Trigger    | Takes                                                                                                                                                                                                                                                                        |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schedule` | `cron`: a five-field cron expression, in the server's zone                                                                                                                                                                                                                   |
| `github`   | `event`, and optionally `actions`, `repos`, `conclusions` and `workflow` (for `workflow_run` and `check_suite`), `actors`, `ignoreActors`, `defaultBranch` (only events on the default branch) and `onlyIf: open-failure` (only while the repository has an open CI failure) |
| `upkeep`   | `event`, and optionally `repos`. An event another step raised, such as `release.found`                                                                                                                                                                                       |
| `by-hand`  | Nothing. It lets someone run it from the dashboard, the CLI or a session                                                                                                                                                                                                     |

A schedule that was missed, because the server was down, fires once on
catching up, and a firing more than 7 days old is let go. An automation that is
off has no schedule at all: nothing catches up when it's switched on.

### Steps

Each step is a map with one key, the step id, and its input. Leave out a field a
firing supplies (the repository, the commit, the package and version, the pull
request) and the run fills it in when it's queued. A step still missing a field
after that is refused as `unbound`, so a step never runs on a half-filled
input. For the same reason the definition is rejected when only schedules fire
it and a step needs a field a schedule can't supply.

An `agent` step takes the role, the output contract and a prompt. Write a
prompt inline, or as `section:<name>` to use the `## Prompt: <name>` section of
the file's body. `prompts` gives a prompt for each kind of finding, and findings
of a kind it doesn't name get `prompt`.

## The gate

Every way of starting a run goes through the one gate: an event, a schedule,
another step, a session, the dashboard or the CLI. By hand included, so off
means off on every path. The gate decides, in order:

1. **Off**: a switched-off automation is refused.
2. **Parked**: a repository, or one automation on it, that a step parked after
   a failure is refused until it's unparked or its time ends.
3. **Own push**: a push that Upkeep's own run made, found by its `Upkeep-Run`
   trailer, never queues a run, so an automation doesn't answer its own work.
4. **By hand and Try it are queued**, never merged, deferred or backed off,
   since someone is there.
5. **Merged**: a firing that shares its coalescing key with a run that hasn't
   started folds into it, before any deferring, so a night of events makes one
   deferred run. `head-sha` folds by repository and commit, `repo` and
   `release-burst` by repository. A schedule names no repository, so `repo`
   folds its firings by the one repository the definition's steps name.
6. **Deferred by `when`**: `work-time` waits for work time, `overnight` waits
   until it isn't work time, and `any-time` never waits. Fixes may run
   overnight; reads and Shepherd wait for work time, except a pull request
   handed to Shepherd with hours `any`.
7. **Gathering**: a `release-burst` waits half an hour for more releases, and a
   newer one replaces the release the run carries, so a burst rolls out its
   newest release. A stable release beats a prerelease, and a release of another
   package never replaces it.
8. **Backoff**: an automation that keeps failing waits longer after each
   failure, from minutes up to an hour, and one that keeps firing is capped at a
   dozen queued runs an hour, except a machine's `first-party` update, which a
   pushed fix waits on, so it's never held back for firing often.
9. Otherwise the run is **queued**.

Whatever asked sees the gate's own answer: refused with its reason, deferred
until a time, merged into a run, or queued.

A run holds the definition and the steps as they were when it was queued, so a
change to the wiki file doesn't alter a run under way. A worker claims it, and
only a machine that can do every step takes it: a machine without an agent
runner never gets an agent step. A run's lease is renewed while it works, and a
lost lease requeues it once.

The claim asks `when` again, as the automation has it then. A run that missed
its window, say because its machine was off all night, waits for the next one
instead of starting, and runs doing the same work on the same machine fold into
one. Runs started by hand or tried aren't held.

### Run volume

The gate, the schedule and the triggers keep volume down as behaviour:

- Every run starts with its script check, and an agent starts only for what the
  check found. The run records whether it started one.
- A CI run is queued for a red workflow, or for a green one on a repository with
  an open failure, and folds a burst on one commit into one run.
- Dependency updates and release roll-outs wait for the night, and a burst of
  releases makes one roll-out for each consumer.
- Reads wait for work time, and Shepherd runs on events and an hourly sweep.
  Outside work time the sweep is queued only while a pull request is set to any
  hours.
- A failing automation backs off instead of looping.

## Who a commit names

An automatic commit has you as the author and the GitHub App's bot as co-author
(`Co-authored-by`). A change you approve in Decisions or
the Inbox names only you, while one an agent approves itself counts as
automatic. A commit anyone else wrote never gains the bot, and a plain rebase
keeps every commit's names as they were. If the App's name can't be read, the
push goes without it and the run log says so.

## The Daily summary

The small fixes and routine updates pushed since the last summary, as one Inbox
message at 07:00, by repository, with the code behind each line on an attached
page and a link to it on GitHub. Fixes are listed; dependency updates, other
upkeep and each bump across many repositories are folded. Merging or
rebasing a branch onto its base is never a fix: it says only that the branch was
brought up to date. Nothing pushed sends nothing, a day missed is covered by the
next, up to 7 days back, and a send the Inbox doesn't take is tried again. The
automation's own switch is the only one.

A run's pushes are recorded as they're made. A small fix from a session is added
with `upkeep summary add`, or the `upkeep_summary_add` tool. Commits nobody
recorded stay out, yours above all, as do those you approved.

A change to how something looks or works is never only in the summary: it's
shown first in a thread of its own, as a walkthrough, then recorded with
`visible` so its line is marked. A marked push is listed with the fixes, never
folded.

Reply on a summary's thread to change or undo something. An undo is a revert
commit, made and checked like any fix, by the coordinator that owns the
repository.

## Try it

**Try it** runs an automation as it would run, with every output held:
nothing is pushed, posted or commented. It goes through the gate like a run by
hand, so an off automation is refused. When it ends, its row in the Log says
every output it held, which step decided, and whether an agent started. In
the dashboard it's a button in [Automations](/dashboard#automations);
elsewhere it's `automations.tryIt`:

```bash
upkeep automations tryIt --json '{"automation":"ci-red","repo":"owner/repo"}'
```

`UPKEEP_HOLD=true` on the server holds every run's outputs the same way, for
trying out a whole system before trusting it. Held outputs wait in
[Decisions](/dashboard#decisions).

## The steps

Every step id and its input. A field marked _bound_ is filled from the firing
when the definition leaves it out. A step marked _agent_ may start a session
for what its check found.

| Step                  | Input                                                      | Does                                                                                                                                                                                                                   |
| --------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `noop`                | none                                                       | Finds nothing, so a run of it ends with no agent. `upkeep selftest` runs it                                                                                                                                            |
| `labels`              | `repo` (_bound_)                                           | Brings a repository's GitHub labels in line with the manifest the conventions print                                                                                                                                    |
| `wiki-filing`         | `batch`                                                    | Lands the queued wiki proposals, the oldest first up to the batch, as one commit. One that would now overturn a decision of yours waits for you                                                                        |
| `wiki-check` (agent)  | `coordinator`                                              | Verifies entries never verified or verified long ago, and notes work that has gone quiet. A wrong page gets a fix proposed                                                                                             |
| `decision-check`      | `range`: `day` or `week`                                   | Gathers the decisions you made in the range for a recap, to check against the code and wiki for a regression, and the week's repeated failures                                                                         |
| `machine-stages`      | `stage`, `machine`                                         | Runs one stage of a machine's own update command with no agent, so it keeps itself current                                                                                                                             |
| `hass-scan`           | `repo`, `sections`                                         | Scans the Home Assistant frontend for migration work and reports counts by release                                                                                                                                     |
| `releases`            | `repo`, `mode`: `released` or `unreleased`                 | `released` finds new releases of the repositories followed and the tools they pin, and raises `release.found`. `unreleased` finds a release that's due, and raises `release.due`. Neither calls a model                |
| `ci`                  | `repo` (_bound_), `sha` (_bound_), `workflow`              | Decides what a finished workflow run on the default branch means: red, green after red, or nothing. See [CI on the default branch](#ci-on-the-default-branch)                                                          |
| `notifications`       | none                                                       | Settles your GitHub notifications as you, never as the App: merged dependency updates are dismissed and merged pull requests marked read                                                                               |
| `activity`            | `coordinator`                                              | Logs what happened in each coordinator's repositories and refreshes the GitHub panel                                                                                                                                   |
| `daily-summary`       | none                                                       | Sends the small fixes and routine updates pushed since the last summary to the Inbox, with the code behind each line, and no agent. Sends nothing when nothing was pushed. See [The Daily summary](#the-daily-summary) |
| `catch-up`            | `coordinator`, `areas`                                     | Gathers what changed in the areas you follow since the last edition, and finds nothing on a quiet window                                                                                                               |
| `drift`               | `repo`, `parts`: any of `pins`, `sources`, `branches`      | Keeps a repository in step with what it follows: a tool pin past the tag last reviewed, a change in an outside source, a branch that fell behind another                                                               |
| `skills`              | `repo`, `mode`: `changes` or `consumers`                   | Keeps shared skills and the repositories that use them in step. `changes` lands clean imports, and `consumers` syncs the consumers                                                                                     |
| `model-check`         | none                                                       | Checks the models the profiles name against what's served, flags a contradiction, a retired model or a candidate, and reads public rankings weekly for Settings > Models > Recommended                                 |
| `commits-since`       | `repo`, `paths`, `ignoreActors`                            | Finds commits on the default branch by people since its cursor, leaving out docs- and lockfile-only changes                                                                                                            |
| `projects-candidates` | `owner` (required)                                         | Finds the owner's public repositories made or pushed since its cursor, for an agent to weigh against a project list                                                                                                    |
| `triage`              | `labels`                                                   | Finds new or regressed issues on the triage server with these labels (`worth` by default) and passes at most five on                                                                                                   |
| `kestrel-health`      | none                                                       | Reads Kestrel's sources, clocks, storage and recording gaps and reports problems past their thresholds                                                                                                                 |
| `deps`                | `repo`                                                     | Applies a repository's dependency updates by the policy its updater config sets, one group at a time, and keeps a failing group for an agent                                                                           |
| `alerts`              | `repo`                                                     | Finds open Dependabot alerts that have a fix. Without `repo`, raises `alerts.found` for each repository; with one, hands its alerts to an agent. Leaves out what waits or was tried                                    |
| `bump`                | `repo` (_bound_), `package` (_bound_), `version` (_bound_) | Rolls a release out to the repositories that use it: edits their pins, installs, checks and pushes                                                                                                                     |
| `sync`                | `repo` (_bound_)                                           | Keeps the copies apps take from Groundwork in step with it, carrying edits made in an app back                                                                                                                         |
| `stalled-updates`     | `repo`                                                     | Takes over dependency update pull requests whose checks finished and some failed, fixes them in one push and closes them. It comments where the update landed only if Upkeep's App is installed there                  |
| `shepherd` (agent)    | `repo`, `pr`, `mode`: `watch`, `fix` or `sweep`            | Looks after the pull requests handed to it, and only those. See [Shepherd](#shepherd)                                                                                                                                  |
| `review` (agent)      | `repo` (_bound_), `target` (_bound_), `timeBox`            | A reviewer agent reads a change and says what's wrong. It edits nothing and posts nothing to GitHub                                                                                                                    |
| `agent` (agent)       | `role`, `prompt`, `prompts`, `output`, `repo`, `timeBox`   | An agent session for what the step before found. No findings, no session. See [Agents](/agents)                                                                                                                        |

A step that sweeps the repositories Upkeep follows fails while the list in
Settings is empty, held as one failure for all of them. Saving Settings can't
empty a filled list.

`bump` and `stalled-updates` leave a repository where Renovate still runs, or
where its config can't be read for certain.

A repository with no check command isn't pushed to, unless the change is only
under `.github/` or its `checks` setting is `[]`; it is held for you once.

`review`'s `target` is a pull request (`pr`), a `branch`, or a range (`from`
and `to`). When the definition leaves it out, it comes from the firing's pull
request, else a range the event carries, else its branch. The reviewer gets a
checkout at the head, and a change with no commits finds nothing, so no agent
starts.

An `agent` step with the `change` output starts no session for a group whose
earlier review, about the same automation, step and repository, still waits in
Decisions: it ends with nothing and says which review it waits on.

`timeBox` is the minutes an agent may take. At expiry it gets one warning turn
and two more minutes before it's interrupted. A role has a default. Time spent
asking for a permission isn't counted.

A run's agent sessions end when the run finishes, with any result, and their
transcripts stay readable. A session a question or review is waiting on stays
until you answer it (see [Agents](/agents#when-a-session-ends)).

### CI on the default branch

The `ci` step judges each workflow as it finishes, without waiting for the
others on the commit. A failed one is reported at once; a passing one clears its
own open failure; a cancelled one isn't a failure.

There's one investigation for each commit. While it's open, because its run is
still going or its agent's review or question still waits, another workflow
failing on the same commit joins it: the agent is told, the Log says so and no
second agent starts. A failure after it's finished starts a new one.

### Shepherd

The `shepherd` step looks after the pull requests you hand it, and only those.
It fixes pull requests from your own forks, pushes to them with your own GitHub
login, and refuses anyone else's with the reason, even where maintainers may
push. Each pull request has a **setting** and **hours**. The setting is how much
Shepherd does without asking:

| Setting     | Does                                                                                                  |
| ----------- | ----------------------------------------------------------------------------------------------------- |
| `hands-off` | Pushes every kind of fix, bar one that should be separate                                             |
| `light`     | Pushes most fixes and points out those that change behaviour or logic                                 |
| `standard`  | The default. Pushes small, safe fixes, shows some, and holds the rest for you                         |
| `strict`    | Pushes only the safest fixes, such as tests and base merges, and holds almost everything else for you |

A pull request with no setting of its own takes its repository's, else
`standard`. Its hours are `work` unless it's set to `any`: a `work` one is read
and fixed only in work time.

The agent picks the row a fix lands in from a table of kinds of fix, and the
rules can only move it somewhere stricter: a fix of 60 or more lines, 3 or more
files, or one touching selectors, types, config or translation keys can't land
in a looser row. By the row's outcome a fix is **shipped** (pushed), **shown**
(pushed and pointed out), **asked** (held until you approve, in
[Decisions](/dashboard#decisions)) or left for a **follow-up**.

A held fix says why each change was made. The agent groups the files it changed
into chapters and marks the lines that answer each comment, failed check or
note of yours; Upkeep adds who asked, a short quote and the link. The same
notes show on the diff in the guided review and on the review's sheet in
Decisions. Upkeep checks every file and line against the real diff: a note that
doesn't fit moves to its file's text, and when the agent sends nothing usable
the review threads' own lines are marked. The review's message lists where each
comment landed, what was checked, why the fix waits and what Approve does,
including the exact text of every reply it posts to a bot and what people
raised, which is yours to answer. Sent back, the new fix explains the whole
change again and marks what changed after your feedback.

The three modes:

- `watch`, on a pull request, review or check event: reads the pull request,
  records what came in, and passes what trusted people and checks raised to a
  fix.
- `fix`: fixes it, code first and an agent for the rest, and lands each fix by
  the setting.
- `sweep`, hourly: catches up on every pull request, lets go of merged and
  closed ones, and resumes those held back outside work time. Outside work time
  it runs only while a pull request is set to any hours, and reads only those.
  It reads one in full only when something moved since the last read: a new
  commit, its checks, a review or comment, or a conflict with its base.

Shepherd has no schedule while it's off. Comments are acted on only from people
with write access, Copilot, and anyone named in the step's `trusted` setting in
the worker's config. Where GitHub refuses to say who has write access, as on
`home-assistant/core`, it acts on the repository's owner and collaborators, the
code owners of the files changed (`CODEOWNERS` as it is on the base branch) and
a member's review asking for changes, with its threads, until that member
approves or it's dismissed. Bots, the pull request's author and first-time
contributors never get in that way. When a trusted person comments or reviews,
the agent also sees what bots left open in threads, to read only.

Some repositories' bots turn a pull request back into a draft when a review asks
for changes. Once the fix is pushed, or needs no change, Shepherd marks it ready
for review again, as you, without waiting for checks, when all of these hold:

- a bot made it a draft straight after that review (a draft a person made is
  never touched)
- every thread resolve and reply it tried went through
- nothing from trusted people is still unanswered or waiting on you: a person's
  request the fix didn't do is still yours to answer
- it doesn't conflict with its base

Otherwise it stays a draft and the run log says why. It does this once for each
request for changes. A held fix's message and its Approve button say when
approving will also mark it ready.

#### It never replies to people

Shepherd fixes, pushes and resolves threads, but it never answers a person. That
has no setting, and approving a held fix doesn't change it. The one reply it
posts goes in a review thread that a bot started and where, read again just
before posting, only bots and you have said anything. It posts nothing when the
thread can't be read or has more comments than it read, and never answers a
plain comment or a review, a bot's included.

A thread someone has spoken in since the agent read it, a bot's or a person's,
is left open, on Approve too: the agent never saw what they said. It stays yours
to answer, so a bot's draft stays a draft.

When a fix lands on something a person raised, you get one Inbox message for it:
who asked, a short quote and a link, what was done or why not, and whether the
thread was resolved. Any answer is yours to write. It goes in a thread for the
pull request, named `Shepherd on <owner>/<repo>#<number>`, or for a held fix
you sent to the Inbox, in that thread. If the Inbox can't be reached, the links
go in the Log instead.

When you approve a held fix you sent to the Inbox, that thread hears what
happened: where it was pushed, what was resolved and replied to and what became
of a draft, or that nothing was pushed and why.

Every fix is committed in a checkout Upkeep made, with an `Upkeep-Run` trailer
on what it pushes. An automatic fix names the App's bot as co-author and a held
fix you approve names only you
([Who a commit names](#who-a-commit-names)), restacked commits included.
