---
title: Running it
description: Run the Upkeep server, add workers and admins, and start, list and follow runs from the CLI.
---

Everything is one `upkeep` binary. The server keeps the runs and their logs
and queues jobs on their schedule; workers take runs from it and do the work.

## Server

```bash
upkeep serve
```

It listens on `127.0.0.1:7272` by default. Set `UPKEEP_HOSTNAME` and
`UPKEEP_PORT`, or pass `--hostname` and `--port`, to change that, and put it
behind a reverse proxy for HTTPS.

| Setting                        | Use                                                                                                                                                                    |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UPKEEP_SERVER_DB`             | Where the SQLite database lives                                                                                                                                        |
| `UPKEEP_SERVER_ADMIN_TOKEN`    | An admin token of at least 32 characters, for the first admin commands                                                                                                 |
| `UPKEEP_PUBLIC_URL`            | The server's public address, which phone pairing codes carry so a scan finds it; or `--public-url`                                                                     |
| `UPKEEP_HEALS_PER_DAY`         | How many heals a job can have for each target in any 24 hours, 3 by default                                                                                            |
| `UPKEEP_KEEP_DAYS`             | How many days finished runs and their logs are kept, 30 by default                                                                                                     |
| `UPKEEP_KEEP_RUNS`             | How many of each job's latest finished runs are kept however old, 20                                                                                                   |
| `UPKEEP_TRIAGE_URL`            | Triage's address, for the failure memory below; optional                                                                                                               |
| `UPKEEP_TRIAGE_HOST_TOKEN`     | A triage host token, to send failures as events                                                                                                                        |
| `UPKEEP_TRIAGE_ADMIN_TOKEN`    | A triage admin token, to read and resolve their issues                                                                                                                 |
| `UPKEEP_GITHUB_APP_ID`         | The GitHub App the jobs' own GitHub calls run as; optional                                                                                                             |
| `UPKEEP_GITHUB_APP_KEY`        | The App's private key, the `.pem` as it is or in base64                                                                                                                |
| `UPKEEP_GITHUB_APP_ACCOUNT`    | Whose installation to use, when the App is on more than one account                                                                                                    |
| `UPKEEP_BOT_TOKEN`             | timmo001-bot's token, to post the assist drafts you approve; optional                                                                                                  |
| `UPKEEP_BOT_AUTO_POST_FOR`     | A GitHub login whose own issues and pull requests, in their own repositories, get assist drafts posted straight away; optional                                         |
| `UPKEEP_BOT_UPLOAD_REPOSITORY` | A public repository of the bot's, such as `timmo001-bot/attachments`, its pictures and videos are uploaded against, so it can post them where it can't write; optional |

The GitHub App settings are in [Jobs as the App](/events#jobs-as-the-app).

The settings can also come from a JSON file at `UPKEEP_OPTIONS`, with
lowercase keys and no `UPKEEP_` prefix, such as `{ "keep_days": 14 }`. The
environment wins over the file.

### systemd

The Arch package `upkeep-git` installs a user unit, `upkeep-server.service`,
that isn't enabled. Put the settings in `~/.config/upkeep/server.env`, such as
`UPKEEP_HOSTNAME=0.0.0.0` to take workers from other machines, then:

```bash
systemctl --user enable --now upkeep-server.service
```

The store is in `~/.local/state/upkeep` unless `UPKEEP_SERVER_DB` says
otherwise. An upgrade restarts the server, and workers retry until it's back.

### Home Assistant

The server also ships as a Home Assistant app, `ghcr.io/timmo001/upkeep-app`,
for aarch64 and amd64. It keeps its database in the app's data and serves the
API on port 7272. Its options are the settings above, lowercase and without
the `UPKEEP_` prefix. Set **server_admin_token** to add the first admin and
workers with `--server`. The dashboard shows in Home Assistant's sidebar
through ingress, with no token needed.

The app is in [timmo001/home-assistant-apps](https://github.com/timmo001/home-assistant-apps),
which each release copies it into. Add that repository, then open the app to
install it:

[![Add the apps repository to your Home Assistant](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Ftimmo001%2Fhome-assistant-apps)

[![Open the Upkeep app in your Home Assistant](https://my.home-assistant.io/badges/supervisor_addon.svg)](https://my.home-assistant.io/redirect/supervisor_addon/?addon=0530478f_upkeep&repository_url=https%3A%2F%2Fgithub.com%2Ftimmo001%2Fhome-assistant-apps)

`--ingress-port` (`UPKEEP_INGRESS_PORT`) serves the API and dashboard on a
second port for ingress, 8099 in the app. It only answers `--ingress-from`
(`UPKEEP_INGRESS_FROM`), the Supervisor at `172.30.32.2` by default, and
treats every request as an admin's, since Home Assistant has already signed
the user in.

## Status

```bash
upkeep status
upkeep status --json
upkeep status --bar-json
```

`upkeep status` is Upkeep's one status, from the server's `/api/status`, which
the bar, the OpenCode footer and agents all read, so each shows the same
count. It's `ok`, `warning` while anything needs you, or `degraded` while no
worker that runs the jobs has asked for work in the last half hour, as when
the only ones live are [maintenance-only](#maintenance-only-workers). What
needs you is each
Needs you item, such as a heal that asked or a parked job, each
skill change waiting for your approval, and each release suggested (see
[Releases](#releases)), which alone doesn't make it `warning`, with the
dashboard page to deal with it. `--json` adds the `bar` and `footer` lines, and `--bar-json` prints only
the bar's: a wrench and the count, empty when nothing needs you, a tooltip
listing what does, and an `upkeep-<health>` class.

### Notifications

A worker with `notify` in its config file tells you when something new needs
you, and nothing else: no green runs, and decisions still go to the
Plannotator Inbox. Once a minute it reads the status, the Attention page and
coordinator tasks, and runs `command` for each item it hasn't seen, with
`{title}` and `{url}` (the item's dashboard page) filled in. From the Attention
page that's each new item in Needs you, such as a review asked of you or your
pull request ready to merge, titled with its repository, number and why; hidden
items wait until they change, and work items stay quiet outside work time, as
the attention job's `workTime` command last said, and don't arrive later. From
coordinator tasks that's each task in `needs-you`, linking to its sheet in the
dashboard. From the Plannotator Inbox that's each thread waiting on you in any
connected Inbox, such as a question, linking to its thread page; a new message
in a waiting thread tells you again. The Inbox's own web app can only notify
while it's open, so this reaches you with it closed, on the desktop through
`command` and on a phone through a command that calls Home Assistant's mobile
app notify action. `dashboard` is where those pages are, `$UPKEEP_SERVER` by default.
The first read after the worker starts only records what's there, so a restart
doesn't repeat old notifications.

The links a worker puts in report and Shepherd Inbox messages resolve the
dashboard in this order: the top-level `dashboard` setting, `notify.dashboard`,
`$UPKEEP_DASHBOARD_URL`, then `$UPKEEP_SERVER`. A headless worker that reaches
the server at `http://127.0.0.1:7272` and has no `notify` command sets the
top-level one so those links work from other devices:

```json
{ "dashboard": "https://upkeep.example.com" }
```

```json
{
  "notify": {
    "command": ["notify-send", "-a", "Upkeep", "{title}", "{url}"],
    "dashboard": "http://homeassistant.local:7272",
    "ask": {
      "command": [
        "notify-send",
        "-a",
        "Upkeep",
        "--wait",
        "--urgency=critical",
        "{actions}",
        "{title}",
        "{body}"
      ],
      "action": ["--action={key}={label}"]
    }
  }
}
```

`ask` is how a question with buttons reaches you, such as which setting
someone else's pull request gets in [Shepherd](#shepherd). Its `command` runs
once for each question and waits until you answer, with `{title}`, `{body}`
and `{url}` filled in, and an argument that's exactly `{actions}` replaced by
`action` for each button, with `{key}` and `{label}`. It prints the key of the
button pressed, as `notify-send --wait` does. Closed without an answer, the
question comes back in half an hour, and one answered on another machine or
the dashboard stops being asked. Without `ask`, `command` tells you once.

