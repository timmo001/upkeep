---
title: Running it
description: Run the Upkeep server and workers, pair machines and phones, keep backups, and set the times and rules.
---

Upkeep is one binary, `upkeep`. The same binary is the server, a worker and
the CLI. Install it from a release, or build it with `mise run build`, which
writes `dist/upkeep`.

## The server

```bash
upkeep serve --hostname 127.0.0.1 --port 7272
```

`--hostname` and `--port` (`-p`) default to those values, and can be set with
`UPKEEP_HOSTNAME` and `UPKEEP_PORT`. Put a reverse proxy in front of it for
anything beyond the machine itself.

The server needs two folders, and refuses to start without them:

| Variable           | Is                                                                                        |
| ------------------ | ----------------------------------------------------------------------------------------- |
| `UPKEEP_STATE_DIR` | Where the store (`server.db`) and its backups live                                        |
| `UPKEEP_WIKI_DIR`  | A git checkout of the wiki. Automations, coordinators' pages and verified facts live here |

Everything else is optional:

| Variable                        | Does                                                                                                                                                                                                                                                                                                      |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UPKEEP_ZONE`                   | The time zone work time and schedules are read in. Defaults to the host's                                                                                                                                                                                                                                 |
| `UPKEEP_HOLD`                   | When true, every run holds its outputs for you, as Try it does. Defaults to false                                                                                                                                                                                                                         |
| `UPKEEP_WORK_TIME_COMMAND`      | A command that prints `{"work": true}` or `{"work": false}`, so leave counts as time off. See below                                                                                                                                                                                                       |
| `UPKEEP_GITHUB_APP_ID`          | The GitHub App's ID, with its private key, so workers get installation tokens                                                                                                                                                                                                                             |
| `UPKEEP_GITHUB_APP_PRIVATE_KEY` | The App's private key: the `.pem` as it is, with its newlines escaped as `\n`, or the file in base64. At start the server signs a test token with it and, if it can't, holds a failure on Machines (a repeat replaces it, a start where the key signs withdraws it, and a later incident opens a new one) |
| `UPKEEP_GITHUB_USER_TOKEN`      | Your own token, for the searches an App token can't make, such as what's assigned to you                                                                                                                                                                                                                  |
| `UPKEEP_EVENTS_QUEUE_ACCOUNT`   | The Cloudflare account, queue and token the server pulls GitHub events from. Set all three or none                                                                                                                                                                                                        |
| `UPKEEP_EVENTS_QUEUE_ID`        |                                                                                                                                                                                                                                                                                                           |
| `UPKEEP_EVENTS_QUEUE_TOKEN`     |                                                                                                                                                                                                                                                                                                           |

Whatever is left unset stays off, and the rest runs without it. The queue is
covered in [GitHub events](/events).

### What it serves

| Route                                | Is                                                                                       |
| ------------------------------------ | ---------------------------------------------------------------------------------------- |
| `GET /api/health`                    | Health and the server's lasting `id`, with no token                                      |
| `POST /api/rpc`                      | Every operation, for the CLI, plugin and workers                                         |
| `GET /api/rpc/socket`                | Every operation for the dashboard, on one WebSocket                                      |
| `GET /api/channel`                   | The worker channel                                                                       |
| `POST /api/pairing/start`            | Starts a pairing, with a dashboard token                                                 |
| `POST /api/pairing/complete`         | Completes one, with no token, since the caller has none                                  |
| `DELETE /api/tokens/self`            | Revokes the token it's called with, for a `home-assistant` or `light` token              |
| `GET /api/backups/<id>`              | Downloads a backup, with a dashboard, CLI or worker token                                |
| `GET /api/repositories`              | The repositories `dot` lists, with a dashboard, CLI or worker token                      |
| `GET /api/marks`                     | Every [project's mark](#project-marks), with a dashboard, CLI or worker token            |
| `GET /api/marks/icons?text=<text>`   | Up to 40 icons matching a name or alias, with a dashboard, CLI or worker token           |
| `POST /api/requests`                 | Sends a Just ask message, with a light, `home-assistant`, dashboard or CLI token         |
| `POST /api/requests/files`           | Takes a file as the body, `?name=`, with a light, dashboard, CLI or plugin token         |
| `GET /api/requests/files/<id>`       | Sends a file back, to whoever may see it                                                 |
| `POST /api/requests/files/<id>/link` | A 15-minute address for one file, that needs no token                                    |
| `GET /api/requests/events`           | Streams the token's new messages, or those after `?after=<id>`, as SSE                   |
| `GET /api/home/status`               | The [status document](#home-assistant), with a `home-assistant` token                    |
| `GET /api/home/events`               | The status document as SSE, on connect and on each change, with a `home-assistant` token |
| `GET /*`                             | The dashboard's files, else 404                                                          |

Old dashboard paths are not redirected: the dashboard is [one page](/dashboard).

### Project marks

Each repository and coordinator has a mark, which `GET /api/marks` lists by its
`owner/name` or coordinator id, for every followed repository, every one `dot`
knows and every coordinator. A mark is the first of:

1. A logo from the repository's checkout on the server's machine:
   `docs/public/logo-light.svg` with `logo-dark.svg`, else
   `docs/public/favicon.svg`, or the image `logo` names. A coordinator has the
   logo of the repository with its own name.
2. An icon from Material Design Icons:[^mdi] the one `icon` names, else, for a
   repository only, one a word of its name is the name or alias of, the last
   word first, that no other project has. A suggested icon is never saved.
3. Neither, for two letters.

Its colour is `magenta`, `sky`, `teal`, `blue`, `lime`, `yellow`, `violet` or
`slate`, with a value for a light background, a dark one and a lamp. A
repository has its coordinator's, by remit, unless it sets its own. With none
set it's `slate`, which has no lamp value.

The `marks` setting is keyed by repository or coordinator id, each with an
optional `icon`, `colour` and `logo`, a path inside the checkout. A save that
leaves `marks` out keeps it, and `null` clears it.

A logo is sent as a `data:` address, so it has no address of its own. It must be
inside the checkout after links are followed, be an SVG, PNG, WebP or ICO by
extension and content, and at most 256 KB. Anything else is no logo, with one
line in the server's log. The list has an `ETag`.

[^mdi]:
    [Material Design Icons](https://pictogrammers.com/library/mdi/) by
    Pictogrammers and its contributors, from `@mdi/js` and `@mdi/svg`, under
    the [Pictogrammers Free License](https://pictogrammers.com/docs/general/license/).

### Work time

Work time is the hours in **Settings**, in the server's zone: weekdays 07:00
to 22:00 until you change it. Reads and Shepherd wait for it, and fixes may
run outside it. A pull request handed to Shepherd with hours `any` is the one
exception: while there is one, its hourly sweep runs outside work time too, and
reads only those. If `UPKEEP_WORK_TIME_COMMAND` is set, its answer counts too, so
a day off stops work time. Its answer is cached for 10 minutes. With no command,
or when it fails, only the hours count.

### The server's log

A request gets a line in the journal only when it fails (a status of 500 and up,
or an error) or takes over a second. A WebSocket stays open as long as its link,
so how long it took never counts against it.

## Tokens and pairing

Every caller has a token with a scope:

| Scope            | For                                                                             |
| ---------------- | ------------------------------------------------------------------------------- |
| `dashboard`      | The web dashboard and the Android app                                           |
| `cli`            | The CLI                                                                         |
| `plugin`         | The OpenCode plugin, so agents can call Upkeep                                  |
| `worker`         | A worker, and the `upkeep` command on its machine. The token names its machine  |
| `light`          | Someone who only asks for things, through [Just ask](/dashboard#just-ask) alone |
| `home-assistant` | [Home Assistant](#home-assistant): status and requests, and nothing else        |

A `light` token carries the person's name and, if you pick one, their Home
Assistant person. It may only ask who it is, read and write its own requests,
and manage its own push subscription or revoke itself: every other operation and HTTP route
refuses it. People and speakers are read from Home Assistant with the
`ha-bridge` command on the server's machine; without it there's nobody to pick
and nothing is announced.

A worker token may call everything a `cli` token may, so the `upkeep` command on
a paired machine can do what you can. The plugin's token, which the `upkeep`
command in an agent session uses, is a full admin: it also issues, revokes and
re-scopes tokens, starts pairings, creates, changes and retires coordinators,
forgets machines, prunes the Log, sets the primary Inbox, switches a session's
model, types into a session, answers permissions and approves or rejects wiki
changes. A token or pairing code an agent makes ends up in its transcript.

### Sign-ins that can approve

Approving a [pull request](/dashboard#pull-requests) opens it in your name, so
only a sign-in that counts can do it. A sign-in counts when you said it was
yours, or when one that counts made it, paired it or made it count. One an
agent's token made, raised from `light` or started a pairing for never counts.
Only a sign-in that counts can revoke another that does, or make it `light`.

Sign-ins from before this was recorded are asked about once, from any of them:
pick the ones that are yours. If none that counts is left, the same choice opens
again, once, from any `dashboard` sign-in, including one an agent made, so check
the Log and the Inbox: each time says which were picked and from where. Upkeep
can't tell that a device is lost, so a lost one that counts keeps counting until
another that counts revokes it. If it was your only one, the choice doesn't open
again.

This makes a faked approval harder, not impossible: a session can read a saved
sign-in from disk.

An agent's words and answers never read as yours:

- What it types into a session (`upkeep sessions say`) starts with a line naming
  the agent, in the session and in its chat. It can't run a slash command there,
  which couldn't say who ran it.
- Its answer to a permission or a wiki change shows as `Answered by the agent
<session>` in Decisions, the Log and the Inbox, the asking session is told the
  same, and one that names no session is refused. The first answer stands,
  yours or an agent's, and the other is told who answered.
- On any other held item, its answer records what you said in chat, as
  `Answered in chat, recorded by <session>`.

The `upkeep` command in a shell with `OPENCODE_SESSION_ID` set names that
session, so its answers and messages show as the agent's too. Naming the session
says who spoke; it doesn't prove it.

Not open to the plugin's token: the GitHub token, marking an Inbox reply handled,
your push notification subscriptions, requests from home other than its replies,
and what only a worker calls.

The first token is made on the server's own machine, with no server running
needed:

```bash
UPKEEP_STATE_DIR=/var/lib/upkeep upkeep token issue --scope dashboard --name first
```

It prints the secret once. Give it to the dashboard by setting `upkeep.token` in
the browser's local storage for the server's address. After that,
pair everything else from **Settings**, in **Tokens and pairing**: choose a
scope (and a machine, for a worker, a name, for Home Assistant, or a name and
Home Assistant person, for a light user) and press **Start pairing**. A code
lasts 10 minutes and works once.

```bash
upkeep pair <code> --server https://upkeep.example.com --name workstation
```

`pair` saves the server and the token to `upkeep/client.json` under
`XDG_CONFIG_HOME` (or `~/.config`), readable only by you. `UPKEEP_SERVER` and
`UPKEEP_TOKEN` override it (`UPKEEP_PLUGIN_TOKEN` stands in for the token when
`UPKEEP_TOKEN` isn't set, so a shell in an agent session calls as the plugin
does). A phone pairs by typing the address and entering
the pairing code that **Settings** shows. See [The Android app](/android).

## Home Assistant

Upkeep's Home Assistant integration pairs for a `home-assistant` token. It can
send requests and follow their answers, read the status document and revoke
itself. Every other operation and route refuses it, so it can't read your work
or answer for you. A request from it counts as a light user's, never as your own
words, in a thread of its own.

Pairing takes an optional `scopes` list of the kinds the caller can use. A code
of another kind is refused with 409 and still works.

`POST /api/requests` answers within about 20 seconds, with a 503 only when
the coordinator never got the request. If it is still being handed it then, the
answer is a 200, and should that handover fail, the thread gets a short reply
saying so.

`DELETE /api/tokens/self` answers 204, or 401 once the token is gone. However a
token is revoked, its open streams end within 25 seconds. On the new routes, a
token of the wrong kind gets 403 and an unknown one 401, with the reason under
`message`.

### The status document

| Field            | Is                                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| `version`        | The server's version                                                                                              |
| `open`           | What waits on you: each item's `id`, `kind`, `urgent`, `coordinator` and `area`, never what it's about            |
| `project`        | The [project](#project-marks) of the one in `open` that Decisions shows first; left out when none waits           |
| `working`        | How many `agents` and `runs` are working                                                                          |
| `machines`       | Each one's `id`, `name`, `version`, `os`, `arch`, `connected` and `working`. An absent one keeps its last details |
| `coordinators`   | The active ones: `id`, `name`, `working` for its own session and `agents` for the others working under it         |
| `backup`         | When the newest intact backup was made; left out if there's none                                                  |
| `inboxQuestions` | How many wait in the Plannotator Inbox, leaving out what `open` holds, or `null` when that's unknown              |

`project` has the `name` of the decision's repository, else of its coordinator,
and `colour`, its lamp value as three numbers, left out when it has none. It's
the one thing here that names your work. The integration gives both as the
`project` and `colour` attributes of the sensor counting every decision waiting.

`inboxQuestions` counts each open question, and one for a thread that waits for
something else, such as a plan. Each worker's door reads its Inbox's list, linked
computers' threads too, every 30 seconds, and the server keeps the last in
memory: its own machine's, or another's while that one is away, and `null` with
none from the last two minutes. A plain report, a snoozed thread and a guided
review with no question don't count.

`/api/home/events` sends `event: status` with the whole document as its data,
when it connects and then when something changes, at most once every 5 seconds,
with a keep-alive every 25.

### Finding the server

A server with an `https` `UPKEEP_PUBLIC_URL` announces itself on its network as
`_upkeep._tcp`, with the TXT fields `id`, `version` and `url`, so Home Assistant
can find it. `UPKEEP_ANNOUNCE=false` turns that off, and `UPKEEP_ANNOUNCE_NAME`
sets the name it announces, `Upkeep` and the end of its id by default. A network
without multicast only means nobody finds it: enter the address instead.

## Workers

```bash
upkeep worker
```

A worker pulls runs from the server over its channel and runs the steps. Pair
a worker with the `worker` scope and its machine name; then `upkeep worker`
needs nothing more. Without a pairing, pass `--server` and `--machine` with
`UPKEEP_TOKEN`.

A worker reads `upkeep/worker.json` under the same config folder, or the file
`--config` names. Every key is optional:

| Key                            | Does                                                                        |
| ------------------------------ | --------------------------------------------------------------------------- |
| `token`                        | The worker's token, when it isn't passed another way                        |
| `selfUpdate`                   | The command `upkeep self-update` runs, as a list, with `{version}` replaced |
| `tools`                        | Overrides the probe for which tools are on `PATH`                           |
| `steps`                        | The step ids this machine takes. Empty or absent means every step           |
| `settings`                     | A section for each step that has settings of its own, such as `shepherd`    |
| `systemBridge`                 | This machine's System Bridge address, shown with the machine                |
| `checkouts`, `runners`, `door` | Where it keeps checkouts, how it starts agent sessions, and its Inbox door  |

The server places each run on a machine that can do its steps, so a machine
without an agent runner never gets an agent step.

A coordinator can have an ordered list of machines for its workers, set beside
its remit in **Settings**. A worker started without naming a machine goes to
the machine on the list with the most room that can take it now, and waits if
none can. Room is how far it is under its load limits and how much of its
processor is free, less what the sessions it was just given and the runs in hand
take. The
list's order decides between machines whose room is close. Without a list every
machine is a candidate, and one that reports its load comes ahead of one that
doesn't. **Coordinators run on**, under Times and rules, starts every
coordinator's own session on one machine: a fresh session moves there, and its
workers stay where they are. Forgetting a machine takes it off every list, and
clears **Coordinators run on** if it named it.

A start that names a machine treats the name as a wish. It goes there while
that machine has room; otherwise it goes to another on the list that has some,
and waits for any of them when none has. The answer says where it started and
why, as `Started on Laptop: Station is full`, the agent's view says the same,
and the asked machine's card counts the starts that went elsewhere in the last
hour.

A start that can run nowhere else says so with `needs`: `what` is `hardware`,
`service` or `checkout`, and `why` is a sentence for whoever reads the waiting
list. It goes only to the machine it names, waits while that's full for 20
minutes at most, then starts anyway. A `directory` that's a worktree, or that
no other machine has had a session in, counts as a `checkout` need by itself.
A coordinator's own session, a run's agent and what you start on the dashboard
go to the machine named, however loaded it is.

A start can carry files. `sessions start` takes `files`, full paths on the
caller's machine, such as the brief, a spec or pictures. The server keeps them
with the start, and the worker that runs it saves them on its own machine and
lists them at the end of the prompt, so work isn't tied to the machine that
holds its brief. They have an attachment's limits, and a path that doesn't
exist, a folder or a secret such as an `.env` file is refused before anything
starts.

### Machine load

Every 15 seconds a connected worker reports its memory, swap, processor use,
5 minute load average, memory pressure, how much of the time something waited
for the processor over the last minute (`some avg60` in `/proc/pressure/cpu`),
the free disk where its worktrees are and, with a battery, whether it's plugged
in. It reads them from `/proc` and `/sys`, so only Linux machines report. It
also reports how long OpenCode takes to answer: the median, over the last
minute, of the calls for its active sessions that the worker makes anyway, a
failed one at its full length. That's left out while OpenCode isn't running. On
a machine running System Bridge with a graphical session, it also reads from
System Bridge's data files whether someone is at it (input in the last 5 minutes
and not locked) and whether a game or full-screen app is showing. The server
keeps the latest reading in memory, and after 60 seconds without one the load is
unknown. `upkeep machines list` shows it, with how many agent sessions and runs
each machine has, and says what state it's in:

| State      | When                                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `full`     | For 30 seconds: memory over 75%, swap over 55%, something waiting for the processor 30% of the time, or OpenCode taking 1 s    |
| `stressed` | For 60 seconds: memory over 85% with swap over 75%, or memory at 92% or swap at 90%. A busy processor or OpenCode never counts |
| `calm`     | Otherwise. A full machine needs 30 seconds under 70% memory, 45% swap and half the processor waiting and OpenCode limits first |

Memory or swap past its stressed limit, 85% or 75%, makes a machine `full` at
once. The state says since when, and whether memory, swap, the processor or OpenCode
caused it. A stressed machine stays so until it has met no stressed limit for 60
seconds, then is full, or calm if it has been under the lower numbers that long.
While someone is at a machine that has its own `inUse` limits, those say when
it's full; on any other, being in use changes nothing. A busy processor with
nothing waiting for it isn't full. A worker that sends no processor waiting yet
is full once its load is 1.5 times its threads (0.8 under `inUse` limits), and
clears under 1.1 times (0.4).

A machine that's full or stressed takes no new work, and nor does one with a
`hold`:

| Hold         | When                                                     |
| ------------ | -------------------------------------------------------- |
| `battery`    | It isn't plugged in                                      |
| `fullscreen` | A game or full-screen app is showing                     |
| `disk`       | Under 25 GB free where its worktrees are                 |
| `stale`      | It was reporting its load and hasn't for over 35 seconds |

A new session goes to another machine, and a run waits in the queue until a
machine can take it, though one already leased keeps going. A machine also takes
no more new sessions within 30 seconds than it has lanes (one while someone is at
a machine with `inUse` limits),
and runs one run at a time while someone is at it. A machine whose worker
reports no load is never held back. One that does report is `stale` on a new
connection, such as after a server restart, until its first report is in, and
for 35 seconds at most.

A run for one machine still goes to it when it's full, stressed, low on disk or
stale, as its own update and clean-up are what clear that. On battery or with
something full screen it waits, unless you started it by hand or it's landing
your answer to a review. An answer an agent gave waits as other runs do. The
live view says when a run is waiting for its machine to come on, be plugged in
or close a full-screen app. A coordinator's session goes to the machine set for
it when no machine with room can run it.

Whether a machine takes sessions is about agents from outside its runs, such as a
coordinator's workers. A run's own agent starts on the machine running it, and if
it can't, the run says why. Switching a machine to take no runs stops new ones
only, apart from its own updates: a run already there still starts its agent and
finishes. The updates that still get through are runs for that machine with a
`machine-stages` step and no agent step, for any stage but `health`, `disk` and
`clean`, so its checks and cleaning wait until it takes runs again.

What a run's step runs for a repository (its checks, tests, builds, lock files
and installs) gets a systemd scope of its own in `app-agents.slice`, named
`Upkeep run run_…`, so that slice's limits hold it rather than the worker's
service. Cancelling the run ends the whole scope, and so does the worker
stopping. Without systemd it runs in the worker's own group.

A new worker's session that names no machine, with none able to take it, waits
rather than fails: `sessions start` returns it at once as `waiting` with
`queued`, and its `wait_` id, and says what each machine it may go to lacks,
such as `Station is full (processor)` or `Laptop is off`. Waiting starts are given machines oldest first as
there's room, and each is then `starting` there until it becomes a new session
that `replaces` the waiting one. A machine that's slow to make one holds up no
other start. Wakes and
`sessions end` on the `wait_` id follow through to it, and so does reading its
transcript. It can't be moved until it has started. They survive a server
restart, and are cancelled when their work is done. One limited to its
coordinator's machines stays limited to them, and is cancelled when all of them
are forgotten. Those of a retired coordinator go to its successor.

The settings' `loadLimits` changes the numbers: `full` and `stressed`, each with
`memory` and `swap` in percent, `processorWaiting` in percent,
`opencodeAnswerSeconds`, and `minFreeDiskGb`, where 0 means no floor.
`machines` gives a machine id its own of any of these, and what it leaves out
comes from the general ones. Only there can it have `inUse`, with its own
`memory` and `processorWaiting` (neither over the limit otherwise): they hold
while someone is at it, which then also takes one new session at a time. In the
dashboard, **Limits** on a machine's card in **Settings** sets them.
A machine clears at 5 points of memory and 10 of swap under `full`, and under
half of `processorWaiting` and `opencodeAnswerSeconds`. One of memory or swap is
enough to be stressed at 7 and 15 points over `stressed`.

### Self-update

```bash
upkeep self-update --version latest
```

This runs the worker's `selfUpdate` command by hand. The server asks the same
thing of a worker with its `worker.selfUpdate` operation. The worker then
drains: it stops taking runs and exits, so its service manager restarts it on
the new binary. A worker with no `selfUpdate` command fails with that said.

A SIGHUP drains it the same way, which is what the `upkeep-git` package's
upgrade and `systemctl reload upkeep-worker.service` send, so a new build is
live within minutes whatever the worker is doing:

- It takes no new runs.
- A run in an agent step is handed back to the queue at once: its agent
  session carries on in OpenCode and its workspace is kept, and once the worker
  is back it picks the run up again on that session, with no second session and
  nothing lost.
- A run in another step gets up to two minutes to finish and report, so a run
  that upgrades the package its own worker runs from, such as the `first-party`
  stage, ends `succeeded`. After that it's handed back too, to start again.
- Then the worker exits 75 and its service restarts it on the new binary. A
  second SIGHUP while it drains hands everything back and restarts it now.

A worker that hangs on its way out exits anyway: 9.5 seconds after its drain
ends or after a SIGTERM, and, should the drain itself hang, 2 minutes 20 after
the first SIGHUP or 20 seconds after the second. It says so in its journal.

While a worker drains, `upkeep machines list` shows its restart: the version
installed on the machine against the one it still runs, and so does the
dashboard's machines page.

A SIGTERM hands every run back and exits within the service's stop timeout of
10 seconds, so nothing is killed with a run in hand.

A script that stops the worker for a while can say what for. It writes one line
just before the stop:

```bash
mkdir -p "$XDG_RUNTIME_DIR/upkeep"
echo "an OpenCode restart" > "$XDG_RUNTIME_DIR/upkeep/stopping"
```

The dashboard then reads "paused for an OpenCode restart" rather than
"stopped", and the chat says so for 30 minutes. It's still a stop: the
machine's agents stay on it. The worker reads the line once and ignores one
more than a minute old.

### Swapping a tested build in

On the machine that runs the server and a worker from the `upkeep-git`
package, a checked branch build can go live without waiting for CI to publish
the package:

```bash
mise run live:swap       # --check runs and records mise run check first
mise run live:status
mise run live:rollback   # --package returns to /usr/bin/upkeep
```

`live:swap` needs a clean, committed worktree whose `mise run check` passed (it
asks Checks for that exact check, or runs and records it with `--check`), the
live protocol (a change needs `--allow-protocol`, and says which workers it
would refuse; a server that doesn't answer can't be checked, so it needs the
flag too) and no run mid-step, and the live swap, if there is one, must be on
`origin/main` (fetched first) or in the build's own history, else the swap is
refused naming it, until its owner's push lands and this branch is rebased, or
`--force`. It builds, then under the swap lock checks for runs and the live swap
again, copies the binary to `~/.local/lib/upkeep/<version>/`, points the
server and worker units at it with a systemd drop-in, restarts the server,
brings the worker up on it (drained when it is running, restarted at once when
it is waiting, stopped or failed) and waits for both to report the new
version. Pacman's files are never touched. The previous swapped build stays
for `live:rollback`, and `~/.local/lib/upkeep/swap.log` records each swap,
rollback and hand-back. A swapped build reports a version ending in `-swap`,
which `upkeep status` and the machines list show.

`live:swap`, `live:rollback` and the first-party stage's hand-back each take
one lock (`~/.local/lib/upkeep/swap.lock`) while they read and change the swap,
so none acts on a swap another has replaced: the hand-back gives way to a swap
in progress, and only removes the swap it evaluated. A rollback checks the
target's protocol against the live server's as a swap does (`--allow-protocol`
accepts a difference), and a swap that doesn't come up is rolled back to the
build before it without keeping the failed one to return to.

OpenCode loads the Upkeep plugin from the machine's live checkout
(`packages/opencode`), so a swap also fast-forwards that checkout to the
swapped commit, only when it is clean, on `main` and the commit is on
`origin/main` (it fetches first, and never discards anything or moves `main`
to a commit that isn't published), and rebuilds the plugin part with
`mise run build:opencode`. A branch build isn't on `origin/main`, so for it the
checkout stays where it is and the swap says the plugin stays at the
checkout's commit. OpenCode sessions pick the plugin up on their next reload
or service restart, which a swap doesn't do. A rollback doesn't rewind the
checkout.

When the `first-party` stage leaves a package installed whose commit contains
the swapped commit (`git merge-base --is-ancestor`), it removes the drop-ins,
restarts the units onto the package and logs it. A package older than the swap
leaves the swap in place. Push the commit you swapped, so its SHA is the one
the package is built from. `live:swap --dry-run` checks everything, and with
`--check` records the check, without building.

Every `first-party` run, swapped or not, also brings the live checkout
(`~/repos/upkeep`) to the installed package's commit the same way (a
fast-forward, only when it is clean, on `main` and the commit is on
`origin/main`), rebuilds the plugin part
and logs it, so the plugin can't fall behind the package. A checkout that is
dirty or off `main` is left alone, with a line in the run's log.

### Selftest

```bash
upkeep selftest
```

Boots a server and a worker on a temporary folder and runs a `noop`
automation through the gate. It proves the server, the gate, a worker's channel
and the log work together, touching neither GitHub nor an agent. It prints
`selftest passed`, or the step that failed.

## Backups

The store is one SQLite file. A backup is a consistent copy of it, taken with
`VACUUM INTO`, with its own integrity check, generation, size and SHA-256.

```bash
upkeep infra backup
upkeep infra backups
```

The oldest copies beyond `backupsKept` (7 by default) are deleted after each
new one. A copy that fails its integrity check is kept apart, so a run of bad
copies never pushes out the last good one. **Settings** lists them under
**Backups**, and `GET /api/backups/<id>` downloads one.

Upkeep never restores for you. Check a copy first:

```bash
upkeep infra checkRestore --json '{"id":"<backup id>"}'
```

It reads the copy's generation, and refuses with a reason when a restore would
be wrong:

| Reason             | Means                                                              |
| ------------------ | ------------------------------------------------------------------ |
| `no-generation`    | The copy has no generation, as a store from before the rebuild has |
| `other-generation` | It's from another generation of the schema                         |
| `integrity`        | It fails its integrity check                                       |

When it passes, it lists the rows per table the copy holds. To restore, stop
the server, put the copy in place of `server.db` in the state folder and start
it again.

## Settings

Every time and rule is a setting, changed in **Settings** and never hard-coded.
They apply at once.

| Setting                    | Is, by default                                                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Decision check             | On, Mondays at 08:00                                                                                                                                                                             |
| Wiki batch                 | Decision changes reach you at 10 entries or after 24 hours                                                                                                                                       |
| Work time                  | Weekdays, 07:00 to 22:00                                                                                                                                                                         |
| Quiet follows work time    | Decisions and Issues and PRs open on Work in work time and Personal outside it or while away, and on All when this is off. Issues and PRs takes its default when the list loads or refreshes. On |
| Fresh session days         | A coordinator's session older than this and idle is replaced. 7                                                                                                                                  |
| Backups kept               | 7                                                                                                                                                                                                |
| Repositories               | Every repository Upkeep follows. Those in no remit go to General                                                                                                                                 |
| Push first                 | Repositories where agent changes push first and are reviewed after                                                                                                                               |
| Interests                  | What the catch-up reads for you beyond your repositories, in plain words                                                                                                                         |
| Herdr spaces               | The Herdr workspace each coordinator's visible sessions open in                                                                                                                                  |
| Terminal opener            | The command the Herdr connector opens a terminal with                                                                                                                                            |
| Models                     | An ordered list of models for each role, and the lists a coordinator or a repository sets for itself                                                                                             |
| Your name                  | The name your messages on Just ask are known by                                                                                                                                                  |
| Answered by                | The coordinator that answers your messages on Just ask, light users and speakers. General when none is picked                                                                                    |
| Your Home Assistant person | Optional. Says whether you're home when you write on Just ask                                                                                                                                    |
| Speakers for replies       | The Home Assistant satellites a reply to a light user who is home is announced on, from 08:00 to 21:00. None                                                                                     |
| Project marks              | The icon, colour and logo set for a repository or a coordinator, as `marks`. None. See [project marks](#project-marks)                                                                           |

Nothing picks a model for another: each role's models come from the models
setting, and a session starts on the first of its list. Settings also holds each
coordinator's description and remit, the tokens, the machines and the
notification subscriptions.

Saving a model list also moves the open sessions whose list it was, to its first
model not cooled down and with room for what they hold: a session in a turn from
its next step, without being stopped or sent anything, and an idle one the next
time it runs. One on a machine that's offline, or held by a move, moves when it's
back. A model picked by hand for a session, or named in a subagent call, stays,
and the session takes the new list for where it goes if that model fails.
`general` and `explore` subagents have no list. Each session moved shows a Moved
line, and the Log has one row for the save.

A session also moves down its list when its model fails: at once for a usage
limit or a reply the provider blocked, after one more try for a provider error,
and to a bigger window when what it holds doesn't fit.

A provider that isn't signed in on a computer (Claude Code saying it isn't
logged in, a provider's 401, or an OpenCode that serves none of its models) is
passed over there. The session moves at once to the next model from another
provider, and that computer's sessions skip the provider for four hours, or until
its OpenCode restarts. Other computers carry on using it. Decisions holds one
card for each computer and provider, saying how to sign in. It goes by itself
once the provider answers there, and stays away once dismissed. A session that
moved goes back between turns once the computer stops skipping the provider. With
nothing else on the list signed in, the session stops with what the provider
said.

A model OpenCode doesn't serve, on a computer that serves others of its provider,
is only that model missing: the session moves to the next one, and nothing is
skipped or raised.

A run whose turn fails waits for its session to move rather than asking it for
its answer, and fails with what the provider said when there's nowhere to go.