`categories` picks which kinds of notification the worker tells you about
and how long each stays, with the same kinds and defaults as each device's
Notifications settings in the dashboard: `prompts` and `questions` (asked
through `ask`) are on and close after 240 minutes; `attention` (Needs you
items and someone else's pull request told without `ask`), `needsYouTasks`
and `inboxMessages` (every Inbox thread, as a desktop notification has no
buttons to answer it with) are off and close after 15 minutes once on. A kind
left out keeps its default:

```json
{
  "notify": {
    "command": ["notify-send", "-a", "Upkeep", "{title}", "{url}"],
    "categories": { "inboxMessages": { "on": true, "closeMinutes": 30 } }
  }
}
```

The close time reaches `command` and `ask.command` as `{expire}`, in
milliseconds, and `{expireSeconds}`; `notify-send` without either gets
`--expire-time` added. A question that closes itself that way isn't asked
again.

## Dashboard

The server serves the dashboard at its root, such as
`http://127.0.0.1:7272/`. It asks for an admin token the first time and keeps
it in the browser.

It opens on one page at its root: a centred **Chat** column beside a
collapsible at-a-glance panel (see [Chat](#chat)). The brand in the app bar
leads back to it, and the quick search (`Ctrl+K` / `Cmd+K`) opens any detail
page or repository.

The commit button beside the search opens a drawer with the version the server
runs, the commit it was built from and since when it has run, and the latest
commits on Upkeep's `main`, newest first. The running commit is marked, and
any newer one is marked not live yet, so a push still on its way to the server
shows. The commits are the ones the `watch` job reads for Activity, which a
push to `main` refreshes. `GET /api/version` gives the version and since when.

The panel brings together **Upkeep** (server status, live worker count, counts
for Attention, Shepherd, Skills, Proposals, Releases, failed or active Runs and
parked Jobs, each linking to its detail page, plus **Issues**, **Catch up** and
**Settings** in sheets and a dialog), **Tasks & workers** (open coordinator tasks with live running worker
counts, each opening in a sheet over the chat), and **Inbox** (connected
Plannotator Inboxes with **Connect** and **Unlink**, and their threads). On
narrower desktop windows and phones, the chat takes the full width and one
button in the bar opens the whole panel in a right-edge drawer.

The quick search counts what waits on each page: Attention's items that need
you and its review queue, Shepherd's and Skills' waits, the releases due by
how big, Runs' failures waiting on you and Jobs' parked jobs. A tracked
repository's name on the detail pages links to its own page.

**Attention** is what needs you on GitHub, by section, with a Work, Personal
or All filter. See [Attention](#attention).

**Activity** is what happened on GitHub over the last 90 days: commits,
pushes, pull requests, issues, reviews, comments and releases. It takes
everyone's activity in the tracked repositories, yours anywhere, and others'
reviews and comments on your own issues and pull requests elsewhere. What
happened on one issue or pull request is gathered under it, newest first,
with its title and whether it's open, closed or merged, and the days fold.
Its filters narrow it by kind, repository and who: you, bots or others.
Nothing there is marked read or sent as a notification. The `timeline` job
fills it, and the `watch` job adds the commits it reads. It's
`GET /api/timeline`, a page of groups at a time.

**Shepherd** lists the pull requests [Shepherd](#shepherd) looks after, with
each one's setting, state, place in its stack and the last thing it noticed,
and each repository's setting, which you can change there. **Stacks** shows
each stack as one, bottom first, with each layer's state and what waits on
it, as a stack is fixed in one run. **Waiting on you** at the
top holds fixes held for your answer, with Approve, Send back and Drop (see
[How Shepherd reports](#how-shepherd-reports)), a stack's as one with a line
for each layer, someone else's pull requests
waiting for a setting, and stopped ones, and the menu counts them. Each pull request's page can change its
setting, stop, resume or remove it, and merge it: **Merge** has a worker
squash-merge it now when GitHub says it's ready, or turn on auto-merge so it
merges once its checks and reviews allow. It has a timeline of what Shepherd
noticed and each fix it made, with its outcome, row and what it checked.
Comments from people Shepherd doesn't act on show there too, marked as such.
**Your other open pull requests**, as the Attention job last found them, each
have an **Add** button, which hands one to Shepherd at its repository's
setting; its first read fills in its branch.

**Releases** compares each repository with its last stable release, suggests
the release its changes need, and hands it to an agent to publish. See
[Releases](#releases).

**Runs** lists the latest runs as one list, newest first; press anywhere in a
run's row to open it. Its filters narrow the runs by state, job, trigger,
repository and worker, and by date: today, yesterday or any day before, which
loads that day's runs straight away. Each run shows its summary, its commits,
its heal record and its log, which follows the run as it goes. Runs can be
cancelled from there.

**Jobs** lists the jobs with their last run and whether they're parked or
paused, and each worker's agents. Jobs can be run, paused or unparked from
there.

**Repositories** lists the tracked repositories. Each one's page has its jobs,
its notes for agents and an **Activity** button, which opens Activity
narrowed to it.

What happened in the last day, by run, is `GET /api/activity?hours=24`, and
the `activity` tool in MCP and Code Mode.

### Theme

The theme picker in the app bar offers every Groundwork theme, starting on
Glazing, and the light, dark and darker modes. A worker on a machine with
[Omarchy](https://omarchy.org) sends the desktop's theme to the server when it
starts and each time Omarchy switches it, and the picker offers it under
Desktop as Omarchy with the theme's name. It's never the default; while it's
picked, the dashboard follows each switch on the desktop. The server keeps the
latest one sent, at `GET /api/theme`. A worker without Omarchy sends nothing.

### Tear tests

`mise run test:tear` runs the Tear model and browser system tests across
`packages/server` (`Store.tear.ts`, `Heal.tear.ts`, `WaitingHeals.tear.ts`,
`Tasks.tear.ts`), `packages/worker` (`workers/Watch.tear.ts`,
`Notify.tear.ts`) and `packages/dashboard` (`ActionTracker.tear.ts` and the
browser system tests). The dashboard's system tests drive the built dashboard
in headless Chromium through `@anomaly/tear-browser` with Tear's deterministic
clock and in-band stand-in API/SSE service, so failures shrink to minimal
steps and replay from a `tpbt1_` token. They're one suite per area, sharing
the page setup, stand-in service, fixtures and the checks that hold
everywhere in `src/system-harness.ts`:

| Suite                    | Covers                                                                |
| ------------------------ | --------------------------------------------------------------------- |
| `Chat.system.ts`         | Streaming, thoughts and tool items, autoscroll and Jump to latest     |
| `Rail.system.ts`         | Status block, task counts, docked session details, Inbox list, layout |
| `TaskDrawer.system.ts`   | A task's coordinator and workers, opening a worker in chat            |
| `Links.system.ts`        | In-app link tabs and Inbox thread links                               |
| `Header.system.ts`       | App bar menu and Capture, version drawer, session header              |
| `Sessions.system.ts`     | Sessions across machines, switching, offline machines                 |
| `ChatSettings.system.ts` | Chat display settings, saved and synced                               |

A change to one area runs only that area's suite, 5 runs, with
`mise run test:tear:dashboard Chat` (add `--runs 20` for more).
Stateless invariants use Tear property
tests (`@anomaly/tear/pbt/bun`) inside `mise run test`. `test:tear` stays
local rather than in CI because it is slower and needs Chromium for the
browser host. Any change to what the dashboard, server or worker does should
add or update a Tear model or property test.

## Tokens

Admins read runs, start jobs and manage tokens; workers take runs. Each token
is shown once and stored only as a hash.

```bash
export UPKEEP_SERVER=https://upkeep.example.com
export UPKEEP_ADMIN_TOKEN=...

upkeep admins add aidan
upkeep workers add desktop
upkeep workers list
upkeep workers remove desktop
```

The CLI also reads both from `~/.config/upkeep/admin.env` (under
`$XDG_CONFIG_HOME`) when they aren't in the environment, so its MCP server and
the OpenCode plugin find the server however they were started:

```bash
UPKEEP_SERVER=https://upkeep.example.com
UPKEEP_ADMIN_TOKEN=...
```

### First setup with 1Password

[`.scripts/setup-1password.sh`](https://github.com/timmo001/upkeep/blob/main/.scripts/setup-1password.sh)
sets up a new server with every token kept in 1Password, so none of them pass
through the terminal or shell history. It needs `op`, `jq`, `curl` and
`upkeep`:

```bash
curl -fsSLO https://raw.githubusercontent.com/timmo001/upkeep/main/.scripts/setup-1password.sh
bash setup-1password.sh https://upkeep.example.com aidan desktop laptop
```

It makes the server admin token and copies it, then waits while you set it as
`UPKEEP_SERVER_ADMIN_TOKEN`, or the app's **server_admin_token**, and restart
the server. Then it adds the admin and each worker named after it, saving
their tokens as `Upkeep admin token - aidan`, `Upkeep worker token - desktop`
and so on. Run it again to pick up where it stopped: items already saved are
kept. Read one back with `op item get "<title>" --fields credential --reveal`.
Once your own admin is saved, the server admin token can go.

## Android app

The Android app opens Upkeep's dashboard in Groundwork's Android shell, with
push alerts you can answer from the notification. An alert goes once what it's
about no longer needs you, such as a permission prompt answered elsewhere, a
task moving on or an Inbox thread answered, even when that happened while the
server was down. Browsers show their own notice for a push that leaves nothing
on screen, so the dashboard's web push alerts aren't taken back. Install it one
of three ways:

- Download the APK from the [latest release](https://github.com/timmo001/upkeep/releases/latest).
- Add the F-Droid repository `https://android.timmo.dev/repo` in F-Droid and
  install Upkeep from it.
- Add the repository to Obtainium to follow the releases.

On first open the app asks for the server's address, or scans a pairing code.
Anything that signs you in before Upkeep, such as Authelia with a password
manager, one-time codes or a passkey, runs inside the app as in a browser.
Passkeys need the site to list the app (`dev.timmo.upkeep`) in its
`assetlinks.json`.

To pair a phone, set `UPKEEP_PUBLIC_URL` on the server to the address the
phone reaches it at, then open Settings and pick **Pair phone**. Scanning the code in the app redeems it once, within five minutes, for
an admin token named after the phone, such as `pixel-9`. The app keeps the token
and signs the dashboard and its push subscription in with it. List or revoke
the phone's token with the others under [Tokens](#tokens).

Android 17 asks before an app reaches your home network. When the server is at
a private address, allow local network access in the app's settings, or the
app can't reach it.

## Backups

A backup is the server's whole store: runs and their logs, what needs you,
attention, notes, repositories, and the admin and worker tokens, so workers
and admins keep working against a restored server without new tokens. The
settings above aren't in it; keep those where they're set. Backups are made
while the server runs and kept in `backups` beside the store, as
`upkeep-<time>.upkeep-backup`.

```bash
upkeep backups                      # the ones kept on the server
upkeep backups make                 # make one
upkeep backups get <name> -o <file> # download one
upkeep backups remove <name>
upkeep backups restore <name>       # restore one kept on the server
upkeep backups restore <file>       # or a file here
```

The dashboard's Jobs page does the same in its **Backups** section.

A restore first checks the backup is a sound Upkeep store and not from a newer
Upkeep than the server; update the server before restoring a newer one. Then
the server starts again on it in the same process, keeping the store it
replaced beside it as `server.db.before-restore` until the next restore.
Workers retry until it's back.

To move the server to another machine, make a backup on the old one and
download it, start the new one with its settings, restore the file there, then
point `UPKEEP_SERVER` on the workers and admins at the new one.

In the Home Assistant app, Home Assistant's own backups of the app leave the
kept backups out, as they're copies already.

## Workers

```bash
UPKEEP_WORKER_TOKEN=... upkeep worker
```

A worker asks for work and the server holds the request for up to 30 seconds,
answering as soon as a run is queued, so a queued run starts straight away. It
sends a heartbeat every minute while a run goes, which the server holds too and
ends early when the run is cancelled, and sends its log as it's written. When a
worker is stopped mid-run, or goes quiet for 10 minutes, the server puts its
run back at the front of the queue. That happens once per run: the
second time, the run fails as lost, so a run that brings its worker down can't
loop. A run that ends while the server is restarting keeps trying to report
how it ended for about a minute, so it isn't left running until it's lost. A
worker reads GitHub through `gh`, logged in as whoever runs it.

A worker runs jobs in nine lanes at once, so a long job doesn't hold up the
others: heals in one, the agents (`change`, `skill-change`, `source-review`,
`proposal` and `branch-drift`) in another, the quick jobs that read APIs or ask
an agent for a few lines (such as `releases`, `watch`, `labels`,
`notifications` and `sources`) in a third, the jobs that clone and push to
repositories in a fourth, where they take turns, the jobs that only read
repositories or run their checks (`unreleased`, `ci` and `drift-review`) in a
fifth, so they don't wait behind a long push, what the dashboard asks for, such
as starting an agent, in a sixth, the [machine jobs](#machines) that keep the
worker's own machine current in a seventh, `wiki`, which files what's sent into
the wiki one run at a time, in an eighth, and `wiki-survey` in the last, so
filing never waits behind an hour-long survey. The command lane is held the
same way, so a click is picked up straight away.

Most lanes take one run at a time. The quick and checks lanes take two and the
survey lane three, so CI doesn't wait behind a drift review, Shepherd doesn't
wait behind Attention, and surveys of different repositories go together;
heals take `heal.sessions`. Set them in the worker's settings:

```json
{
  "lanes": { "quick": 2, "checks": 2, "survey": 3 }
}
```

Whatever the lanes allow, the server never runs a job twice at once for the
same repository, or with no repository for the same release and command, so a
second run of it waits for the first. Heals, the agents and the command lane are the exception, as each of
their runs finds its own work once it starts.

A run in the agent lane, or one asking an agent to ask you in the Inbox from
the command lane, frees its lane once its agent is going. The rest of the run,
waiting for the agent and recording what it did, carries on beside the lane on
the same worker, so the next one starts straight away. Heals keep their lane
until they end, so the heal sessions setting still caps how many run at once.

In each lane a run you asked for by hand goes first, then the oldest, then a
batch's runs. A run for every repository takes over the runs for one
repository of the same job still waiting, in the oldest one's place, rather
than doing them again after them.

`deps` fans out instead: a run of it for every repository, by its schedule or
by hand, is queued as a batch of runs, one for each repository tracked for
it. Each is a few minutes long, so the lane's other jobs, such as `bump` and
`sync`, go ahead of the batch rather than waiting hours behind one long run,
and a run interrupted, failed or retried is only that repository's. A run for
one repository still waiting, such as an event's, joins the batch. A
worker keeps what its runs look up, such as a package's releases, for half an
hour, so a package many repositories use is still read once a batch. The Jobs
page shows how the job's latest batch is getting on, and Runs marks each of
its runs as in a batch.

On Arch, the `upkeep-git` package builds the binary from main and installs a
`upkeep-worker` user service. Put `UPKEEP_SERVER` and `UPKEEP_WORKER_TOKEN` in
`~/.config/upkeep/worker.env`, along with a `PATH` that finds the tools the
jobs use, such as `mise` and `opencode2`, then run
`systemctl --user enable --now upkeep-worker.service`.

Elsewhere, take the server's own binary, so the worker follows main as the
server does. With `UPKEEP_SERVER` and `UPKEEP_WORKER_TOKEN` set, download it
once from the server, which hands it to a worker on the same system and
architecture:

```sh
curl -fsSL -H "Authorization: Bearer $UPKEEP_WORKER_TOKEN" \
  "$UPKEEP_SERVER/api/work/binary?platform=linux&arch=x64" \
  -o ~/.local/bin/upkeep
chmod +x ~/.local/bin/upkeep
```

From then on `upkeep self-update` replaces it with the server's binary
whenever the server's version differs: it downloads beside itself, checks the
new one runs, then moves it over itself. Run `upkeep worker` from a service of
your own, modelled on the packaged
[`upkeep-worker.service`](https://github.com/timmo001/upkeep/blob/main/.scripts/linux/upkeep-worker.service)
with `~/.local/bin/upkeep` in place of `/usr/bin/upkeep`, so it restarts when
the worker exits with 75 after an update. Set `machine.selfUpdate` to
`["/home/you/.local/bin/upkeep", "self-update"]` so it updates itself (see
[Machines](#machines)).

Releases still carry `upkeep-linux-x64` and `upkeep-linux-arm64`, with their
checksums in `SHA256SUMS`, for a machine that can't reach the server's
binary, such as one on another architecture. Installed with
`mise use -g github:timmo001/upkeep`, such a worker only updates when there's
a release, so it's refused as older than the server whenever main raises the
protocol until the next one.

The server follows main, so a worker can be older than it. Each claim carries
the worker's protocol, and the server gives a worker older than itself no runs
at all rather than one it can't read: the worker logs that it's older than the
server and needs updating, and picks up work again once it is. A worker on a
machine with `dot up first-party` set up, or `machine.selfUpdate`, updates
itself (see [Machines](#machines)).

A worker keeps its status in `$XDG_STATE_HOME/upkeep/worker-status.json`, or
`$UPKEEP_WORKER_STATUS`: a `health`, a one-line `summary` and when it was
`updated`. The summary says what's running, how the last run ended, which jobs
are parked and how many heals in the last day asked for a person, so a service
monitor can show more than that the process is up. It doesn't report itself
busy while a run is going: runs are routine, not work to announce. It's `warning`
while the OpenCode command its heals need, `opencode2` by default, isn't on
its `PATH`, and `degraded` while the server can't be reached.

A worker can rest for set hours each day, such as overnight, with
`quietHours` in its settings, on its own clock:

```json
{
  "quietHours": { "start": "00:00", "end": "07:00" }
}
```

In those hours it takes no new runs, except what the dashboard asks for, and
holds its notifications until they end. A run already going finishes. The
worker keeps asking the server for work, for no jobs, so the server still
counts it as live and Upkeep's status doesn't warn that no worker is. Runs
queued for it in the meantime, such as its machine jobs, start when the hours
end. Its status reads `Quiet hours` and stays `ok`.

A worker shares GitHub's rate limit with everything else signed in as the same
account, such as workflows that publish with a personal token, so it keeps a
tenth of each limit for them. While the core or GraphQL limit of its `gh`
login is down to that tenth, it takes no new runs, except what the dashboard
asks for and the jobs that run as the App while the App has room, until the
limit resets. It reads the limits at most every 30
seconds, which costs none of them, and its status reads `Paused for GitHub's
rate limit until` the reset. A run that hits a spent limit anyway waits for
the reset and carries on, rather than failing. The REST and GraphQL limits are
separate, so `unreleased` reads every repository's default branch and releases
in a few GraphQL queries, and reads each through REST instead while the
GraphQL limit is the low one.

### GitHub outages

GitHub often goes down in part, such as Git while the API answers, and comes
back on its own, so a run waits out an outage rather than failing. Nothing is
checked before a step, so a push is never held up: only when a run fails does
the worker check the parts of GitHub its job uses, with one small read each, as
the run's login (the App's for a job that runs as the App):

| Part          | Checked with                      | Used by                                     |
| ------------- | --------------------------------- | ------------------------------------------- |
| REST API      | A repository's details            | Every job                                   |
| GraphQL API   | A query of the rate limit         | `releases`, `labels` and the attention jobs |
| Git           | `git ls-remote`                   | Jobs that push or pull, and machine jobs    |
| Issues        | A repository's first issue        | `labels`, `attention`                       |
| Pull requests | A repository's first pull request | Jobs that open or watch pull requests       |
| Actions       | A repository's latest run         | `bump`, `ci`                                |

A part counts as down when it doesn't answer: a timeout, a dropped
connection, a 5xx, or `gh` printing nothing. Any other answer, even a refusal,
means it's up. When every part answers, the run fails as usual. When one
doesn't, the run's log says so, with what GitHub's status page says about it,
which is only a hint since the page can lag either way. The worker checks the
part every 2 minutes and runs the job again once it's back, without a heal,
for up to 2 hours from when it was first found down. A run that's still
waiting then ends as `github-down`.

While a run finds the REST API down, the worker takes no new runs, except what
the dashboard asks for, until it answers. Its status reads `waiting on GitHub`
with the parts it's waiting on.

The server runs a `github-down` run again 30 minutes after it ended, or you can
from its page. It never gets a heal, and a later run passing settles it like a
failure.

An agent's session, a heal's or a change's, that stops while a part of GitHub
it needs (Git, either API, pull requests or Actions) is down is woken by
itself once it's back. The worker adds an OpenCode schedule to the session
that runs `upkeep github check <part>` every 5 minutes and prompts it to
carry on once the part answers, giving up after 2 hours. Schedules need
`experimental.schedules` in the worker's OpenCode config; without it the
session is left for you as before. Agents are also told they can schedule
their own wake-up, with `/schedule`, when they have to wait for something
slower than their time, such as CI or a release upstream.

A run's page lists the schedules on its agent's session, with when each wakes
next, how often it has run and its last outcome, and lets you pause, resume,
delete or add one. The worker checks its sessions' schedules every few minutes
and straight after each change it makes, and sends the server any that
changed, so the list can be a few minutes behind one an agent changed itself.
Changes go to the session's worker as a command run. `upkeep schedules list <run>` and
`upkeep schedules pause|resume|delete <run> <schedule>` do the same from the
CLI, and `upkeep schedules add <run> "every 30 minutes" <prompt>` adds one,
with `--condition` for a shell command that must pass first.

`upkeep github check <part>...` runs the same check by hand, failing when a
part doesn't answer.

When a job pushes and watches CI, it goes by how long that repository's CI
usually takes on a push, kept per repository in
`$XDG_CACHE_HOME/upkeep/ci-timings/` from the last ten passing runs of each
workflow that the jobs see, so the store fills itself. The first look comes
when about three quarters of the slowest workflow's usual time has gone, then
one every eighth of it, between 30 seconds and 2 minutes, giving up after
three times it, between 30 minutes and 2 hours. CI with no known timing is
looked at after 30 seconds, then every minute, for 30 minutes. Each look asks
GitHub whether anything changed since the last, which costs no rate limit when
nothing has. Agents are told the same pace for each repository they work on,
so they don't watch CI every few seconds.

### OpenCode on every machine

The server reaches each machine's OpenCode through the worker beside it. A
worker opens a WebSocket to `/api/channel` on the server, signed in with its
own token, and keeps it open for as long as it runs, reconnecting after a drop
with a wait that doubles from 2 seconds up to a minute. The server sends
OpenCode's requests down it, and the worker answers from its machine's own
OpenCode, found from `$XDG_STATE_HOME/opencode/service.json`, relaying an
event stream as it arrives. So nothing new listens on the network, and
OpenCode's password never leaves its machine.

The server's own machine is reached directly, as it always was; its name is
`$UPKEEP_MACHINE`, `station` by default. Any other machine is named by its
worker. While a machine's channel is down it counts as offline, and requests
for it fail at once saying so. Every session the chat API returns carries its
`machine`, and its routes take a `machine` (the server's own when left out), so
a session id is never ambiguous. For OpenCode to be there for its worker to
reach, run it as a login service on each machine, such as `opencode2 service`.

The same channel carries a coordinator's calls to the headless workers on a
machine, which its own worker answers: it makes their worktrees from its own
checkouts and runs them on its own OpenCode. `GET /api/machines` lists the
machines online, and `POST /api/machines/{machine}/workers/{op}` starts, reads,
prompts or stops one there (`/api/work/machines/...` for workers, with
`GET /api/work/machines/{machine}/events`, the machine's session events, which
the coordinator's watcher follows). A worker too old to answer is told apart
from one that's offline.

### Worktrees

The jobs that change repositories work in Git worktrees rather than clones of
their own. A worktree comes from your checkout of the repository, at the
`path` your [`names`](#names) list gives it, when that checkout's `origin` is
the repository on GitHub, or else from one bare clone shared in
`upkeep/repos` in the XDG cache directory. It lives in Herdr's worktree
folder, `~/.herdr/worktrees/<checkout>/upkeep-<job>-<id>`, beside your own
worktrees of the repository, detached at the tip of the default branch, so
your checkout's own branch and changes are never touched. Fetches only update
`origin/<branch>`.

A run's worktrees are removed when it ends, and any a run that died left
behind go after 12 hours. An agent's, from a heal, a change or a skill change,
are named `upkeep-agent-<kind>-<id>` and kept while it may still need you: a
heal's until its run no longer needs you (or a week, for a change), a
skill change's until it has landed or been dropped, and a branch drift's until
its branch is in step again. Nothing opens in Herdr
until you resume one. Before a worktree is reused, empty Git lock files over an
hour old are removed from it, its submodules and its repository, so a Git
command cut off once, such as by a restart, doesn't fail every run after it.

## Repositories

Jobs that work on repositories (`releases`, `labels`, `bump`,
`notifications`, `stalled-updates`, `drift`, `branch-drift`, `sync`, `deps` and `ci`) only touch the ones
the server tracks for them. Every other repository is left alone, and with
none tracked they do nothing. The `watch` job reads every tracked repository,
whatever it's opted into.

```bash
upkeep repos add owner/name
upkeep repos add owner/name --job bump --job labels
upkeep repos list
upkeep repos rename owner/name "System Bridge"
upkeep repos remove owner/name
```

`upkeep repos add` without `--job` opts a repository into every job that
works on repositories; with it, only the jobs given. Adding a repository again
replaces its jobs. A job added to Upkeep later stays off for repositories
already tracked until they're opted into it. Only the releases of
repositories tracked for `releases` count, and `bump` only rolls a release out
to consumers tracked for `bump`.

### Names

The dashboard shows each repository by its README's first heading, or its
own name when the README has none. Give one a name of your own with
`upkeep repos rename`, or Rename on its page in the dashboard, and leave the
name out to clear it again.

A worker can name them from your own list instead. Opt in with `names` in its
config file, a command that prints a JSON array of objects with `github`
(`owner/name`) and `name`:

```json
{
  "names": {
    "command": ["dot", "repo", "list", "--json"]
  }
}
```

The `watch` job runs it each time and names the tracked repositories it
lists. Give the command's full path when the worker runs as a service. A
name set by hand always stays; clear it and the worker's name shows again.
An agent the worker opens for a repository, from the Attention, Releases or
Skills page, gets the same name, and one from the Attention or Releases page
starts in the object's `path` when it has one. The `attention` job sends each
item with its repository's name from the list too, tracked or not, which the
Attention page's rows show it by.

## Runs

```bash
upkeep run releases
upkeep run releases --local
upkeep run drift --repo timmo001/upkeep
upkeep runs --job releases --state failed
upkeep runs --open
upkeep log <run> --follow
upkeep cancel <run>
upkeep retry <run>
upkeep dismiss <run>
upkeep runs --job heal
upkeep unpark <job>
upkeep pause heal
upkeep resume heal
```

`upkeep run` queues a run for a worker; a run of the same job and release
that's still waiting is reused instead. With `--local` it runs here instead,
printing its log and reporting nothing to the server. It still reads the
repositories tracked for the job from the server, so it needs `--server` and
an admin token.

`--repo owner/name` narrows a run to one repository: a job that works on
repositories only touches that one. It has to be tracked for the job, or
tracked at all for `watch`; a job that doesn't work on repositories refuses
it. A waiting run for the same repository, or for every repository, is reused,
so a burst of requests queues one run. Retrying a narrowed run keeps it
narrowed. The `run` tool in MCP and Code Mode takes the same `repo`.

`upkeep cancel` drops a queued run from the queue. A running one is marked
`cancelled`, and its worker stops it straight away.

`upkeep retry` runs a finished run again: its job for the same release, or a
heal as the same heal, even when the job is parked. `upkeep dismiss` clears
what a run left for a person, and its Needs you item, which moves on to the
next heal of the same job still waiting, if there is one. Retrying a run
dismisses it too. The run page in the dashboard has the same buttons.

`upkeep pause <job>` turns a job off without stopping the server or worker:
nothing queues it on its schedule, on releases or as a heal until
`upkeep resume <job>`, and runs of it already waiting stay in the queue
untaken. A run already going carries on, and it can still be run by hand.
Pausing `heal` stops every heal. The dashboard has the same switch on each
job. Every pause has a reason, which shows on the job until it's resumed: the
CLI gives `User request`, the dashboard's Pause asks for one and gives
`User request` when it's left empty, and the `pause` tool in MCP and Code Mode
needs one.

Once an hour the server deletes finished runs older than `UPKEEP_KEEP_DAYS`
and their logs, keeping the latest `UPKEEP_KEEP_RUNS` of each job. Queued and
running runs are never pruned.

### Run states

A run is `queued`, then `running`, and ends `succeeded`, `skipped`,
`handed-off`, `failed` or `cancelled`. A failed run doesn't stay `failed` while
something is healing it: its state follows its heals until a later run settles
it.

| State          | The failure                                                            |
| -------------- | ---------------------------------------------------------------------- |
| `failed`       | Has nothing healing it, such as a failed command, or a heal that broke |
| `heal-waiting` | Has its heal held until the job's heals for the repository free up     |
| `healing`      | Has a heal queued or deciding what to do                               |
| `with-agent`   | Is with the heal's agent, in an OpenCode session                       |
| `retrying`     | Has been queued again, by its heal or by hand                          |
| `fix-pushed`   | Has a fix pushed by its heal, and waits for a run to show it worked    |
| `needs-you`    | Was left for you, by its heal or because it said it needs a person     |
| `parked`       | Got its job parked, by its heal or for having too many heals           |
| `github-down`  | Stopped because a part of GitHub stayed down, and is run again later   |
| `healed`       | Is over: a later run passed, after a heal                              |
| `recovered`    | Is over: a later run passed, with no heal involved                     |

A later run settles a failure when it succeeds, or finds nothing to do, for the
same job and command,
for the same released repository and covering its repository: a run narrowed
to another repository doesn't. A skill change instead settles on a later
review of the same skills in the same repository, whatever started it, or on
the change to them landing. A run that reaches the consumers a heal was for,
or whose heal was held for, settles their failures too. Each failed run links
to its heals, its retry and the run that settled it, and a retry links back to
the run it retries.

A heal ends as what it did rather than `succeeded`: `retried`, `fix-pushed`,
`nothing-to-fix`, `needs-you` or `parked`, or `failed` when the heal itself
broke. Its failure follows, back to `failed` when the heal found nothing to
fix or broke. A retry that fails puts the failure it was retrying back to
`failed`, while its own failure is healed.

`upkeep runs --open` and the runs page's Still open list the failures nothing
has settled yet, and leave heals out. They leave out commands too: you watched
those fail, and nothing runs the same command again to settle one, so a failed
command stays `failed` without staying open. The activity counts every run
that failed, whether or not it's been healed since, and a heal that didn't
break as one that succeeded.

## Heals

When a run fails or is lost, the server queues a `heal` run for it. A failed
run of a job over repositories, such as `bump`, `stalled-updates`, `drift` or
`ci`, gets one heal for the repositories that failed. One repository is its
target; several are fixed together, so a release that breaks the same way in
several consumers is fixed once in one agent session rather than again in
each. Any other failure gets one heal with Upkeep itself as the target. A
failed heal never queues another, and a failure of the same job and target
while its heal is still queued or running joins that heal instead of starting
another, so one fault gets one heal however many runs hit it.

A batch's runs, such as a `deps` run queued for every repository, are healed
as one run of the whole job would be. A failure waits until every run of its
batch has ended, then the batch gets one heal for the repositories whose runs
failed, which reads each one's error and log. Its retry runs each of those
repositories again, each as its own run.

A run that found work only an agent can do, with nothing failing, such as a
`drift-review`, ends `handed-off` instead of `failed`. It gets a heal for each
of its repositories rather than one over them all, since each needs its own
review rather than the same fix. These go straight to an agent without a
decision, and raise no triage issue, since nothing broke. Each is given only
the lines of the run's log about its repository, and its own log starts with
them, so its run page shows what the agent was asked to do before it starts,
and its reason names the releases it's reviewing against.

A worker runs up to `heal.sessions` heals at once (3 by default), so a review
handed off for several repositories is worked on side by side, each heal in
worktrees of its own.

Each heal keeps a record of the failed run, what was decided and why, the
model and variant used, what was done, the commit if there was one and the
OpenCode session. `upkeep runs --job heal` lists heals with what they heal.

A job gets `UPKEEP_HEALS_PER_DAY` heals for each target in any 24 hours, a
rolling window rather than the calendar day, and a heal of several
repositories counts for each of them. A repository past that has its
heal held, while the job carries on for the others: the server queues it once
the repository's oldest heal is a day old, unless a later run of the job
reaches that repository first. The job's dashboard page lists the heals
waiting. A job failing in itself past that is parked instead. The server stops
queueing a parked job on its schedule or on releases, though it can still be
run by hand, and `upkeep status` lists it among what needs you, with the job's
page, which says why it's parked.
`upkeep unpark <job>` lets it be queued again.

A parked job also runs again by itself, as a manual run of the run that
parked it: an hour after it was parked, then 2 hours and 4 hours after each
try, then every 12 hours, checked every 5 minutes. A paused job waits. Any run
of a parked job that passes, one of these or yours, unparks it and queues the
releases it skipped.

A heal reads the failed run's error and the end of its log, and a decision
model chooses what to do:

- `retry` queues the failed job again, for the same release.
- `fix` picks an agent from the worker's list to fix it. The worker checks
  out the target in a [worktree](#worktrees) of the agent's own, creates an
  OpenCode session with the agent's model and variant, checking OpenCode has
  both, and runs it headless with `opencode run --auto`, named for the job
  and repository, with the failure as its prompt. Nothing opens on the
  desktop. The agent gets `sessionMinutes` (30 by default) to finish; every
  commit it pushes to the default branch is recorded as the heal's changes,
  and what it said last as its summary. A heal of several repositories checks
  each one out side by side and runs the session from the folder holding them,
  with `sessionMinutes` for each repository, up to four. The agent runs each
  repository's checks and pushes each on its own. One that stopped, ran out of time or asked for you is
  marked as needing you, and its heal's record keeps the session to pick it
  up from.
- `park` parks the job, with the model's reason.
- `ask` means the model isn't sure, so the last agent, the one for hard fixes,
  works on it as for `fix`.

Every agent Upkeep starts on its own, for a heal, a change, a skill change or
a branch rebase, writes in the Plannotator Inbox only when something needs
you: a question only you can answer, or something only you can do. What it
did goes in its closing summary, on the run's page, so a run that needs
nothing leaves no thread behind.

An agent that can't start because of GitHub, such as a rate limit, a network
error or `gh` failing without a word, starts again after a minute, then two,
then four. When GitHub's API isn't answering, it waits for it first, for up to
2 hours, and starts as soon as it's back. If it still can't and the run failed
on `gh` too, it looks like a GitHub outage, so the job is queued again instead
of left for you.

The page of any run with an agent's session shows it as the
`opencode2 --session` command that resumes it, with a button to copy it, the
worker and folder to run it in, and **Bring to front**, which opens a new
Herdr space running `opencode --session <id>` and shows it on the machine
you're at (or shows the terminal already running it). When a heal ends with a
session that needs you, the worker shares it with the server
(`opencode session export`), so another worker imports it before opening it.
A session that wasn't shared opens live from the machine that has it: the
machine you're at opens a Herdr space on that machine, through hc, that runs
`opencode --session <id>` there, so it's in front of you and you can type
into it. A worker running in an hc terminal (such as on a task page) uses the
same button to run `herdr-app do agent.focus --terminal <t7>`, as
`<machine>/t7` when it's on another machine.

Both reach the other machine through the machines hc has added on the machine
you're at (`hc machine ls`). Upkeep finds the one whose name is the worker's
name, ignoring case, or else the one whose SSH host is. When there's none, or
it isn't connected, the button says so and how to add it
(`hc machine add`) or log in again (`hc machine login`).

When the heal left something for you, the page also has **Ask me in the
Inbox**. It resumes the session in the background on the worker that ran it,
with `opencode run --auto`, telling the agent to load the `plannotator` skill
and put where the work stands and what it needs from you in the Plannotator
Inbox, then end its turn. The agent gets ten minutes to send it. It's also
told the heal's run ID, and dismisses the run once the work is done and
nothing waits on you.

Every agent Upkeep starts (a heal, a change, a skill change, a branch rebase,
a source review, a proposal or a wiki filing) keeps its session on its run.
It runs headless, so its session has ended by the time you answer it in the
Inbox, whether it asked there by itself or through **Ask me in the Inbox**.
Once a minute, each worker reads the Inbox threads of the runs from the last
two weeks left for you whose worktree is on its machine, with
`plannotator inbox call --session <session> read_thread`. When you've replied
since, even in a thread you've since archived, it passes your reply to Upkeep
rather than wake the ended session: a coordinator on that machine is prompted
with the thread, the run and its session, as for a reply in its own threads,
and acts on your answer with Upkeep, such as queueing a `change` job, then
answers you in the thread and dismisses the run once nothing waits on you.
Waking the session instead would leave an agent with nobody to answer its
permission prompts. With no coordinator on that machine, the thread is told
so, and you carry it on from Upkeep's chat. Each reply is passed on once, and
a session something on the machine runs again, such as through Plannotator's
Resume, reads its replies itself. So agents that ask in the Inbox are told to
say there everything needed to carry on without them. A branch drift run that
leaves several branches for you keeps the last one's session.

Every agent Upkeep runs that may write in the Inbox (heals, changes, skill
changes, branch drift, Needs you threads, and sessions resumed for **Ask me in
the Inbox**) is told to end each Inbox message with
an `Agent:` line naming the model and variant its session runs on, as
OpenCode has it then. Assist drafts carry the same in their last line.

Each worker also watches its own machine's OpenCode for any session, Upkeep's
or yours, waiting on a permission prompt. Every 15 seconds it reads the
background service's address from `$XDG_STATE_HOME/opencode/service.json`
and asks it for the prompts waiting in each place it has loaded. One that's
waited a minute goes under Needs you, and in `upkeep status`, with the
session's title, its directory, the worker and what the agent wants to do.
It settles once the prompt is answered, or gone after a restart. A machine
without OpenCode running sends nothing. The watcher reads the same prompts to
mark a worker blocked and wake its coordinator.

Each worker also checks in on its own machine's long turns, as the
[agents page](/agents) describes. `checkIns` in its config file sets when and
on what model:

```json
{
  "checkIns": {
    "afterMinutes": 30,
    "everyMinutes": 30,
    "agent": { "model": "github-copilot/claude-haiku-5.5" },
    "as": "plan"
  }
}
```

Those are the defaults. `afterMinutes` is how long a turn runs before its
first check-in, `everyMinutes` how long between the next ones, `agent` the
model and variant the throwaway session runs on and `as` the read-only
OpenCode agent it runs as. `"off": true` turns check-ins off on that worker.
Each one's verdict is in the worker's journal (`Checked in on …`), and a
stuck turn with no coordinator to wake shows under Needs you as
`… looks stuck`.

The decision model and agents go in the worker's config file. The model is
any TypeSafe System One API at `url`, such as Ollaya or Ollama on the worker,
with `UPKEEP_DECISION_API_KEY` when it needs one, Clef on Cloudflare Workers
AI with `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` and
`"provider": "cloudflare"`, or an LLM through OpenCode with
`"provider": "opencode"` and a `provider/model` model, for a worker without a
local model. `decisionsPerDay` caps how many heals a day the model chooses:
unlimited by default, 300 for `opencode`. Set one for a cloud model on a
shared or metered plan; past it, heals are left for you. The first agent is the default; with more than one, the model
picks by what each is `for`:

```json
{
  "heal": {
    "decisions": {
      "provider": "typesafe",
      "url": "http://localhost:11434",
      "model": "jev-latest"
    },
    "agents": [
      { "model": "provider/model", "variant": "high", "for": "Most fixes" }
    ],
    "sessionMinutes": 30
  }
}
```

`opencode` sets the OpenCode command (`opencode2` by default) and `repo`
Upkeep's own repository, for a heal that targets Upkeep.

`handOff` runs a command when a heal ends with a session that needs you,
such as a tool that parks it for another machine. It runs in the worktree the
agent worked in, with `{session}`, `{directory}`, `{name}` (the name `names`
gives the repository, or its own) and `{title}` filled in. If it fails, the
run log says so and the heal still needs you:

```json
{
  "heal": {
    "handOff": {
      "command": ["park-session", "{session}", "{directory}"]
    }
  }
}
```

Without a decision model, a lost run is retried and anything else is left for
you: the run is marked as needing attention on the dashboard, and its
repository's items on the Attention page show it.

A heal also reads the last five heals of the same job and target: when each
ran, what was chosen, how it ended, what it pushed and what it said. Both the
decision model and the agent see them, so a fix that didn't hold isn't tried
again blind.

### Triage

With the three `UPKEEP_TRIAGE_*` settings on the server, each failure that's
healed is sent to triage as an error, so the same failure groups into one
issue there. A heal reads the notes on that issue and on similar ones, and
both the decision model and the agent see how those went. When a fix is
pushed, the server resolves the issue with a note on what fixed it. A job
parked for a failure unparks once its triage issue is resolved, checked every
minute. Without triage, heals work the same, remembering only their own
earlier heals.

In the Home Assistant app, only the two tokens are needed when the triage
app from the same repository is installed and running: the server asks the
Supervisor for its address on startup and logs the one it uses.

## Changes

```bash
upkeep change timmo001/a timmo001/b --prompt "Move every workflow to the shared Bun CLI workflow"
```

`upkeep change` asks for one change across the repositories given, as a run
of the `change` job: a change that applies to several repositories is made
once rather than again in each. The worker checks them out side by side, as a
heal of several repositories does, and runs the last of its `heal.agents`, the
one for hard work, headless over them all with your prompt, with
`sessionMinutes` for each repository, up to four. The agent runs each
repository's checks and pushes each to its default branch on its own, never
opening a pull request. What it said last is the run's summary, with
its session on the run page to bring to the front. One that stopped, ran out of time or
asked for you is marked as needing you, and your answer in the Inbox goes to
a coordinator to carry on. A failed change is never healed.

```bash
upkeep change timmo001/a timmo001/b --prompt "Rename the CI workflow" --script "git mv .github/workflows/ci.yml .github/workflows/check.yml"
```

A change with `--script` is tried without an agent first. The worker checks
out each repository, runs the script there with `sh -c` (for up to 15 minutes
each), then the repository's `check` and `build` mise tasks where it has them,
and commits what changed with the prompt's first line as the subject. Only
once every repository has got that far does it push each one, so a script that
fails in one doesn't leave the change half landed. A repository the script
didn't change is left alone. When the script, the checks or a checkout fails,
nothing is pushed and the agent takes the change over as usual, told what the
script was and how it failed.

Any worker with `change` in its jobs takes the oldest waiting change once its
agent lane is free, as heals are taken, so several can wait at once. Only a
request with the same repositories, in the same order, and the same prompt as
one still waiting joins it rather than queueing another.

Every agent Upkeep starts is told to offer a change job, in the Inbox, for
work it finds beyond what it was asked for, such as a fix that belongs in
another repository, and to queue it once you say yes. The `upkeep` skill tells
agents on your own machines the same.

The same change can be asked for through the API, as the `change` command:
`POST /api/attention/commands` with `{ "kind": "change", "repos": [...],
"prompt": "...", "script": "..." }`, where `script` is optional. On the
dashboard, ask for a change across repositories directly in the chat; the
general agent queues the `change` job itself.

## Assist

```bash
upkeep assist https://github.com/owner/repo/issues/12 --ask "Find out why this fails on ARM and suggest a fix"
upkeep assist https://github.com/owner/repo/pull/34 --screenshots --tests
```

`upkeep assist` has an agent draft a comment for an issue or pull request, as
a run of the `assist` job. The agent works in a [devvm](https://github.com/devvmhq/devvm) VM
of its own, made from a fresh clone of the repository at its default branch
or the pull request's head, with no GitHub token. `assist.network` picks
devvm's network tier: `internet` by default, every public host, so the agent
can research, but never this machine or its network; or `allowlist`, only
GitHub's hosts for reading, the package registries, the model's provider and
the hosts in `assist.allow`. It reads the issue or pull request and its
comments from a file, as data, and writes the comment and any pictures or
videos. The VM is removed once its work is copied out, and at most
`assist.vms` run at once.

For a pull request, `--screenshots` has the agent build it and take before
and after screenshots of what it changes, with the base branch beside it,
plus a short webm video when something moves. `--tests` has it run the
repository's checks and report each command, whether it passed and its
counts. Either one makes `--ask` optional and gives the agent
`assist.evidenceMinutes`, 45 by default, instead of `assist.minutes`. The
draft names the commit it checked, and the VM gets Playwright's Chromium from
a devvm layer in `assist.layers`.

For an issue, `--details` has the agent look for its duplicates and related
issues and pull requests, read the code it touches and ask only for what's
missing. `--reproduce` has it follow the reported steps in the VM and end with
reproduced, not reproduced or can't be tried here, with what that would need,
as a VM is no stand-in for real hardware or a desktop session. `--triage`
brings in what [triage](#triage) has seen of the same failure on your
machines: the server searches it for the repository's name and the words the
issue gives in backticks, and replaces each machine's name with "machine 1",
"machine 2" and on before the matches reach the VM, so a draft can say how
many machines but never which. These also make `--ask` optional and get
`assist.evidenceMinutes`.

The worker checks the draft before it goes anywhere: it fails a draft that's
empty, over 60,000 characters, carries more than 10 pictures and videos or
any over 10 MB (25 MB in all), has what looks like a token or private key, a
line starting `:::`, or names the machine, its user or their home folder. A
draft that passes is held on the server and sent to the Plannotator Inbox in
the thread `Assist: owner/repo#12`, with a question to answer:

- **Approve** has the server post it as timmo001-bot, with a signature naming
  the model and the run. Only the server holds the bot's token, in
  `UPKEEP_BOT_TOKEN`, so a worker can't post anything you didn't approve.
  A draft waits for you as long as it takes, so the server reads the issue or
  pull request again first: if it was closed, new commits were pushed to the
  pull request, or comments were added or edited since the run read it,
  nothing is posted and you're asked again in the thread, to post it anyway,
  draft it again or drop it.
- **Send feedback**, with a note, drafts it again with your note, with the
  same agent.
- **Drop** ends it, posting nothing.

With `UPKEEP_BOT_AUTO_POST_FOR` set on the server, a draft for an issue or
pull request that login opened, in a repository it owns, is posted as soon as
it's held, without waiting for Approve. Its Inbox message says it was posted,
with the link, and asks **Keep it** or **Delete it**, which removes the
comment. A post that fails then, such as pictures on a private repository,
leaves the draft waiting for your Approve as usual, with why. `--hold`, or
the box of that name on the dashboard and in the extension, keeps one run
waiting for your approval anyway. The rule is the server's, as it holds the
bot's token, so a worker still can't have anything else posted.

Under the draft, the Inbox message lists the sites the VM reached and any it
was refused, from devvm's network log; they're never posted. The worker reads
the Inbox for your answer each minute and says in the thread what came of it.
A reply you write in the thread after the draft was posted, dropped or failed
is answered there too, saying nothing came of it and what to do instead. A newer draft for the same URL drops an older one still
waiting, and an assist already queued or running for a URL is returned
instead of a second. Pictures and videos can't be posted on a private
repository: they'd be uploaded where anyone with the link can see them. A failed assist is never healed.

Only a worker with `assist` in its settings takes assist runs:

```json
{
  "assist": {
    "agents": [
      {
        "name": "Sonnet",
        "for": "Most drafts",
        "model": "github-copilot/claude-sonnet-5.5",
        "variant": "high"
      },
      {
        "name": "Opus",
        "for": "research",
        "model": "github-copilot/claude-opus-5.5",
        "variant": "high"
      }
    ],
    "vms": 4,
    "minutes": 20,
    "evidenceMinutes": 45,
    "network": "internet",
    "secrets": ["github"],
    "layers": ["assist-browser"],
    "project": "/path/to/folder"
  }
}
```

The first agent is the default; `--agent` picks another by its `name`, its
`for` or its model. Adding or removing `assist` changes the jobs a worker
takes, so it drains and restarts on its own within a minute. `secrets` names
devvm secrets each VM uses, saved on the worker's machine with `devvm secret
set`: `github`, a fine-grained token that can only read public repositories,
lifts GitHub's rate limit for the VM's tools, and the VM only ever gets a
placeholder, which devvm's proxy swaps for the token on GitHub's hosts.
`layers` names devvm layers the VM gets instead of the
ones devvm's setup chose, such as one with a browser for screenshots.
`project` is the folder the Inbox files the threads
under. The worker needs devvm set up, with OpenCode signed in to the model's
provider, and the Plannotator CLI. The same assist can be asked for on the
job's page in the dashboard, from the [browser extension](#browser-extension),
through the MCP `run` tool, or through the API, as the `assist` command:
`POST /api/attention/commands` with `{ "kind": "assist", "url": "...", "ask":
"...", "evidence": ["screenshots", "tests"] }`, with `screenshots` and
`tests` for pull requests and `details`, `reproduce` and `triage` for issues.

### Browser extension

The `upkeep-git` package ships a Chromium extension. On a GitHub issue or
pull request, its button, or "Assist with Upkeep…" on the right-click menu of
the page or of a link to one, opens a popup: what to ask, Screenshots and
Tests for a pull request, and the agent. Draft queues the assist and links to
its run on the dashboard.

The extension holds no token. It asks `upkeep native-host`, which Chromium
runs through `/usr/lib/upkeep/native-host`, and that queues the assist with
the CLI's own `UPKEEP_SERVER` and `UPKEEP_ADMIN_TOKEN`, from
`~/.config/upkeep/admin.env` as Chromium starts it without your shell's
environment. Set it up once on each machine you use it on:

```bash
upkeep extension setup --browser-dir ~/.config/chromium
```

Without `--browser-dir`, it registers the host with the usual browsers whose
folders exist. Then in `chrome://extensions`, turn on Developer mode and use
Load unpacked on `/usr/share/upkeep/chromium-extension`. Its ID is fixed, so
each upgrade of the package updates it in place.

## Notes

Notes are what the agents working on a repository should know before they
start, such as a check that needs something running first. Each is for one
repository, for `upkeep` (agents working on Upkeep itself), for
`attention` (the attention agent's rules) or for `coordinator` (the
coordinator agent's own records). Every heal and change agent reads
the notes for the repositories it works on, and is told how to keep new ones.

An agent keeps a note with a line of `Note for <owner/name>: <the note>` in
what it says last, and the worker keeps it, marked as that run's. When a note
no longer holds, the agent says `Note out of date: <its id>: <why>`: the note
is flagged and asks you, under what needs you, whether to keep or drop it.
Agents keep reading a flagged note, with why, until you decide.

You and the agents' notes show on each repository's page, on the Jobs page for
Upkeep's and under **Agent rules** on the Attention page, where you add, edit
or delete them. A note can have an expiry date, after which it's kept but no
agent reads it.

```bash
upkeep notes list [scope]
upkeep notes add timmo001/kestrel "Its end-to-end tests need the mock camera server" --expires 2026-12-31
upkeep notes edit <note> --text "..." --expires never
upkeep notes delete <note>
upkeep notes keep <note>
```

## Tasks

A task is a piece of work handed to the coordinator agent. The coordinator
starts one when it takes the work on, keeps its state as it goes (`working`,
`needs-you`, `done` or `failed`) with a line on where it stands, and links
what belongs to it:

| Kind      | Ref                                            |
| --------- | ---------------------------------------------- |
| `thread`  | A Plannotator Inbox thread's ID                |
| `session` | An OpenCode session's ID                       |
| `pane`    | An hc terminal's address, such as `t7`         |
| `issue`   | An issue, as `owner/name#123` or its URL       |
| `pull`    | A pull request, as `owner/name#123` or its URL |
| `run`     | An Upkeep run's ID                             |

A session or pane link can say which machine it's on, by its name, which is
matched against hc's machines ignoring case. Linking the same kind and ref
again only changes that. A task that
moves to done or failed keeps when it ended, and `list` leaves it out unless
you give `--all`.

```bash
upkeep tasks list [--all]
upkeep tasks show <task>
upkeep tasks add "Fix the flaky sync" --summary "Reading the logs" --link pull=timmo001/kestrel#12
upkeep tasks edit <task> --state needs-you --summary "Waiting on which fix to take"
upkeep tasks edit <task> --clear-summary
upkeep tasks link <task> pane t7 --machine <machine>
upkeep tasks unlink <task> pane t7
upkeep tasks delete <task>
```

### Agent workers

A worker is an agent session the coordinator starts for part of a task, through
the `worker_*` tools. These are a different thing from Upkeep's own worker,
which runs jobs. A worker runs headless on an OpenCode service, on the
coordinator's machine or another machine whose Upkeep worker is connected to
the server, or in a terminal of Herdr Core (`hc`), which can also be on another
machine hc has added. Only OpenCode runs headless; in a terminal it can be
`opencode`, `pi`, `claude` or `codex`. Given a repository, a worker gets a new
worktree of the checkout on the machine it runs on, on a branch of its own
from the default branch; given a directory, it works there as it is. A pane
worker on another machine gets its worktree from that machine's Upkeep worker,
so on a machine hc has added that doesn't run Upkeep it needs the directory.

A coordinator made with **New** keeps the machine it runs on and an order of
machines for its workers. Each new worker starts on the first machine in that
order that's online, its own always counting as online, unless `worker_start`
is given a `machine`, which wins. Offline machines are skipped, and when none
in the order is online nothing starts and the result says so. A pane worker
goes to the first of them that can make its worktree, skipping any that
can't, and opens in an hc terminal there. A swarm's headless workers all start where
its first would, and its pane workers follow the order the same way. A
headless worker on
another machine is started and driven by that machine's own Upkeep worker,
through the server and the machine's channel, and the coordinator's watcher
follows it by that machine's session events rather than asking it over and
over. While its machine is offline it reads as `unreachable`, never gone, and
that machine's own watcher nudges it when it stalls. The coordinator itself
stays on its machine.

A headless worker is found by its OpenCode session, a pane worker by its
terminal's address or name, each with its machine when it's elsewhere. Given `task`,
`worker_start` links that to the task along with the calling session, so the
dashboard shows the worker under the coordinator in Sessions & subagents;
`swarm_start` does the same for each of its workers. When the caller's session
isn't known, only the worker is linked and the result's `note` says so.
`worker_focus` brings one to the front in the Herdr window on the
coordinator's machine: a pane worker's terminal is shown, and a headless one
is shown where a terminal already runs its session or gets a new Herdr space
running it, on its own machine through hc, as **Bring to front** does for a
session there.
Stopping one archives its session or ends its terminal.
Asked to remove its worktree too, Upkeep keeps the worktree when it has changes
that aren't committed or commits that aren't pushed, and says so.

### Chat

The dashboard's main view is a chat with the coordinator and any OpenCode
session (or child subagent) on OpenCode's background service, so it needs that
service running on the server's machine; the server finds it from
`$XDG_STATE_HOME/opencode/service.json`. Without it the page says OpenCode's
service isn't running here, and comes back by itself once it is. Other
machines' OpenCode is reached through their workers, as
[OpenCode on every machine](#opencode-on-every-machine) says.

By default the chat opens on Station's coordinator session
(`UPKEEP_COORDINATOR_SESSION` if set, or else the most recently updated
unarchived top-level `coordinator` session; with none, your first message starts
one named `Coordinator`). The session switcher in the header opens one
searchable tree of every session across every machine, labelled by machine, with
coordinators pinned first, project filter chips, and a toggle to include
archived and former sessions so any past session can be read and continued.
Each machine's sessions arrive as its worker answers, and a machine whose worker
is offline appears under **Offline** without holding up the rest. Claude Code,
Pi and Codex running in hc terminals on any machine appear in the same list too,
and can be read and typed into directly. Every action (chat, stop, compact,
model switch, rename, archive and Bring to front) goes to the machine the active
session lives on. **New** starts a new self-contained project session or
coordinator session with a standard title, and the rename button renames the
active session.

**Select sessions** in the panel's ⋮, or **Select all like this** in a row's
menu, ticks sessions to archive many at once. Its **Select** menu ticks for
you: sessions older than a day, three days or a week by their last update,
idle ones, workers that have finished, ones with the same title as a row, or
every session on one machine. Those never tick a session that's running a turn
or a coordinator with open tasks, though you can still tick them yourself.
**Archive** lists what goes before it archives them, each on its machine with
its subagents, and says which couldn't be. Esc or **Done** leaves without
archiving.

The sessions jobs' agents work in archive themselves, with their subagents,
once their run is resolved: it finished, and nothing on it waits for you, such
as a run left needing you, a failure still being healed, a held Shepherd fix,
or a proposal or skill change still open. One settled later, by **Dismiss**, a
later run passing or your answer, goes on the next sweep. The server sweeps
each machine once a minute and as soon as its worker connects. It never
archives a coordinator, a session linked to a task (a coordinator's worker,
or one you took on), one with a turn running, or one no run knows.

When the side panel is open and tall enough, the open session sits at its
foot: its title, state, model and variant, agent, project and branch, folder
and linked task. **All details** there, or the context chip in the header,
opens the full details sheet, which adds context use, cost, message count,
times, provider, parent or coordinator, subagents, workers and the session ID.
When the panel is hidden, a drawer, or too short, the session menu's **Session
details** opens the same sheet instead.

The page draws straight away and loads in parts: the chat bar, composer and
panel show at once, and each part still waiting on the server holds its place
with a placeholder shaped like it, such as message bubbles for the
conversation and rows for tasks and threads. Switching sessions, or opening a
task, thread or Capture over the chat, redraws only what changes: a session
first opened shows placeholders in the conversation alone, and one already
opened in the tab shows at once while it refreshes in the background.

Assistant turns stream live with collapsible reasoning rows and grouped tool
calls (expandable to each tool's input, output and errors). The composer
supports pasting, dropping and picking images and files up to 20 MB, switching
the session's model and reasoning variant (grouped by OpenCode's saved
**Favorites** and **Recent** lists from `$XDG_STATE_HOME/opencode/model.json`,
then by provider name, with saved preferred variants and the active model
focused on open), compacting history, and steering (`Enter`) or queueing
(`Alt+Enter`) follow-ups while the agent works; `Esc` stops the active turn. A
task or Inbox thread a reply names is a link: a task opens in a sheet over the
chat with resolved worker titles, live status and one-click attach into the
chat, and a thread opens in the published Inbox.

In a task's sheet, the coordinator that started it sits under its own
**Coordinator** heading, and every worker shows under **Workers** as its own
row, those still going first and the finished ones after. Each one whose
session is on the server's own OpenCode shows a preview of its chat under its
row: its latest few messages and the step it's on, drawn as the chat draws them
and updating as it streams. **Show more** opens more of the conversation,
scrolled inside the sheet, so you can follow a worker without leaving the chat
you're in; **Chat** still takes it over. A preview reads only the latest few
messages (`GET /api/chat` with a `limit`), and follows the chat while the sheet
is open, on the page's one chat events connection beside the main chat, so
however many workers are running the page holds one connection for its chats.
A finished worker has nothing new to stream, so its preview reads the chat once.
Workers in panes on other machines show their row alone.

**Issues** in the chat bar (and **Launch an issue** in the quick search menu and
empty-state starters) opens a sheet listing open GitHub issues across all
tracked repositories, filterable by repository and searchable by title, number,
repository or label. Issues already linked to an open coordinator task show its
status with a shortcut to that task's sheet. Picking an issue lets you add
optional guidance and press **Launch in coordinator**, which creates a working
task linked to the issue, prompts the general agent to take it on and decide how
many workers it needs, links the coordinator's session to the task and switches
the chat straight to it. Issues on the Attention page launch through the general
agent the same way.

**Settings** in the panel's Upkeep block opens a dialog for how the chat shows
the agent's work: **Open thinking while it streams** and **Open tools while they
run**, both on by default. A change applies at once, is kept on the server at
`GET` and `PUT /api/settings`, and reaches every open tab and device live. A
click on a block still wins over the setting.

The server reads open issues from GitHub's GraphQL search API with the GitHub
App's token (falling back to `gh auth token` when no App is configured) and
caches results in memory for 2 minutes unless refreshed. The API is
`GET /api/chat` (with optional `?session=`), `GET /api/chat/sessions`,
`POST /api/chat/sessions` (with the `machine` it runs on and the `machines`
order its workers start in), `PATCH /api/chat/sessions/{id}`,
`POST /api/chat/sessions/archive` (a list of sessions, each archived on its
machine with every subagent under it, answering with the ones that couldn't
be),
`GET /api/chat/models`, `POST /api/chat/messages`, `POST /api/chat/model`,
`POST /api/chat/compact`, `POST /api/chat/stop`, `GET /api/chat/events`,
`GET /api/tasks/sessions` for resolved task workers, and `GET /api/issues`
(with optional `?repo=` and `?refresh=true`) plus `POST /api/issues/launch`.

### Connecting an Inbox

Upkeep reaches the Plannotator Inbox two ways, because Plannotator lets no
agent answer for you.

As the general agent, the server runs `plannotator inbox call` on its own
machine, so `plannotator` has to be on the server's `PATH`.
`POST /api/inbox/agent/read_thread`, `/search` and `/send_message` take the
tool's arguments as their body and answer what the tool answers. A search looks
in every project unless `all_projects` says otherwise, which also covers the
machines that Inbox is linked to. Without `plannotator` they answer
`InboxUnavailable`, and a refusal comes back as `InboxRefused` with the tool's
own code.

To answer threads as you, Upkeep connects to an Inbox as a linked machine. On
that machine run

```sh
plannotator inbox link --offer --tailscale
```

and send the `plannotator://link?…` line it prints within 10 minutes:

```sh
curl -X POST "$UPKEEP_SERVER/api/inbox/pairings" \
  -H "Authorization: Bearer $UPKEEP_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"link": "plannotator://link?v=1&id=…&secret=…"}'
```

For the Inbox on the server's own machine `--tailscale` can be left out: it's
reached on loopback. A link's tailnet address is used only when it's a
`*.ts.net` name. The token that Inbox gives is kept in the server's store and
never leaves it. Connecting the same Inbox again replaces the old connection.
Nothing in the Inbox's own settings changes.

`GET /api/inbox/pairings` lists the connected Inboxes and how each one's line
stands. `GET /api/inbox/pairings/{id}/threads` gives its threads by section, and
`GET …/threads/{thread}` gives one thread as its door has it.
`POST …/threads/{thread}/seen` and `POST …/messages/{message}/picks`,
`/reply` and `/resolve` pass their bodies on as you, with an
`idempotency_key` added when there's none. These reads and writes reach only
an Inbox whose line is online: one that's offline, still connecting or
unlinked answers 503 at once, rather than holding the request until its door
times out. `DELETE /api/inbox/pairings/{id}`
unlinks: that Inbox is told to forget Upkeep, and Upkeep forgets it either
way, saying `told: false` when it couldn't be reached. The server follows each
connected Inbox's events and says when one changed on
`GET /api/status/changes`, as the `plannotator` topic with the Inbox's id as
`pairing`.

A door serves only its own machine's threads, so answering a thread kept on
another machine needs a connection to that machine's Inbox too.

## Shepherd

Shepherd looks after the pull requests you hand it: CI, checks, reviews and
conflicts, fixed in a worktree of its own from a copy of the session you
pushed from. It never merges by itself. The design and what's built so far are
tracked in [timmo001/upkeep#113](https://github.com/timmo001/upkeep/issues/113).

Shepherd is opt in: a pull request joins only when you hand it over, never by
itself. It joins with `upkeep shepherd add`, given its URL,
`owner/name#123`, or `owner/name:branch` for a pushed branch with no pull
request yet, which joins once one opens for it. `--session` and `--export`
hand over the OpenCode session it was pushed from and its export, which the
server keeps until the pull request is merged, closed or removed. Adding one
again updates it, so every push sends the latest session. `--theirs` marks
someone else's pull request you pushed to: it starts at Strict and asks you,
through [`notify.ask`](#notifications), to pick a setting or remove it.

Each repository has a setting, and each pull request takes its repository's
unless you give it its own:

| Setting   | How much it does without asking                       | Starts on                                               |
| --------- | ----------------------------------------------------- | ------------------------------------------------------- |
| Hands-off | Everything                                            | Only repositories you pick                              |
| Light     | Shows the bigger fixes, asks only to turn people down | Your own: owned by your login, or tracked on the server |
| Standard  | Asks about changes in behaviour                       | Home Assistant's                                        |
| Strict    | Asks about anything past the routine                  | Everything else                                         |

```bash
upkeep shepherd list
upkeep shepherd add https://github.com/owner/name/pull/123 --session <id> --export session.json
upkeep shepherd add owner/name:my-branch
upkeep shepherd level owner/name#123 standard
upkeep shepherd level owner/name hands-off
upkeep shepherd level owner/name#123 default
upkeep shepherd stop owner/name#123 --reason "Waiting on a design call"
upkeep shepherd resume owner/name#123
upkeep shepherd remove owner/name#123
```

### Holding a stack while you work on it

Shepherd works on every layer of a GitHub stack, so a session rebasing or
editing the same stack would work on top of it, or under it. Before it starts,
the session holds the stack with `upkeep shepherd hold <pr>`. That stops
Shepherd on every layer, waits for a fix Shepherd is already running to end
(30 minutes by default, `--wait` to change it), and prints what that fix
pushed, so the session fetches it first. It exits 124 when a fix is still
running after the wait.

A hold belongs to the session in `--session`, or `$OPENCODE_SESSION_ID`, and
shows as the pull requests' stop reason. The session's next push through
`dot git commit --push` lets go of its holds, and so does
`upkeep shepherd release`, such as after a `gh stack push` with no commit. Your
own stops, and other sessions' holds, stay as they are.

```bash
upkeep shepherd hold owner/name#123
upkeep shepherd release
```

### What Shepherd notices

The `shepherd` job reads what happened on each pull request every 5 minutes,
and at once when one is added or a [GitHub event](/events) arrives for it. A
branch waiting for its pull request looks for one, and one that merged or
closed is let go, with everything kept of it. Each open one is glanced at,
then read in full only when it moved: a new head or a change in its checks,
a notification about it since the last read, an App event, or never read
before. Your notifications are read conditionally and kept between runs, so a
quiet pass costs none of the rate limit.

A full read notices each failed check on the head (only the latest run of
each, so a check a newer run superseded doesn't count), each review asking
for changes or saying something, each unresolved thread someone else spoke
last in, each comment since Shepherd took the pull request, and a conflict
with the base branch, which GitHub sends no event for. Copilot's review
summary that says "No open issues" doesn't count, as it posts one after each
push and has nothing to fix. A conflict waits while a fix that may settle it,
such as one that merged the base, is held for your answer; if it's still
there after you answer, the next read brings it again. Each is kept once, by
what it is. Shepherd acts only on what you, people with write access,
Copilot and the bots in the worker's `shepherd.trusted` say; anyone else's is
kept to show but never acted on.

```json
{
  "shepherd": { "trusted": ["renovate[bot]"] }
}
```

`upkeep shepherd watch` follows a pull request's checks and reviews until
they settle, a line for each as it comes, and `upkeep shepherd reviews`
prints its checks, reviews and every unresolved thread once. Both take any
pull request, not only Shepherd's, and replace `dot pr watch` and
`dot pr reviews`. `watch` exits 0 when everything passed, 1 on a failed
check, 3 when `--stop-on review` or `--stop-on failure` stopped it early, and
124 when it ran out of time.

`upkeep shepherd events` shows what Shepherd noticed on one of its pull
requests, newest first, with what it won't act on because it came from
someone untrusted, and each fix it made. The dashboard's
[Shepherd page](#dashboard) shows the same as each pull request's timeline.

```bash
upkeep shepherd watch owner/name#123 --stop-on review
upkeep shepherd reviews https://github.com/owner/name/pull/123 --json
upkeep shepherd events owner/name#123
```

### How Shepherd fixes

Trusted events waiting on a pull request queue a `shepherd-fix` run. Each
run takes the pull request that's waited longest, one fix per pull request
at a time; anything that comes in while it works waits for the next fix.

A pull request in a stack, one merging into another's branch, brings every
other Shepherd pull request in the stack into the same run, bottom first,
with everything waiting on each, and no other fix runs on the stack until
it ends. A stopped one comes along only to be kept in step. One agent sees
the whole stack and fixes each thing on the layer its code is on, bottom
first. Upkeep then rebases each layer above onto the one below, from that
layer's old tip so only its own commits move, and decides the stack once, by
its strictest row: it goes up in one atomic push, each layer leased on the
tip GitHub had, or is held whole for one approval. A push GitHub refuses, as
a layer moved there meanwhile, pushes nothing and the next fix starts from
what's there. Stacks never go up through `gh stack push`, which forces
without a lease. A stack that isn't a GitHub
stack, or is on a fork, is fixed one pull request at a time in the same run.
The fix works in the pull request's own worktree, at its branch's tip,
reused by each fix and cleared once the pull request is done or no fix has
used it for a week. A pull request from a fork is checked out from its head
on the base repository and pushed to the fork, reached the way origin is.
One whose fork doesn't let maintainers push, and isn't yours, stops and says
so, and so does one whose fork is gone. A fork's branch always takes a merge
commit, as gh stack works on the base repository's branches.

Code does what needs no agent first, and what it did goes up once at the end
of the fix, even when the agent's fix is held:

- A conflict with the base, the base moving under a stacked pull request, or
  a branch GitHub says is behind brings it up to date. A pull request in a
  GitHub stack, the bottom one into the default branch too, is rebased with
  `gh stack rebase`, or by hand when gh stack fails, doesn't know every open
  layer or meets a merge commit: each layer onto the one below, with merge
  commits dropped, as GitHub merges a stack only with a straight history. A
  rebase that stops on a conflict goes to the agent to finish, with the
  commands left to run. A rebase is told in the fix's report, never asked
  about; only a fix that changes what the code does is. Anything else takes a
  merge commit. A merge whose only conflicts are in lockfiles (Bun, pnpm, Yarn or
  npm) takes the base's and installs again. Open pull requests are never
  rebased or force-pushed otherwise.
- A failed format check runs the repository's formatter, a mise `format`
  task or a package `format` script.

The rest goes to an agent in a copy of the session the pull request was
pushed from: forked on this machine, or imported from the server's export
first, and reused by later fixes. Without a session, it starts from a
write-up of the pull request. The worker's `shepherd.agent` sets the model and
variant every fix runs on, moving a copy of your session onto it too; without
it, a copy keeps whatever model it had, and a fix with no session takes the
first of `heal.agents`.

```json
{
  "shepherd": {
    "agent": { "model": "github-copilot/claude-opus-5.5", "variant": "high" }
  }
}
```

The agent is
told which session it's a copy of and which worktree, branch and pull request
it's on, and for a stacked one, every pull request in the stack and which
layer it's on, so it keeps each fix to its own layer, and never creates, switches or removes worktrees. It commits each
fix without pushing and picks the fix's row from the table. With
`heal.decisions` set, the decision model's first read of each item's row is
in its prompt, as one input it checks against the code rather than the
answer. The rules can
only move the fix to a stricter row: 60 or more lines or 3 or more files, by
its own commits, or a change to selectors, types, config or translation
keys, and a row it didn't name properly counts as the strictest. Ship and
Show push it, merging in anything pushed meanwhile rather than forcing, or a
stack's in its one leased push; Ask and a follow-up hold it, kept by a ref
under `refs/upkeep/shepherd/`.

The agent works by the `upkeep-shepherd-fixing` skill in this repository's
`skills/`, which the worker builds into its prompt: triage each item against
the code, read every reply in a thread, and the rules for turning things
down. Copilot's findings are fixed only when they're a real bug in the pull
request's own code; the rest are answered in a sentence and resolved. A
session reused by later fixes is told the skill once, not on every fix. A
repository can add its own rules for pull requests as a `steward`
skill, at `.claude/skills/steward/SKILL.md` with a link to it from
`.agents/skills/steward`; the agent reads it first when it's there.

```markdown
---
name: steward
description: How pull requests in this repository are fixed and answered.
---

- Run `mise run check` before committing.
- Snapshot tests are updated with `mise run test -- -u`, never by hand.
```

A pull request stops and waits for you when the agent says to, such as
Copilot contradicting itself, or after three fixes in a row fail. A push to a
pull request that others are stacked on brings each of those up to date in
turn. `upkeep shepherd resume` starts it again.

A stop Shepherd makes on its own is asked about in the Inbox, after the fix's
report and in the same thread: **Stopped**, with the reason, and Resume or
Keep stopped. Resume has it take up what came in while it was stopped, and a
note you add goes to the next fix. A note on its own, with no choice, resumes
it too. Resumed some other way first, the question is withdrawn and the
thread told. One you stop yourself isn't asked about.

### How Shepherd reports

The worker that made a fix reports it in the Plannotator Inbox within a
minute, in a "Shepherd: owner/name#123" thread it opens and keeps for that
pull request. It never writes in the thread the pull request was pushed from,
which stays the pushing session's, and the fix's agent, working in a copy of
that session, is told not to post either. A linked machine's thread can be
read but not written to, so when a later fix runs on another machine, it opens
that machine's own "Shepherd" thread. Plannotator's ship log can't be used, as only a Ship you start in the Inbox
has one, so each fix is a message:

- **Ship** is one line, with its commit and the first line of what the agent
  said.
- **Show** is the same line, with links to its run on the dashboard and to the
  agent's session, and its patch attached.
- **Ask** with a commit, on one pull request or a stack, is a guided review of
  its diff, as any change for review is: it says what's held and why (with a
  line for each layer on a stack), what the agent did and checked, and the same
  links, and its Approve pushes it while Send feedback sends it back with your
  notes and comments. Drop is on the Shepherd page. One whose guided review
  can't be posted says the same with the patch attached, then asks: Approve,
  Send back or Drop. One that changed nothing, such as turning a person's
  comment down, asks Agree, change nothing or Send back.
- **Follow-up** asks Fix it here or Leave it. Opening an issue or a pull
  request for it is yours to do for now.

No message carries a diff of its own. A stack's fix is one message, in the
first of its pull requests' Shepherd threads it can write to, with a line for
each layer saying what it got; a Show or fallback Ask carries each layer's own
commits in its attached patch, under its name. The run link opens the fix's run
page in Upkeep, where you can bring its session to the front.

Once a pull request Shepherd looks after merges or closes, Shepherd lets it
go and says so in its threads, **Merged** or **Closed**, then archives them,
as nothing waits on you: Shepherd's own and the thread it was pushed from.
Each worker tries the threads on its own machine. One that
no worker could tell there within 10 minutes, or with no thread, goes in the
"Upkeep: merged pull requests" thread instead, which is archived the same
way.

Each fix report names the model and variant its agent ran on, as
`provider/model#variant`, read from the session after the fix, since a copy
of your session keeps whatever model it had unless `shepherd.agent` is set.
The Shepherd page shows it too,
with links to the Inbox threads: the one the pull request was pushed from,
Shepherd's own, and each fix's. A link shows when the worker that keeps the
thread has its Inbox published on the tailnet, which each worker reads from
`plannotator inbox status` and tells the server. A run that needs you links
its Needs you thread the same way, and `upkeep status` carries the link.

You can answer in the Inbox or on the dashboard's Shepherd page, and the first
answer stands. The worker that holds the fix acts on it within a minute and
says what came of it in the same thread:

- **Approve** puts the held commit on the branch's tip in the pull request's
  worktree and pushes it, once no fix is under way there: merged onto it for
  a pull request on its own, or reapplied for a stacked one, as a merge would
  break the stack's straight history. A stack's is approved once: every layer
  it changed goes up in one atomic push, each leased on the commit the fix
  started from. When a layer moved on GitHub since, the fix is reapplied on
  the stack as GitHub has it, the layers above are brought into step, and it
  goes up with a note saying so. Reapplying never changes what the fix does:
  when code judges it would change a file's behaviour, or it no longer
  applies, or the pull request merged or closed first, nothing is pushed and
  it says why.
- **Send back**, or Send feedback on a guided review, gives the next fix your
  note, starting from the held commit, so the fix is decided again with what
  the agent changes.
- **Drop** lets it go, and the ref it was kept by goes too.

### What Shepherd says on GitHub

The agent ends with a line for each review, thread or comment it took up,
and once the fix lands (pushed as Ship or Show, or once you approve it) the
worker says it on GitHub:

- A fix that does what was asked gets no reply, and its review thread is
  resolved.
- A short reply goes as you, only to turn something down, to explain a fix
  that differs from what was suggested, or to answer a question.
- Test results never go on GitHub, even when a comment asks for them: CI
  shows them. What the agent checked stays on the run and in the fix's
  Inbox report.

A held fix that changed nothing, such as turning a comment down, says its
replies once you choose Agree, change nothing. Sent back, what it took up
comes back to the next fix with your note.

### Working hours and pausing

A pull request on one of your work sites (the worker's `attention.work`,
such as `github.com/home-assistant`) waits for working time, as the worker's
`attention.workTime` check says it, such as `dot work-time`, which knows
your holidays too. Outside it, the pull request isn't read or fixed, and its
state is **Outside working hours** until working time is back. Without a
work-time check, nothing waits.

A repository or a pull request can be an exception: **Working hours only**
or **Any time**, from its row or page on the dashboard, or
`upkeep shepherd hours`. A pull request's own hours win over its
repository's, and those over where its work sites put it.

**Pause Shepherd** at the top of its page, or `upkeep shepherd pause`, stops
all of it: no pass reads anything and no fix starts until you carry on
(`upkeep shepherd carry-on`). Your answers to held fixes still go through.

```bash
upkeep shepherd hours home-assistant/core#123 any
upkeep shepherd hours timmo001/upkeep work
upkeep shepherd answer <run> send-back --note "Keep the old name"
```

Each pass then clears (marks done) your notifications about a pull request
Shepherd has handled, read or not: one it read since they came, with nothing
trusted waiting for a fix, none under way, and not stopped. So a review
leaves your inbox once Shepherd has acted on it. That includes ones about
your own replies, comments from people it doesn't act on, which its Shepherd
page still shows, and the "workflow run failed" ones for its branch.

## Jobs

| Job                 | Runs             | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `releases`          | Every 6 hours    | Reads the latest release of each repository I own tracked for it, skipping forks and archived ones, and queues the jobs that run on a new one. A first sighting is only recorded.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `unreleased`        | Every 15 minutes | Compares each repository tracked for it with its last stable release, classifies every change by its policy and suggests the release it needs, for the Releases page. See [Releases](#releases).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `watch`             | Hourly           | Reads the last 48 hours of commits on each tracked repository's default branch for Activity, which keeps each once: your own, merged Renovate and Dependabot updates, and anyone else's. It also reads each repository's title, and its [name](#names) when the worker opts in. See [Dashboard](#dashboard).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `labels`            | Daily at 04:00   | Brings each repository's labels in line with groundwork's conventions. Old names are renamed in place through aliases, so issues keep their labels. A label the conventions don't know is deleted when nothing uses it, and otherwise left and listed in the log.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `bump`              | On a new release | Rolls the release out to the repositories that use it, found through code search: workflow and action pins of the released repository, and `package.json` dependencies on the packages it publishes. Each one is checked, pushed to its default branch and its CI watched. Pin consumers start at once and npm consumers as their packages land; four are checked and pushed at a time, and watching CI doesn't hold one of the four.                                                                                                                                                                                                                                                                                                                                                                       |
| `heal`              | On a failed run  | Fixes a failed or lost run: retries it, hands it to an agent, parks the job or asks. See [Heals](#heals).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `notifications`     | Every 15 minutes | Dismisses GitHub notifications for Renovate and Dependabot pull requests that have merged, in the repositories tracked for it. Anywhere, it marks read the notifications of any other pull request that merged (unless it mentions you), read ones from the last two days too, and keeps them on GitHub so you can still see what went in. It dismisses unread ones only bots (such as Copilot's reviews) and you have been on since you last read them. A mention of you, a review asked of you or an assignment is never dismissed as bots' activity. People's merged pull requests are told in the "Upkeep: merged pull requests" Inbox thread, which is then archived; Shepherd's own are left to Shepherd. It logs each one; a thread that changed since it was read is left, and anything else stays. |
| `stalled-updates`   | Hourly           | Takes over Renovate and Dependabot pull requests whose checks failed: squashes each onto the default branch, checks it, pushes it and closes the pull request. See [Stalled updates](#stalled-updates).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `drift`             | Every 6 hours    | Checks each repository's `tooling.yml` against the latest releases of its tools, pushes the pin moves that need no review, and fails with what to review for the rest. See [Drift](#drift).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `drift-review`      | On request       | Hands each repository tracked for `drift` to an agent, through a heal, to review as a whole against the current release of every tool in its `tooling.yml`: what it's still missing, not only what changed since the last review. See [Drift](#drift).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `sources`           | Every 6 hours    | Checks the sources each repository's `tooling.yml` follows, such as specs, design systems and docs, and queues a `source-review` for each repository with a changed one, a few a day. See [Sources](#sources).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `source-review`     | On a change      | Has an agent read a repository's changed sources against it: it sends what it learned to the wiki, keeps the source list current and proposes what the repository should change. See [Sources](#sources).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `sources-review`    | Monthly, the 1st | Marks every source of every repository following any for a full review, against all it says rather than what changed, and queues the reviews a few a day. See [Sources](#sources).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `proposal`          | On your answer   | Builds an approved proposal in a worktree, or lands its held patch, then checks and pushes it; or rewrites it with your note. See [Proposals](#proposals).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `branch-drift`      | Daily at 05:00   | Keeps each branch with a `.dot-branch.yml` in step with the branch it follows, on a push to any branch too: an agent rebases each one that's behind, parents first, and the worker pushes it with a lease. See [Branch drift](#branch-drift).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `sync`              | Every 3 hours    | Runs groundwork's sync over the apps with a `sync.json`: carries their QML edits back to groundwork, copies its changes out, then checks and pushes each one. See [Sync](#sync).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `deps`              | Every 6 hours    | Reads each repository's Renovate config, presets and all, without running Renovate, and logs the groups of updates it would open with who owns each: Renovate when it runs and automerges the group, otherwise Upkeep. In the repositories set to apply, it applies, checks and pushes Upkeep's groups, as a dry run by default.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `ci`                | Every 3 hours    | Reads the latest CI on each repository's default branch, runs the checks of a red one here and fails with both, so a heal fixes it forward. See [CI](#ci).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `skill-consumers`   | Every 3 hours    | Syncs the shared skills into the repositories listed in the skills repository's `consumers.yml`, through its own `skill-maintenance`. See [Skills](#skills).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `skill-updates`     | Hourly           | Pushes the shared skills' updates that need no review, and starts a `skill-change` for each that needs an agent. See [Skills](#skills).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `skill-change`      | On request       | Has an agent change a skill and holds its commit as a patch for your approval, or lands, revises or starts again on a held change, or opens an agent on one. See [Skills](#skills).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `wiki`              | On an entry      | Files the entries agents and you send with `wiki_add` into the wiki, then checks, commits and pushes it. A half-hourly run catches an entry whose run was lost. See [Wiki](#wiki).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `wiki-survey`       | On request       | Has an agent read a repository whole, its code, docs, commits and pull requests, and write its pages in the wiki and the pages of the sources it uses, marking what it couldn't find as gaps. An agent asks for one after a change that reshapes a repository, or you do, with instructions as a head start. See [Wiki](#wiki).                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `change`            | On request       | Has one agent make a change you asked for across several repositories in one session, checking and pushing each on its own. Never healed. See [Changes](#changes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `assist`            | On request       | Has an agent in a VM of its own draft a comment for an issue or pull request, and holds it for your answer in the Inbox before timmo001-bot posts it. Never healed. See [Assist](#assist).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `attention`         | Every 15 minutes | Reads the open pull requests, issues and notifications that involve you, the open ones on tracked repositories and the worker's own searches, with GitHub's signals for each, for the Attention page. See [Attention](#attention).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `timeline`          | Every 15 minutes | Reads the events of each tracked repository and your own, and the timelines of your issues and pull requests elsewhere that changed, for the Activity page. Each read is conditional, so what hasn't changed costs nothing. See [Dashboard](#dashboard).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `catch-up`          | Every 15 minutes | Sorts what changed since you last caught up into areas, checking items against an area's paths or topic, for the Catch up page, 5 minutes after each read of activity. Refresh runs it too when something isn't checked yet. See [Catch up](#catch-up).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `shepherd-fix`      | On request       | Fixes what came in on one of Shepherd's pull requests, in its own worktree from a copy of the session it was pushed from, pushing what its setting lets it. See [How Shepherd fixes](#how-shepherd-fixes).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `shepherd`          | Every 5 minutes  | Reads what happened on the pull requests Shepherd looks after, from your notifications and the App's events: failed checks, reviews, comments and conflicts, and which merged, closed or opened. See [Shepherd](#shepherd).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `attention-context` | Every 3 hours    | Asks an agent for a short note on each Attention item that changed, naming what it waits on, and what to do about your comments. A comment also queues it. See [Attention](#attention).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `attention-review`  | Hourly           | Asks an agent for a write-up of each pull request in the review queue with a new commit, up to 8 a run, highest priority first, and whether a maintainer's call comes first. See [Attention](#attention).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `command`           | On request       | Does one thing the dashboard asks, such as mark a notification read. A failed command shows on its run and is never healed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `dotfiles`          | Hourly           | Pulls the dotfiles on every worker, rebuilds `dot` and stows them. See [Machines](#machines).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `skills`            | Hourly           | Moves every worker's shared skills to the latest main and relinks them, reloading agents when they changed. See [Machines](#machines).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `repos`             | Every 30 minutes | Pulls the tracked repositories on every worker that are behind and have no work in progress. See [Machines](#machines).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `tools`             | Daily at 05:10   | Installs and upgrades every worker's mise tools. See [Machines](#machines).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `plugins`           | Daily at 05:20   | Updates every worker's agent plugins, reloading agents when they changed. See [Machines](#machines).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `first-party`       | Hourly           | Upgrades every worker's packages from the signed first-party Arch repository without a password, and restarts the services still running an old binary. See [Machines](#machines).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `containers`        | Daily at 02:00   | Updates every worker's containers to their newest images and prunes old ones. A machine without containers has nothing to do. See [Machines](#machines).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `gh`                | Daily at 02:05   | Installs missing gh extensions and upgrades the rest, on the workers that list it. See [Machines](#machines).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `packages`          | Daily at 02:10   | Installs the packages from the dotfiles' package lists that aren't installed, on the workers that list it. See [Machines](#machines).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `system`            | Daily at 02:15   | Upgrades the system packages and removes what's no longer needed, on the workers that list it. See [Machines](#machines).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `clean`             | Daily at 02:50   | Removes old caches and logs, on the workers that list it. See [Machines](#machines).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

With [GitHub events](/events) set up, `bump`, `watch`, `sync`, `deps`,
`drift`, `ci`, `skill-consumers` and `first-party` also start seconds after
the release, push or workflow run that concerns them, and the schedules above
catch what an event misses. That's why `releases`, `watch`, `sync`, `ci` and
`skill-consumers` run at a catch-up pace: in two weeks of events, their
scheduled runs found nothing an event hadn't already started.

A job whose scheduled time passed while the server was down, such as during
an upgrade, runs once as the server starts, rather than waiting for its next
time.

The `labels` job reads the conventions from a groundwork checkout, set by
`UPKEEP_GROUNDWORK` on the worker, running its CLI with the checkout's pinned
Bun through `mise exec`.

### Machines

The machine jobs keep each worker's own machine current, so nobody has to run
`dot up`. Each runs one `dot up` stage headless, `dot up <stage> --json`, and
reads what it did from the JSON it prints. A machine job's ID is its stage,
such as `dotfiles`, and the dashboard and notifications name it by the command
it runs, `dot up dotfiles`. Unlike the other jobs, they run once on each worker that asked for
work in the last half hour and runs the stage, rather than once overall: the
server queues a run for each worker whose latest run of the job is older than
the job's last scheduled time. It checks once a minute, so a worker that was
off catches up when it comes back, and running a job by hand queues it on
every live worker that runs it.

A worker runs every stage by default, except the opt-in ones, which only run
on the workers that list them: `system`, which needs root set up for it on
the machine, `clean`, which deletes files, and `gh` and `packages`, which only
some machines' `dot` has, a headless server's for now. A server that lists
`containers`, `gh`, `packages`, `system` and `clean` along with the rest
runs everything an interactive `dot up` does, so nobody has to. `machine` in its
settings changes that: `stages` lists the stages it runs, and `schedules` moves
a stage to a cron of its own on that worker, leaving the others on the job's
schedule:

```json
{
  "machine": {
    "stages": ["dotfiles", "skills", "tools"],
    "schedules": { "tools": "30 4 * * 0" }
  }
}
```

A stage left out of `stages` is never queued on that worker, and its runs
already queued there are dropped. A stage the worker doesn't know, or a cron
that won't parse, stops it starting and says why. The worker reads these
settings once as it starts and tells the server with each ask for work, so a
change needs a restart.

A dotfiles pull is applied by `dot up stow` and `dot up herdr` straight after
it. When a stage changed skills or agent plugins, the job runs `dot up agents`
after it, which reloads running agents. A worker without `dot` skips them. A
worker puts `~/.local/bin` first on its `PATH` when it's missing, as under a
user service that starts before the session's `PATH` is set, and logs which
`dot` and `opencode2` it found. A `dot` that isn't the dotfiles CLI, such as
Graphviz's, fails the stage and names the binary found. A
failed stage fails its run, which shows on the dashboard and is never healed.
A stage still failing on a worker 3 hours after its first failure there, at
least twice, such as on a lock something else on the machine holds, needs you:
one Needs you item per job and worker, such as `dot up first-party keeps failing
on station`, with the latest error. A run of it there that passes settles it.
The Jobs table shows each worker's latest run of each one.

`first-party` runs `dot up first-party`, which upgrades the packages from
the signed first-party Arch repository through a root unit that the worker's
user may start without a password. Each package's own install script restarts
its user service, except `upkeep-git`'s: it sends the worker a SIGHUP, and the
worker drains. It takes no new runs, finishes the ones it has, this one among
them, and exits with 75, which `upkeep-worker.service` restarts on the new
binary. A worker up less than 15 minutes waits until then to start draining,
so several upgrades in a row restart it once. While a run in another lane
holds the drain, such as a bump or an agent, the quick and checks lanes keep
taking runs, as theirs take seconds; they stop once that run ends. A drain
waits 2 hours at most, so a run that
never ends doesn't hold up every other job: what's still going then is
interrupted, and the server puts it back at the front of the queue. A run interrupted a second
time fails. `systemctl --user reload upkeep-worker` drains it the same way, so
reload it rather than restart it; a stop or `systemctl --user restart` still
cuts its runs off. A successful publish in that repository queues it on every worker straight
away.

A worker the server refuses as [older than itself](#workers) can't take that
run, so it runs `dot up first-party` itself, at most every 15 minutes, until
the upgrade restarts it on a version the server takes. `machine.selfUpdate`
runs another command in its place, for a worker installed some other way:

```json
{
  "machine": {
    "selfUpdate": ["/home/you/.local/bin/upkeep", "self-update"]
  }
}
```

Once that command succeeds, the worker drains and exits with 75 as above, so
its service restarts it on the new binary. It only restarts once it's been up
15 minutes, so an update that brings nothing newer doesn't restart it over and
over.

`machine.command` runs `dot` some other way: the job runs the command with
`up <stage> --json` after it, `["dot"]` by default. With an SSH prefix, a
worker keeps another machine current, one without a worker of its own:

```json
{
  "machine": {
    "only": true,
    "command": ["ssh", "my-server", "dot"],
    "stages": ["dotfiles", "tools"]
  }
}
```

The stow, Herdr and agents stages after a stage go through the same command.
The machine jobs only need `git`, so unlike the other jobs they still start
while GitHub's REST API is down or the machine login's rate limit is down to
its reserve.

#### Maintenance-only workers

A machine that should keep itself current without taking Upkeep's other jobs,
such as a server, runs a worker with `machine.only`:

```json
{
  "machine": {
    "only": true,
    "stages": ["dotfiles", "tools"]
  }
}
```

It takes only the machine jobs for its stages, or every stage but the opt-in
ones when it doesn't list them. The dashboard's worker list shows it as `Maintenance only`, with
the stages it runs. While every live worker is one, nothing runs the other
jobs, so Upkeep's [status](#status) is `degraded` and names them. A worker
whose settings leave it nothing to take, such as `only` with an empty
`stages`, fails to start.

#### Choosing a worker's jobs

`jobs` lists the jobs other than machine jobs a worker takes, every one by
default. One always-on machine can do the background work while the
machines you sit at only answer the dashboard, such as starting an agent or
opening a heal's session, with `command`:

```json
{
  "jobs": ["command"]
}
```

A worker listing a job that isn't one, or a machine job, fails to start. Its
machine jobs still follow `machine.stages`, and the dashboard's worker list
shows the jobs it takes. Runs wait for a worker that takes them, so while the
one taking the scheduled jobs is down, Upkeep's [status](#status) is
`degraded` and names the jobs no live worker runs. Like `machine`, `jobs` is
read as the worker starts. It checks them each minute, and when they, or the
`assist` and catch-up settings, would change the jobs it takes, it
[drains](#machines) and restarts on them.

### Bump

For each consumer, the `bump` job checks out the default branch in a
[worktree](#worktrees), moves the pins
to the release's commit and the dependencies to its version, and installs
where a changed `package.json` has a lockfile. A dependency change is then
checked with `mise run check` and `mise run build` where the repository has
those tasks. A pin only changes workflows, so it goes straight to the push
and CI checks it. After the push the job waits for the commit's CI runs, and
a failed run fails that consumer. One consumer failing doesn't stop the
others; the run fails at the end, naming them. A release nothing uses ends
`skipped`. The dashboard's runs lists show only the runs waiting, going or
failed until the State filter is changed, so skipped runs are left out. The
presets beside Filters switch it to Everything, Failures, Waiting on you,
Running or Offline, and back to Default. Default, Failures and Waiting on you
leave out heal runs whose failure has since been settled; Everything shows
them. Default also leaves out runs queued for a machine that hasn't asked for
work in 10 minutes, as they can't start until it's back; Offline shows only
those, with how many there are on its button.

A package is only bumped once its version is on npm, waiting up to 20
minutes for the publish.

Set `UPKEEP_BUMP_DRY_RUN=true` to stop before each commit and log what would
be pushed.

A repository that doesn't follow groundwork's tasks can have its own checks
in the worker's config file, `$UPKEEP_CONFIG` or `upkeep/config.json` in the
XDG config directory. One that commits files built from its dependencies,
such as bundles, can set `generate` too: when a `package.json` changed,
those commands run after the install and before the checks, and the tracked
files they change go in the same commit as the update, so they never fall
behind it. New untracked files they write are left out.

```json
{
  "bump": {
    "repos": {
      "owner/name": {
        "generate": ["mise run bundle"],
        "checks": ["npm test", "npm run build"]
      }
    }
  }
}
```

A repository can opt in to a regression check on bumps and dependency
updates, for what its checks don't cover, such as how the app looks or how a
server behaves. It opts in with a
mise `regression` task, or with `regression` in its settings, whose
`commands` run in place of the task. When a `package.json` changed, the
release's version change and notes decide whether it needs one, after the
checks pass and before the push:

- A major, a minor below 1.0, or notes marking a breaking change (a breaking
  heading, `BREAKING CHANGE:`, a Conventional Commits `!`, a migration, or
  something removed or deprecated) need a check.
- A patch, or a release with no notes, doesn't.
- Anything else the rules can't settle goes to the decision model in
  `heal.decisions` (see [Heals](#heals)). It reads the release, the versions
  it moves from and to, the type of update and the first 40 lines of the
  notes, and says how likely the update is to change how an app looks or
  behaves. At or over `regression.threshold`, 0.3 by default, it's checked;
  under it, it isn't. Without a model, or when it can't answer, it's checked.
  Each answer is logged with how likely it was and `by` the model, as
  `provider/model`.
- `regression.decisionsPerDay` caps how many of these the model decides in
  any 24 hours, across every worker, apart from the heal's
  `decisionsPerDay`: unlimited by default, 100 for `opencode`. Each decision
  is recorded on the server, which counts them for the model in use and
  prunes them with old runs. Past the cap, or when the server can't be
  asked, an unclear update is checked without asking the model.

The notes are read once per run, and the model is asked once per run for each
version change, so consumers moving between the same versions share its
answer. Its answer on the same version change in the last week, from any run
on any worker, is reused rather than asking again, judged against the current
threshold. A check runs the commands, and one that fails fails that consumer as
a failed check does. A repository opted in with
nothing to run, `"regression": {}` and no task, has the update held instead:
nothing is pushed, the run logs what needs checking with links to the release
notes and changes, and it ends handed off. The heal then hands each held
repository to the last agent in `heal.agents` to apply, check and push, or
leaves it for you without one. When other consumers failed in the same run,
the held ones count as failed too, so one heal takes them all. A dry run only
logs that it would hold the update.

```json
{
  "bump": {
    "repos": {
      "owner/app": { "regression": { "commands": ["npm run e2e"] } },
      "owner/dashboard": { "regression": {} }
    }
  },
  "regression": { "threshold": 0.5, "decisionsPerDay": 50 }
}
```

### Deps

In the repositories listed in `deps.apply` in the worker's config file, the
`deps` job also applies each group of updates Upkeep owns, one at a time: it
edits the `package.json`, mise config, workflow, Dockerfile, Compose file,
`go.mod`, Gradle script, requirements file, or custom regex or jsonata match
the update was read from, or moves its lockfile alone for an update within its
range, installs where a `package.json` changed, runs
`mise lock` where a mise config with a `mise.lock` changed, runs
`go mod tidy` where a `go.mod` changed, and runs the
repository's `generate` commands and checks the result as a bump does (with
the same per-repository settings). The checked
commit is pushed to the default branch, and the next group starts from it.
Once a repository's groups are pushed, the CI on its last push is watched
once for all of them, and once it passes Renovate's open pull request for
each group is closed with a link to its commit. A CI failure fails every
group in that batch. Groups Renovate automerges are left to it, and so is a group with
an update Upkeep can't apply yet, with a
warning. A group that fails is logged and left while the rest go on. After a
repository's updates land, its `tooling.yml`, if it has one, is checked as
`drift` would, so a tool bump and its review go out together. The run fails
at the end naming each repository with a failed group, and a heal for each
one applies that group by hand, migrating what the new versions need. Each
repository is worked on in a [worktree](#worktrees), with its submodules.

Git submodules are read when the config turns on Renovate's `git-submodules`
manager. Each submodule follows its `.gitmodules` branch, or its remote's
default branch, and an update checks out the new commit. A config's
`customDatasources` are fetched in their format (`json`, `plain`, `yaml` or
`toml`) and run through their JSONata transforms, as Renovate does. A
custom manager can also name the `node-version` and `python-version`
datasources, which read releases from nodejs.org and python.org.

A `go.mod`'s direct requirements are read from the Go module proxy, leaving
out indirect ones, pseudo-versions and modules a `replace` points elsewhere,
and its `toolchain` follows Go's tags. Gradle scripts give their
`"group:artifact:version"` dependencies and `id(...) version` plugins, read
from Maven Central, Google's Maven repository and the Gradle plugin portal; a
version from a variable, a range or a dynamic `+` is left out. Requirements
files give their exact `==` pins, compared as PEP 440 versions. The newest
few releases past the one in use are dated, from the proxy and from each
POM's `Last-Modified`, so `minimumReleaseAge` can pass them.

Docker images are read from Dockerfiles' `FROM` lines (past earlier stages,
`scratch`, and any with a build argument in them, which are noted and left
out), Compose files' `image:`, and workflows' job containers, services and
`docker://` steps, as well as any custom manager with `datasource=docker`.
Their tags come from the registry: Docker Hub, ghcr.io, or any other that
hands out anonymous Bearer tokens. With no `versioning` set they follow
Renovate's docker versioning, so a tag only moves to one with the same suffix
and the same number of parts, such as `22-alpine` to `24-alpine`, and a tag
that isn't a version, such as `latest`, only has its digest moved or pinned.
`versionCompatibility` splits a tag into the version compared and the part
every new tag must share, as `workarounds:nodeDockerVersioning` does. With
`pinDigests` on, an image with no digest gets a `pinDigest` update; a pinned
image keeps a digest through a new tag, and gets a `digest` update when its
own tag moves. Dates, needed for `minimumReleaseAge`, are only read for the
newest few candidate tags, from Docker Hub's API for images there, so the
lookups stay clear of its pull limit. A custom regex match can move a digest
but not pin a new one.

To hand a repository over to Upkeep entirely, set `"enabled": false` at the
top of its Renovate config. Renovate then stops, and Upkeep keeps reading the
rest of the config and owns every group, including the ones Renovate would
have automerged.

npm dependencies are read with the version their nearest lockfile
(`bun.lock`, `pnpm-lock.yaml`, `package-lock.json` or `yarn.lock`) locks, and
`rangeStrategy` is followed as Renovate's npm manager follows it. With
`update-lockfile`, or `auto` for anything but a peer dependency or a range of
several parts, a newer release within the range moves the lockfile alone, on
a `renovate/<name>-<major>.x-lockfile` branch, while one past the range still
moves the range. Its update type is classed from the locked version.
`in-range-only` does the same but drops anything past the range. Applying it
leaves `package.json` as it is: pnpm runs `pnpm update --no-save`, Bun and
npm update to the version and have `package.json` put back, and Yarn runs
`yarn upgrade` (Yarn 1) or `yarn up -R` (Berry), which move to the newest
release in the range, as Renovate's do. Renovate's bun manager reads no
locked versions, so in a Bun repository these are updates Renovate wouldn't
make.

When the config turns on Renovate's `lockFileMaintenance`, Upkeep owns that
too unless Renovate runs and automerges it. After the groups, it deletes each
lockfile (`bun.lock`, `pnpm-lock.yaml`, `package-lock.json` or `yarn.lock`)
and installs again, so everything the manifests allow moves to its latest,
then checks and pushes them as one "Lock file maintenance" commit and closes
Renovate's pull request for it. It's due when no lock file maintenance commit,
Renovate's or Upkeep's, has landed within its `schedule`'s period: a day, a
week (Renovate's default, before 4am on Mondays) or a month.

Replacements are planned as Renovate plans them, from `replacementName`,
`replacementNameTemplate` (with Renovate's `replace` helper) and
`replacementVersion` in package rules, including the `replacements:*` presets
`config:recommended` brings in. Each goes on its own
`renovate/<name>-replacement` branch beside the dependency's version updates,
and applying it renames the `package.json` entry, workflow action or image and
moves its version, keeping the range operator. A pinned action or image, an
npm alias, and any other manager's renames are left to Renovate.

A `package.json`'s `overrides` are read however deeply they nest, as
Renovate reads them, and an update edits only its own entry. A `"."` override
is noted and left out.

The notes a repository's run logs only name config that could change what's
updated there: a package rule Upkeep can't match, or one with settings it
doesn't model, is noted only when its other matchers find one of the
repository's dependencies. Config for a Renovate manager Upkeep doesn't read
is left out without a note.

Vulnerability alerts are planned as Renovate plans them on GitHub, unless the
config turns `vulnerabilityAlerts` off. The `deps` job reads the repository's
open Dependabot alerts and, for each dependency below its package's first
patched version, plans a fix to that version (or the newest release, with
`vulnerabilityFixStrategy: "highest"`), moving the lockfile to it when the
fix is within a locked range and otherwise bumping the range's lower bound.
The
fix takes the `vulnerabilityAlerts` settings over every rule, so by default
it's on its own `renovate/<datasource>-<name>-vulnerability` branch, out of
any group, and no `minimumReleaseAge` holds it back. Its commit ends in
`[SECURITY]`. Alerts on dependencies that aren't listed directly, such as
those only in a lockfile, are left to Renovate. Reading the alerts needs them
turned on in the repository and, when the job runs as the GitHub App, the
App's read access to Dependabot alerts; without either, the job logs a
warning and plans no fixes.

In a repository that opts in to regression checks, as for bumps, each group
is decided after its checks and before the push, unless it only changes
workflows. Each update goes by its type first: a major or a minor below 1.0
needs a check, and a patch, digest, pin or lockfile-only update doesn't. Only
for the rest are the release notes read, from the GitHub releases of the
package's source, and they decide as on bumps, with the decision model
settling what they don't, under the same threshold and daily cap. It's asked
once for each update, and its answer reused for a week, so repositories moving
a dependency between the same versions share it, whichever run moves them. Notes that can't be read leave it unclear, so
it's checked, as a replacement always is. The update needing
it most decides for the group. A check runs the commands, and the group fails
if they do. With none, the group is held: nothing is pushed, Renovate's pull
request stays open, the run logs what needs checking with links to the
release notes and changes where it knows them, and the repository counts as
failed, so its heal applies and checks the group. Lock file maintenance is
never checked. A dry run only logs that it would hold the group.

Applying is a dry run by default, logging what would be pushed. Set
`deps.dryRun` to `false` to push:

```json
{
  "deps": {
    "apply": ["owner/name"],
    "dryRun": false
  }
}
```

### Attention

The `attention` job reads what involves you on GitHub and sends it all to the
server, which sorts each item into a section by its signals, with no model:

- **Needs you:** a review requested, changes requested, unresolved threads,
  a mention of you (not of a team you're in, which pings everyone in it), or
  a reply from someone else in the last `staleDays`. Your own
  pull request is here too once it's approved, or ready to merge: its checks
  pass with no conflicts, and no review is asked of anyone else. A review
  request counts only while it's still asked of you or a team of yours, and
  not when it's one of more than 10 asked at once, such as every code owner
  on a pull request opened against the wrong branch.
- **Ready to approve:** someone else's pull request you can merge that only
  needs your approval. It's clear to review (its checks pass, with no
  conflicts, no changes asked for and no thread open on the current code)
  and Copilot's review of its latest commit says Approval recommended with
  no open issues while its author is a maintainer or it closes an issue.
  Bots' pull requests are left to their automation. One already approved,
  by anyone, waits only on a merge, so it's in none of these sections, nor
  is one you approved at its latest commit until a new commit comes.
- **Needs a decision:** one clear to review whose write-up (below) says a
  maintainer's call comes before the code is worth reviewing, such as a new
  feature with no agreed spec.
- **Needs your review:** the rest of those that are clear to review. These
  sections put items with the first of `priorityLabels` first.
- **Blocked:** your own, with failing checks, conflicts, or an Upkeep finding
  for its repository. A base branch that moved under its files shows as a
  signal, but doesn't block on its own.
- **Going stale** (no activity for `staleDays`) and **Waiting on others**:
  the rest of your own.
- **Shepherd is on it**, folded away: every pull request
  [Shepherd](#shepherd) looks after and hasn't stopped, whatever its
  signals, with **On Shepherd** linking to its Shepherd page. Shepherd fixes
  what comes in and asks you in the Inbox when it needs you, so none of them
  is in Needs you or Blocked.
- **Your backlog** (your drafts, and your issues nobody else has joined) and
  **Watching** (everyone else's), folded away.

Each run reads every item afresh, so what you settle by hand leaves at the
next run, and opening the page queues one when the last is more than 5
minutes old. When one of its searches fails, the job reads each item the page
holds that no search found by its own page: one still open stays with what it
shows now, and one closed or merged goes, rather than staying until a run
where every search works. A mention, and a notification being unread, are
settled once you reply on the item, even from somewhere that leaves GitHub's
notification unread, such as `gh` or an agent.

On your own items, the shared status labels say more: **Needs Decision** puts
one under Needs you, **In Progress** keeps it out of the backlog, and
**Blocked**, **On Hold** or **Future** puts it there, since a Blocked label
waits on something else rather than on a fix. The backlog is ordered by
status: In Progress, Ready and Planned first, then unlabelled items, with
Blocked, On Hold and Future last. Each item shows its
status and type labels, and the latest release of each repository with
something on the page is folded away under **Latest releases**.

Each row reads like GitHub's own lists, compacted to two lines and the
agent's note:

- **The first line:** its state icon in GitHub's colours and the title, up
  to two lines, with its checks, comment count and actions at the end.
- **The second line:** its number, its repository by name, who opened it and
  when, a review that's approved or asks for changes, then its tags: Upkeep's
  signals, then its labels, all the same pills in GitHub's colours. The tags
  go on a line of their own when there's too little room beside the rest,
  and never wrap within it: as many whole tags show as fit, then `+N` for the
  rest. The pointer entering them opens the line in place, growing it to
  every tag, wrapped, and leaving closes it again; on a phone, pressing `+N`
  opens it and a press anywhere else closes it. The name is the one
  the worker's [`names`](#names) list gives the repository, as an agent's
  workspace takes, or the name it's tracked by, or its own name tidied, such
  as Core. The full `owner/name` is in its tooltip, and a tracked one links
  to its page.
- **The note:** the context agent's note (below) on one line, all of it in
  its tooltip.
- **Actions:** showing when you hover over a row or move into it with the
  keyboard: Open on GitHub, and a menu with Open on GitHub, Mark read, Hide,
  Start agent and Tell the agent, each saying what it does. A screen without
  hover always shows them. In a narrow list, such as on a phone, GitHub is
  only in the menu and the checks show as their icon, so the title has the
  room.

Each item also carries its Catch up area: the first of the `catchUp.areas` it
falls in, by repository and label (an area with only labels takes an item
with one of them anywhere), or else its repository's own. A row shows it
only when it's more than the repository's name again, such as Marketplace on
a Frontend pull request. The **Area** and **Label** pickers over the
sections, each searchable, narrow the page to one area or to the items
carrying a label.

A pull request's or issue's title opens its own page, at
`/attention/<owner>/<name>/pull/<number>` (or `issues`), so it can be read
without going to GitHub:

- **At the top:** the way back to its section, which item of how many it is
  there, and **Previous** and **Next** through the section in the page's
  order, or `k` and `j`. Then the title, the repository by name, who opened
  it, its branches, its size, its review and checks, and every tag.
- **Actions,** each saying what it does, done as you by a worker on its own
  GitHub login: for someone else's pull request, **Approve**, **Approve and
  merge** and **Request changes**, which asks what to change, as GitHub
  doesn't let you review your own. Both approvals ask what to say first,
  with templates (plain, thanks to the author, and what you tested), starting
  plain for a maintainer's pull request and with thanks for anyone else's,
  and give you 5 seconds to undo. Approve and merge merges only if GitHub
  lets it right after the approval, with any pull requests stacked below it,
  through GitHub's asynchronous merge (into the merge queue where the branch
  has one); otherwise it stays approved, with why on its run, and it never
  turns on auto-merge. It and the merge buttons are disabled while GitHub
  can't merge it at all, as with conflicts or a draft. For any pull request, **Squash and merge**,
  confirmed first, merging now when it's ready or turning on auto-merge when
  it isn't, with the other ways beside it when the repository allows them.
  Only the ways the repository allows show, squash first. Once an approval,
  merge, change request or comment succeeds, the server reads the Attention
  page again, so the item moves to where it stands, or leaves once merged,
  without waiting for the next scheduled read. Then **Comment**,
  **Start agent**,
  **Tell the agent**, Open on GitHub, Mark read, **Review in Plannotator**
  for a pull request when a worker has `attention.review` (see below), and
  Hide. On a narrow screen everything after Start agent folds into a More
  menu. How the latest one is going shows under them, with its run.
- **Going through a section:** **Go through** on a section's heading opens
  its first item. Acting on an item never moves on by itself: **Next** does,
  and actions stack as you go. Each keeps running, an approval waits out its
  Undo on its own, and every item shows what you did on the others this
  visit with how each is going (a hidden one with **Show** to bring it back,
  an approval still waiting with **Undo**). The next item is read ahead
  while you're on this one, so it shows at once.
- **Upkeep's read:** the context agent's note and the review write-up's
  longer read.
- **The rest:** its description, the issues it closes, its checks (each
  failed one with the end of its run's log), the review threads still open
  with the code they're on, the conversation with each reviewer's latest
  review (a bot's report folded), and the files it changes. What people
  wrote is drawn as GitHub draws it, as the Home Assistant frontend does:
  GitHub-flavoured Markdown with footnotes, heading links, task lists,
  tables, alerts such as `> [!NOTE]`, Mermaid diagrams, and the safe HTML
  GitHub allows, such as images, `<details>` and `align`. Scripts and event
  handlers are stripped.
- **The diff:** for a pull request of up to 400 changed lines, file by file,
  drawn by `@pierre/diffs`, the library Plannotator's diff viewer is built
  on, in Plannotator's build that draws semantic diffs. Two views, picked
  above the files and remembered in that browser:
  - **Semantic,** the default: what
    [sem-jiff](https://github.com/plannotator/sem-jiff) makes of each file it
    reads (TypeScript, JavaScript, Python, Go, Rust, Java, C#, PHP, Ruby,
    Kotlin and Swift), as Plannotator's Sem view shows it. Code that moved,
    was renamed, reordered, reformatted, extracted or inlined is labelled and
    folded, so the real edits stand out, and each file's header says how
    many changes to read and how many to skim.
  - **Plain:** GitHub's line diff.

  A file sem-jiff doesn't read is plain in both. A file over 150 lines, or a
  lock file, starts folded, and each is only drawn once it's opened. Past
  400 lines, each file links to its diff on GitHub.

A worker reads all this as an `attention-detail` command when the page
opens, as you on the worker's own login, and the server keeps it until the
item changes. For the semantic view it also reads both versions of each
changed file sem-jiff reads, from where the branch left its base and from
its head, and runs sem-jiff on them; its grammars are built into the
worker. Opening it again before then shows it at once; after a change,
the page shows what it had, marked as refreshing, until the new read lands.

Each run sends the full set, and the server only logs what moved since the
last one. What closed or no longer involves you is folded away under **Gone**
as a history of the last week. Opening the page, or its
Refresh button, queues a run when the last one is more than 5 minutes old;
until then, the button is disabled and says how long is left. Notifications and base branches
are read conditionally, so a quiet run costs little.

The `attention-context` job runs an agent over the page every three hours,
and only on what changed since its last look: items in the urgent sections
whose note is missing or older than their last change. It reads each item's
description and latest comments, with their dates, and for a pull request
who a review is asked of, the reviews given and when, the failing checks and
the last push. Then it writes a note of at most 12 words naming what the item
waits on: the person, the check or the date, such as "bramkragten asked for
changes on 1 Dec; nothing pushed since". Lines that say nothing the section
doesn't, such as "Awaiting review", are ruled out. A note with a recheck date, such as a wait for next month's release,
keeps the item out of Going stale until then, or until the item changes. An
item's **Tell the agent** tells the agent something, which queues a run; its
answer shows under your comment,
and a standing instruction becomes one of the **Agent rules**, which every
run follows. The rules are [notes](#notes) for the attention agent, so you
add, edit or delete them there too.

The `attention-review` job writes up the review queue each hour: up to 8
pull requests with no write-up of their latest commit, highest priority
first. It reads each one's description, changed files, the issues it closes
and Copilot's overview, then writes one sentence on what you'd be signing
off, naming what it changes, with an **Agent's read** underneath: the
question for you first when there is one, then what the change does, what its
description leaves out, and what its size and tests suggest. A write-up that says a maintainer's call comes first moves the pull
request to Needs a decision. A new commit asks for a fresh one; comments
don't.

**Start agent** on an item opens an agent on it, with an optional prompt, in
a repository you pick: its own is suggested first, Upkeep is always there to
move or sort issues from, and every other
tracked repository follows. It starts on the worker used last in that
browser, with the others that can offered in the menu. The worker writes a
brief of where it stands: its signals and description, unresolved review
threads with their file and line, failing checks with the end of their logs,
the issues it closes, the context agent's notes and your comments. It then
runs its `attention.launch` command in the repository's checkout, which opens
the agent with the brief. Until it has, the item shows how it's going:
waiting for the worker, starting, then started or why it couldn't, with a
link to the run.

The `attention` section of the worker's config file sets the rest. `searches`
are extra GitHub searches, with `{since}` replaced by the date `staleDays`
ago. `reviewSearches` work the same way, but a pull request they find joins
only when it's ready to approve or needs your review, so a busy repository's
other pull requests stay out. `priorityLabels` put the review queue's items
with the first of them they carry first. `crossover` is personal work that
touches work: items on its `sites`, or carrying the `integration: <name>`
label of a component a `codeowners` repository's CODEOWNERS names you on,
are personal even on a work site. They show as usual under Personal, and
folded away under **Crossover** under Work. Open items with those labels are
searched for across the repository's organisation. Items on a `work` site count as work, `exclude` sites are left out, and
so are items carrying one of `ignoreLabels`. `workTime.command` prints
`{ "work": true }` during work time, so the page opens on Work or Personal to
match, or All without it. `agent` is the OpenCode model the context job runs
on, best a quick one, or the first of `heal.agents` without it. `launch`
lets the worker start agents: `command` runs in the checkout with `{brief}`
(the brief's file), `{directory}`, `{repo}`, `{name}` (the name `names`
gives the repository, or its own) and `{title}` filled in. The checkout is
the `path` `names` gives, or else from `directory`, where your checkouts are,
with `{owner}` and `{name}`; a repository with no checkout there yet is
cloned there, never into a scratch directory. `resume` lets
the worker open an agent's OpenCode session from a heal's run page or a skill
change: `command` runs in the directory the agent worked in, with
`{session}`, `{directory}`, `{name}` (the name `names` gives the
repository, or its own) and
`{title}` filled in. A heal session another worker shared is imported first,
into the same directory when it's on this worker too, or else into the
checkout an agent from the Attention page would start in. `review` lets the
worker open a pull request's review in Plannotator from its Attention page:
`command` runs in your home directory with `{url}` (the pull request's
page), `{repo}`, `{number}` and `{name}` filled in, and is left running:

```json
{
  "attention": {
    "searches": ["org:some-org is:pr is:open updated:>={since}"],
    "reviewSearches": ["repo:some-org/app is:pr is:open draft:false"],
    "priorityLabels": ["Frontend", "Design"],
    "crossover": {
      "sites": ["github.com/owner/library"],
      "codeowners": ["some-org/app"]
    },
    "work": ["github.com/some-org", "*.example.com"],
    "exclude": ["github.com/owner/name"],
    "ignoreLabels": ["wontfix"],
    "staleDays": 14,
    "workTime": { "command": ["work-time-check"] },
    "agent": { "model": "provider/model", "variant": "high" },
    "launch": {
      "command": ["open-agent", "--prompt-file", "{brief}", "{directory}"],
      "directory": "~/repos/{name}"
    },
    "review": {
      "command": ["open-pane", "~", "plannotator review {url}"]
    }
  }
}
```

### Catch up

Catch up, on the Home page under its tiles (and at `/catch-up`, which opens
Home), shows what people changed in your repositories since you last caught
up, leaving out what you did yourself and bots' reviews and comments, such
as Copilot's after every push. Others reacting to your work, such as a
person's review on your pull request, still shows. On Home it hides once
there's nothing new. It's laid out like a report, in the order to read it:

- **Needs doing now,** whatever you're working on: a default branch's CI going
  red, another job failing, a revert, a review asked of you, and a review on
  your pull request. A failed run is one item however many repositories it
  failed for, naming the release it was for, with its error's first line;
  its agent gets the error's telling lines too. A pull request
  in a stack comes first, one whose base is another found pull request's
  branch or the other way round, then those in `priorityRepos`, then the
  newest.
- **Each area,** those of what you're working on now first, as the attention
  job's `workTime` check says, then the rest. Each item is a card with its
  state, who did what and when.
- **Everything else** and **Dependencies,** folded. Dependency updates go to
  Dependencies whoever made them. What Upkeep pushed itself folds into one
  line per repository, with its runs.

Work and personal are caught up apart: **Caught up** marks both, and its menu
marks one. It marks them as of when the page was put together, so anything
that came in while you read it still shows next time. Before the first mark, a
context starts a week back. **This week** and **Pick a day** look further back
without marking anything. **Refresh** reads the page again at once, and in
the background has a worker read new activity, unless that was done in the
last minute, and sort it with the `catch-up` job when something isn't
checked yet; the page shows "Sorting new changes" until it's done, and
updates by itself. Every item and section has the agent button, which starts
an agent on it through the worker's `attention.launch`, briefed with what
happened. One started on a failure sets out what it finds and asks before
changing anything.

Areas come from the `catchUp` settings. An area covers its `repos`, and the
items its `searches` find wherever they are, with `{since}` replaced by the
earlier mark's date. One with `paths` keeps only pull requests touching one
of them, and one with `about` keeps what the decision model in
`heal.decisions` thinks is about it, at `min` or over (0.5 by default). In
an area with `about` or `paths`, an item with one of its `labels` is in
straight away, with no check; in one with neither, `labels` narrow it to the
items that have one. The job checks the rest on each run, newest first and
at most 40 a run between them, and asks about each item only once. Until it
has, an item in one of the area's repositories shows there marked as not
checked yet, and a search hit waits for the next run.

Personal repositories with no area of their own are grouped by what uses
what, as the `bump` job finds when it rolls a release out. A repository used
by `hubAt` others or more (8 by default), such as a dotfiles or tooling
repository, stays an area of its own rather than joining everything
together. Each group is named after the repository most of it uses.

A worker with no `catchUp` settings never takes a catch-up run, as its empty
areas would replace the rules. The `catch-up` job runs every 15 minutes, 5
minutes after each read of activity: `schedule` set to `first` takes it, and
`fallback` takes it once it has waited 15 minutes, so it's sorted even when
the first machine is off. A worker with `catchUp` settings and no `schedule`
only takes the runs Refresh queues.

```json
{
  "catchUp": {
    "areas": [
      {
        "name": "Frontend AI",
        "context": "work",
        "repos": ["some-org/frontend"],
        "labels": ["ai"],
        "searches": ["repo:some-org/core label:ai updated:>={since}"],
        "about": "the AI features: conversation agents and AI tasks",
        "min": 0.6
      },
      {
        "name": "Editor",
        "context": "work",
        "repos": ["some-org/frontend"],
        "paths": ["src/panels/editor/"]
      }
    ],
    "priorityRepos": ["some-org/frontend", "some-org/core"],
    "hubAt": 8,
    "schedule": "first"
  }
}
```

### Stalled updates

Each hour the `stalled-updates` job finds the open Renovate and Dependabot
pull requests in the signed-in account's repositories and takes over those
whose checks all finished and some failed. It reads no updater config, only
each pull request's diff, so it works with any config. Drafts, forks,
archived repositories, pull requests into other branches, abandoned updates
and onboarding are left alone, as are pull requests whose checks pass or are
still running, which the updater merges itself, and those that conflict with
the default branch, which it rebases.

Each update is squashed onto a clean [worktree](#worktrees) of the default
branch, its
dependencies installed, and checked as a bump is (with the same
per-repository checks). A repository with no check or build task to run is
left alone, since its checks already failed there and nothing here could
show the update works. Otherwise it's pushed as the pull request's title, and the
pull request is closed with a comment linking the commit. The job then waits
for the commit's CI. A repository that fails at any step is logged and the
others carry on; the run fails at the end, naming them, and a heal for each
one hands the update to an agent to apply and fix forward.

Set
`UPKEEP_STALLED_UPDATES_DRY_RUN=true` to stop before each commit and log what
would be pushed. A dry run logs the repositories that failed rather than
failing, so it queues no heals.

### CI

Each hour the `ci` job reads the latest finished run of each workflow on
every tracked repository's default branch, skipping archived ones. Pull
request runs and cancelled runs are left out. When a workflow's latest run
failed, the job logs the end of its failed steps, then runs the repository's
checks in a clean [worktree](#worktrees), as a bump does, and logs how they went: whether
installing changed a lockfile, which a frozen install in CI refuses, whether
the checks fail here too, or whether they pass, so it fails only in CI. The
run fails at the end, naming the red repositories, and a heal for each one
hands both results to an agent to fix the cause, push and watch CI.

A repository whose failed runs all ran out of GitHub's rate limit isn't
counted red, since there's nothing to fix. Once your login's limit is back
above its reserve, the job runs their failed jobs again, once each, and queues
no heal. A run that runs out again after that is named in the summary and
asks for you.

The job runs as the [GitHub App](/events#jobs-as-the-app), apart from your
notifications.

Once a workflow's latest run passes again, the job dismisses the unread
"workflow run failed" notifications for it on the default branch, including
ones that failed at startup or on a later attempt. Those on a repository's
other branches, such as a pull request's, go once the workflow passes there
again or the branch is deleted.

### Drift

Every six hours the `drift` job finds the signed-in account's repositories
with a `tooling.yml` at their root, which records the tools each one wraps,
configures or forks, and the release of each last reviewed:

```yaml
tools:
  - repo: cli/cli # whose releases are tracked
    reviewed: v2.89.0 # the release last reviewed
    update: mise run tooling:refresh # optional; run with the new tag
    pins: # optional; files a pin move touches, tooling.yml by default
      - tooling.yml
    review: Check the snapshot under tooling/gh against src/. # optional
  - repo: omacom/omarchy
    reviewed: v4.5.0-rc2
    prereleases: true # optional; follow prereleases too
  - repo: Effect-TS/effect
    reviewed: effect@4.0.1
    tags: ^effect@ # optional; follow the newest matching tag
```

A tool is followed to its latest GitHub release, or with `tags` or
`prereleases` to its newest matching version tag. When one moved and has an
`update` command, the command runs with the new tag and the tag is recorded
as reviewed. If only the pins changed, that's committed as
`Update <repo> to <tag>`, pushed to the default branch, and its CI watched.

If the update changed anything else, or the tool has no `update` command,
the release needs a review, so nothing is pushed for it. The repository is
logged with what to review, its `review` note and the release links, and a
heal hands the review to an agent, which records the tag once it's done.
Nothing failed, so a run where every repository was either current or needs
a review ends `handed-off` rather than `failed`; one where a repository also
failed fails, and its heal takes the reviews with it in one session.

`drift` only sees what changed since the release last reviewed, so a
repository can still be behind on what its tools already had. Run
`drift-review` for that, on request only, so its findings never repeat on their
own:

```bash
upkeep run drift-review --repo timmo001/system-bridge
```

For each tool, it logs a review of the whole repository against the tool's
current release, with the tool's `review` note: features, commands, flags and
config options it doesn't cover yet, and snapshots or derived files that no
longer match. The run then ends `handed-off`, and a heal for each repository
hands it to an agent, which adds what's missing or says nothing is. Without `--repo` it
reviews every repository tracked for `drift`; it has no opt-in of its own.

Set
`UPKEEP_DRIFT_DRY_RUN=true` to log what would be pushed instead, without
failing for the reviews.

### Sources

Drift follows tools' releases. A repository also keeps up with sources that
aren't releases, such as specs, design systems and docs, by listing them in
the same `tooling.yml` with what to look for in each:

```yaml
sources:
  - name: WCAG 2.2 # the wiki page it feeds
    links:
      - https://www.w3.org/TR/WCAG22/
    section: Success Criteria # optional; watch only this heading's section
    look:
      - Success criteria the components don't meet yet
  - name: QMD
    links:
      - https://github.com/tobi/qmd # a GitHub repository: its latest release
    look:
      - Search features the wiki's index could use
```

Every six hours, and on a push that changes `tooling.yml`, the `sources` job
checks each link cheaply, without a checkout. A GitHub repository is followed
to its latest release, or with `tags` to its newest matching tag, a feed to
its newest entry, and any other page to a hash of its text, or of its
`section`, with scripts, styles and markup stripped so a layout change doesn't
count. `follow` (`release`, `tags`, `feed` or `page`) says which when the
guess from the link is wrong. What was seen is kept on the server, so checking
commits nothing. A link that can't be read keeps what was seen before and
says why in the log.

A source that changed, or that a repository has just started following, is
pending a review. The job queues a `source-review` for each repository with
one, oldest change first, up to `sources.dailyRuns` (8 by default) in a day;
the rest wait for its next run. The review's agent, in a worktree of its own,
reads each pending source against the repository with what it says to look
for, starting from the wiki. It:

- sends what it learned to the [wiki](#wiki);
- keeps the source list current: a link that moved, a related source worth
  following or a sharper `look` line is committed to `tooling.yml` and pushed
  on its own, and nothing else is;
- proposes what the repository itself should change, which waits for you.

Its session ends with the run, so it's told never to write in the Inbox, ask
anything, open issues or pull requests, or start work itself: Upkeep asks you
about each proposal instead (below).

```json
{
  "sources": {
    "agent": { "model": "provider/model" },
    "sessionMinutes": 30,
    "dailyRuns": 8
  }
}
```

A review only reads what changed, so a repository can still miss what its
sources already said. On the first of each month `sources-review` marks every
source of every repository following any for a full review, against all it
says now, and queues as many as the day allows; the `sources` job queues the
rest on the following days. Decisions are on record in the wiki, so a full
review doesn't propose again what was dropped or put off.

`agent` is the first of `heal.agents` by default. Run one repository's review
by hand with:

```bash
upkeep run source-review --repo timmo001/groundwork
```

#### Proposals

Each proposal is a decision written up: what changed in the source and why it
matters (`why`), how it would be done (`how`) and what it costs or locks
(`tradeOffs`). It needs you, in Upkeep's status and Needs you, until you
answer it in the Inbox, on the dashboard or with the `proposal_answer`
operation.

A worker that runs source reviews asks you about each waiting proposal in the
Plannotator Inbox, once a minute, in a `Upkeep: <repository> proposals` thread
of the repository's. One worker takes each, so it's asked once. Your answer
goes to the server, which takes it as it does the dashboard's, so starting it
queues the `proposal` job from worker code, never from an agent. Then what
came of it is said in the thread, including an answer you gave on the
dashboard meanwhile, and the thread is archived once nothing in it waits on
you. The answers:

- **Start in Upkeep** (`approve`) has the `proposal` job's agent build it in a
  worktree of its own, on any worker, or applies its held patch, then checks
  it with the repository's `validate` or `check` task and pushes it to the
  default branch. One that can't be built, or no longer applies, is marked
  stale with why.
- **Start locally** (`local`) keeps it approved for you to build yourself, and
  nothing runs.
- **Request changes**, or a note with no choice in the Inbox, has an agent
  rewrite it with your note, and it's asked again once rewritten.
- **Drop** ends it. A later review proposing the same title leaves it dropped.
- **Not now** puts it off, for 90 days unless you say otherwise, then it waits
  for you again. A review proposing it sooner, as its source changed again,
  brings it back then.

Every answer but Request changes is sent to the [wiki](#wiki) as a decision on
the source's page, with your note as why, so later reviews know what was
decided. A repository chooses what happens to its proposals with
`proposals:` in its `tooling.yml`:

| `proposals:`  | Does                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------- |
| `held`        | The default: each waits for your answer, and the source list's own updates land on their own. |
| `always-held` | As `held`, and the source list's updates wait for you too, as a held patch.                   |
| `write-up`    | As `held`, but its question recommends starting each locally, for you to build.               |
| `push`        | Each is built and pushed straight away, as if you'd approved it, and you're told after.       |

### Branch drift

`branch-drift` keeps a repository's long-lived branches in step with the
branch each one follows, such as a variant of a project kept on top of its
main line. A branch opts in with a `.dot-branch.yml` at its root:

```yaml
mode: rebase # or own, which leaves the branch alone
parent: main # the branch it's kept on top of
ignore: # optional; parent commits that only touch these don't count as behind
  - docs/generated.md
```

A branch without one, such as the default branch, is never touched. It runs
daily, and on a push to any branch of a repository tracked for it, since a
branch that follows the one pushed may now be behind it.

Each run reads the file on every branch and works through the ones to rebase
parents first. One is behind when its parent has commits it doesn't, leaving
out those that only touch what it ignores. A branch behind its parent goes to
an agent, the worker's `branches.agent` or else the first of `heal.agents`,
in a worktree of its own, `upkeep-agent-branch-<repo>-<branch>`. The agent is
told the branch's own commits, from the fork point with its parent or else
their merge base, so only those replay even after the parent was rewritten.
It rebases them onto the parent's tip following the branch's `AGENTS.md`, and
runs the checks that names and the ones the pre-push hooks run, without
pushing. The worker then checks the rebase
finished cleanly, holds the parent's tip, moved and left `.dot-branch.yml` as
it was, and pushes with `--force-with-lease` on the tip it started from, so a
branch pushed meanwhile is never overwritten. A rebase is recorded as one of
Upkeep's changes, which Catch up shows, only when it changed what the
branch's own commits do, such as settling a conflict: the worker compares
the lines each one adds and removes before and after, leaving out its
parent's commits and the paths in `ignore`. It's titled with the agent's one
line on what changed, or else the subject of the commit that changed. One
that only replayed them, or only regenerated an ignored page, shows in the
run's summary only.

A branch waits while its parent isn't in step, and its children wait with it,
so a branch is only rebased onto a parent that's in step itself; once the
parent is pushed, its children go next in the same run. A worker keeps a
repository's branches in one run at a time: a run that comes while another
has them, such as the one a rebase's own push sets off, leaves them to it, and
that run goes round again once it's through, up to five times, so a parent
rewritten meanwhile has its children follow in the same run. A branch pushed to
while its agent worked keeps what was pushed: the lease refuses the agent's
result, its worktree goes, and it's rebased again from the new tip.
One the agent couldn't finish (it ran out of time, stopped for a decision, or
its result or push failed otherwise) marks the run as needing you, and keeps
its worktree and session to resume. It's skipped until it's in step again,
when its worktree goes. So is a
branch a checkout on the worker is part way through rebasing, outside Upkeep. A file that
doesn't parse, a parent that isn't a branch and parents that loop need you
too. None of these fails the run, so a heal never takes a branch over.

```json
{
  "branches": {
    "agent": { "model": "provider/model", "variant": "high" },
    "sessionMinutes": 30
  }
}
```

### Sync

Every hour the `sync` job finds the signed-in account's repositories with a
[`sync.json`](https://groundwork.timmo.dev/sync) at their root, the apps that
take copies of groundwork's items, such as its QML panel components. It
checks out groundwork and each app in [worktrees](#worktrees), and runs
groundwork's own sync over them.

An app's edit to a QML copy is carried back into groundwork, then every
changed source is copied out to the apps that take it. Carried-back edits are
checked and pushed to groundwork first, so no app gets a copy groundwork
doesn't have. Each changed app is then checked as `bump` checks a consumer,
pushed to its default branch and its CI watched.

A copy edited in the app and changed in groundwork too, or edited differently
in two apps, is left alone and fails its app, so a heal hands it to an agent
to move the edit into groundwork or a wrapper.

Set
`UPKEEP_SYNC_DRY_RUN=true` to log what would change instead, without changing
anything.

### Skills

The skill jobs run the shared skills repository's own `skill-maintenance`,
the signed-in account's `skills`, so its upkeep runs once on a worker rather
than on a timer on every machine. Each run checks out the repository's
default branch in a [worktree](#worktrees) and builds
`skill-maintenance` there, so it always runs the latest pushed version, and
its output goes to the run's log as it's written.

Every hour, `skill-consumers` runs `skill-maintenance consumers`, which adds,
updates and removes the skill copies of each repository listed in
`consumers.yml` and pushes them to its default branch.

Every hour, `skill-updates` reads `skill-maintenance updates --json` and
`skill-reviews --json`. Imports with no local edits, including those that
only move their pinned SHA, are applied with `updates --update`, checked with
`mise run validate`, then committed and pushed straight to the default branch.
Imports that follow one tool release land together, as `Update <repo> to
<tag>`. An import that fails validation is reset and left out.

What needs an agent, such as upstream changes to merge into a skill's local
edits or a skill to review against a new tool release, starts a run of the
`skill-change` job, unless a change for it is still open. The agent works in
a worktree of its own and commits once, without
pushing. A commit that only moves pins in `skills.yml`, reviewed tags or
upstream SHAs, is pushed straight away; anything else is kept on the server as
a patch, waiting for your approval, and an open change for the same skill
waiting before it is dropped. Problems no agent can settle, such as an
upstream that's gone, fail the run.

Approving a change lands it on any worker, from a fresh checkout: the patch is
applied, validated with `mise run validate` (or `check`) and pushed. One that
no longer applies or validates is marked stale. Asking for changes resumes the
agent's session on its own worker, or, with that worker down, starts again on
any worker from the held patch.

The agent is the worker's `skills.agent`, a model and optional variant, or
else the first of `heal.agents`, with `skills.sessionMinutes` (30 by default)
to finish:

```json
{
  "skills": {
    "agent": { "model": "provider/model", "variant": "high" },
    "sessionMinutes": 30
  }
}
```

The dashboard's Skills page shows the held changes with their diffs. Approve
lands one, Request changes resumes its agent with your comment (Resume) or
starts again on any worker (Start again), Drop leaves it, and Open in Herdr
opens an agent in its checkout through the worker's `attention.launch`, when
that worker is up and has one. A change made by an agent shows its session
too, to copy or bring to the front as a heal's is. Below them is every skill: where it comes from,
how it stands against its upstream and the tools it covers, which
repositories keep a copy and its last commits, with Ask for a change to start
an agent on it. `skill-updates` sends what it read of the shared repository
after each run, and the skills of any repositories in `skills.repos`, each
with the folder holding them:

```json
{
  "skills": {
    "repos": [{ "repo": "owner/dotfiles", "path": ".agents/skills" }]
  }
}
```

### Wiki

The wiki is a knowledge base of each repository and everything it's built on.
A repository's page says what it is, how it's laid out and fits together,
what it uses, its conventions, tooling, quirks and decisions, with topic pages
under it for the parts that need more. A source's page, for each library,
platform, spec, design system, tool, device or cross-cutting topic such as a
browser quirk, says what it says now, its quirks, what changed and what was
decided, and which repositories use it. What nobody knows yet is marked as a
gap, a `> [!TODO]` line where the answer belongs, so it's filled in as it
comes in. The next agent starts from it rather than researching again. It
holds facts and decisions only: how agents should work belongs in skills and
`AGENTS.md`. It follows Andrej Karpathy's
[LLM Wiki](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f):
Markdown pages an agent keeps current, an `index.md` read first, an
append-only `log.md`, and a README that sets the format.

It lives in a folder of a private repository, named in the worker's settings
rather than here, with that README and the repository's own checks for the
format:

```json
{
  "wiki": {
    "repo": "owner/notes",
    "path": "wiki",
    "agent": { "model": "provider/model" },
    "sessionMinutes": 20,
    "surveyMinutes": 45
  }
}
```

`path` is `wiki` by default, `agent` the first of `heal.agents`,
`sessionMinutes` 20 and `surveyMinutes` 45.

Two jobs write it, each in a lane of its own: filing one run at a time, and
surveys several at once, each of a different repository. A run whose push
finds another got there first rebases its pages onto theirs. `log.md` keeps
both runs' lines, and any other conflict, or checks that fail once both are
together, goes back to its agent to settle, keeping what both wrote. The `wiki-survey` job
reads one repository whole: its README, `AGENTS.md` and docs, its manifests
and CI, its code with its header comments and docstrings, and its commits,
merged pull requests and open issues. Its agent writes the repository's page
and topic pages under it, and a page for each source it uses with links to
the source's official docs, marking each gap it couldn't fill. A survey is a
long agent session, so it runs only when one is needed, never on a schedule:
an agent asks for one through the shared `wiki` skill after a change that
reshapes a repository, or you do. Instructions give it a head start, such as
what changed or where to begin, and it still reads the whole repository
around them. A repository has to be tracked for it, and run without
`--repo`, it surveys each one that is:

```bash
upkeep track timmo001/groundwork --jobs wiki-survey
upkeep run wiki-survey --repo timmo001/groundwork \
  --instructions "The server moved to a queue of its own; start with packages/queue"
```

An agent that stops early, such as when its connection to OpenCode drops, or
leaves the notes' checks failing, is sent back to its session with the
failure to finish, while its time lasts, so the pages it wrote aren't lost.

What changes in a source a repository follows reaches the wiki through the
[sources](#sources) job instead: a source review judges whether the change
matters to the repository and sends what does as entries, so nothing is
written for a change that doesn't.

Any agent session sends entries with the `wiki_add` operation, through the
MCP server or the OpenCode plugin: for each, what it learned about a
repository or a source, the links it learned it from, the repositories it
touches, and optionally instructions, a head start for the filing agent.
Sending them queues a run of the `wiki` job. Entries sent in one call, up to
50, are a group, as are those an agent in a run sends with it, and one run
files a group together, so one piece of work isn't split between runs or
mixed with others. Each run takes the oldest entry's whole group, or the
oldest entries sent alone, as many as one agent can file without its context
filling up (up to 10), and either way no more than about 30,000 characters;
another run follows for the rest. It checks out the tracked repositories
they name, up to four, beside the notes, so its
agent checks each entry against the code and fills the gaps near it while
it's there. It folds them into the pages as the README says, runs the notes'
`mise run check`, then commits once and pushes. A run whose agent stopped
without changing anything fails its entries with why, rather than calling
them filed. `wiki_entries` shows each entry as `queued`,
`filing`, `filed` with its commit, or `failed` with why. An entry a lost run
was filing goes back to the next run, and a run on a worker with no `wiki`
settings is skipped.

After each run, with or without entries to file, the job reads every page in
the wiki's folder and sends them to the server, which keeps them with an
SQLite full-text index, so edits made in Obsidian are searchable within half
an hour. Agents use `wiki_search`, which finds the pages matching every word,
each word as a prefix, and `wiki_page`, which reads one in full.

The dashboard's Wiki page reads it as a knowledge base. A side view down
the left holds the search, then Home, Gaps, Log and Sent, then the
repositories by owner and the sources by kind, each folding open to its pages
and the topic pages under them; on a phone it opens as a sheet from Browse.
`/` goes to the search. Home has a card for each repository, saying what it
is, what it's built on and how many gaps it has left, the sources by kind,
and what was filed lately. Each group, at an address such as
`wiki/owner/<owner>` or `wiki/kind/library`, lists its pages. Gaps lists
every `> [!TODO]` still open, page by page. Log shows what `log.md` says was
filed, newest first, and Sent the entries sent and how each was filed.

Each page opens on its own, at `wiki/<path>` such as
`wiki/repos/timmo001/upkeep`, drawn as GitHub draws Markdown, with its
`[[links]]` going to each page and its gaps drawn as boxes. Under its title
sit the first line of its Summary, its kind, its links, its topic pages and
the day it was checked; a repository's page links to GitHub and its page in
Upkeep, and shows what it uses as cards by kind, each going to the source's
page; a source's page lists the repositories that use it. The pages linking
to it come at the end, and an outline of its headings sits under it in the
side view. A tracked repository's page in Upkeep links to its wiki page.
Typing in the search lists the pages it names first, then the pages whose
text mentions it.

Search by meaning, for a question in plain words, goes through
[QMD](https://github.com/tobi/qmd): keyword and vector search over the wiki,
re-ranked by a local model. Run QMD's HTTP server beside Upkeep's, on
localhost only, since it has no auth of its own, over a collection of the
wiki's folder, and point the server at it:

```bash
qmd collection add ~/notes/wiki --name wiki --mask "**/*.md"
qmd mcp --http --host 127.0.0.1 --port 8181
```

```dotenv
UPKEEP_QMD_URL=http://127.0.0.1:8181
UPKEEP_QMD_COLLECTION=wiki
```

The server passes `wiki_search` with `meaning` and the Wiki page's By meaning
switch through to it, behind its own auth. Keep the collection current with
`qmd update` and `qmd embed` on a timer. Without `UPKEEP_QMD_URL`, a search by
meaning answers that it's unavailable.

### Releases

Every 15 minutes the `unreleased` job compares each repository tracked for it
with its last stable release: the latest one GitHub marks latest, ignoring
drafts and pre-releases, or the whole history before the first. It fetches the
release's tag and the watched branch into a bare clone in `upkeep/unreleased`
in the XDG cache directory and reads every net change from Git objects alone,
without a checkout: each file, the dependencies and metadata behind a
`package.json`, Bun lockfile or `go.mod` change, and the commits since.

A policy gives each change an impact, from `none` for docs, tests and tooling,
including agent and editor config such as `.claude/`, `opencode.json` and git
hooks such as `hk.pkl`, and container files such as Dockerfiles and Compose
files, to `patch` for anything that ships. `application` covers most repositories;
`oxlint-rules` and `system-bridge` know those projects' shipped content,
including the upstream changes behind `oxlint-rules`' vendored submodule. A
file only dependency updates touched since the release is `none` too, such as
a bundle rebuilt for a new dependency or a workflow's pinned action, whatever
the overrides say. A dependency update is Renovate's or Dependabot's, one whose
subject moves something to a version or digest, such as `Update effect to
4.1.2`, lockfile maintenance, or a group's `Update Effect` that Upkeep's App
co-authored. Only an override that names commit `subjects` can count one. A
repository's `overrides` come first, the first match winning, and
`sourceMinorThreshold` suggests a minor release once that many lines of
shipped source changed, leaving out `sourceExcludes`. The highest impact is
the suggestion. A comparison with evidence missing, such as a lockfile it
can't read, says so and is never a claim that no release is needed.

The Releases page lists each repository with its last release, what it
suggests and the next version, and Compare all again reads every one of them
afresh. A repository that has never released may not want to, so it's listed
apart under Never released and isn't flagged, counted or told about anywhere.
Opening one shows its changes worth a release,
the quiet ones folded away, and its commits. Choose sets a change's impact,
and the overall menu sets the whole comparison's; your choices are kept on
the server and stay while the evidence they were made on does. A comparison
that couldn't be read again stays as it was, marked stale, and nothing can be
chosen or published on it until Compare again reads it afresh. The Attention
page lists the repositories with unreleased changes, linking here.

The next version follows the repository's `versioning`: `semver` by default,
moved by the suggestion from `0.1.0` (`1.0.0` for a major) before the first
release; `calver`, `YYYYMMDD.N` on the UTC date; or `fork` and `fork-base-js`,
the upstream's version with the fork's own suffix and count, such as
`2.1.0-me.0`, the upstream's version being its newest plain SemVer tag in the
branch's history, or for `fork-base-js` the one in its `package.json` where
the branch last merged it.

Release in an agent opens one through the worker's `attention.launch`, briefed
with the comparison and your choices. It follows the repository's own release
procedure and skills, writes the release notes from what ships, and checks
the version, title and notes with you before it commits, tags or publishes
anything, then watches the workflows the release starts.

A suggestion at or above `notify.minimumImpact`, `patch` by default, needs
you, so [notifications](#notifications) tell you once for each suggestion;
it doesn't turn the status to `warning`. Each repository's settings go in the
worker's config file, by `owner/name`; one tracked without any takes every
default, on its default branch:

```json
{
  "releases": {
    "repos": {
      "owner/package": {
        "branch": "main",
        "policy": "application",
        "versioning": "semver",
        "sourceMinorThreshold": 50,
        "sourceExcludes": ["**/*.md", ".github/**"],
        "overrides": [
          {
            "paths": ["src/**"],
            "impact": "patch",
            "reason": "Published source changed"
          },
          { "paths": ["**"], "impact": "none", "reason": "Nothing else ships" }
        ],
        "notify": { "minimumImpact": "minor" }
      },
      "owner/fork": {
        "versioning": "fork",
        "fork": { "upstream": "upstream/project", "suffix": "me" }
      }
    }
  }
}
```

An override matches on any of `paths` (globs, matching a renamed file's old
path too), `changeTypes`, `dependencies`, `roles` (`runtime`, `peer`,
`development`, `build` or `unknown`), `submodules` and `subjects`, regular
expressions for the subjects of the commits whose content is still in the
change; its fields must all match, and any value in one.
