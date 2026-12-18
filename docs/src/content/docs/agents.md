---
title: Agents
description: Let an agent read what Upkeep runs through its Code Mode tools, MCP server or CLI, with the upkeep skill.
---

Upkeep gives agents the same operations people get, from one list, following Groundwork's [behavior conventions](https://groundwork.timmo.dev/behavior). The operations are the MCP server's tools, and Code Mode runs those same tools through the binary:

| Surface   | How                                                                         |
| --------- | --------------------------------------------------------------------------- |
| Code Mode | The OpenCode plugin adds the `upkeep` namespace from the manifest           |
| MCP       | `upkeep mcp` serves the operations on stdio                                 |
| CLI       | Every command that returns data takes `--json`                              |
| Skill     | `upkeep` tells an agent which to use, Code Mode first                       |

`upkeep agent tools --json` prints the manifest: each tool's input schema and
access, in the shape `dot agent tools --json` prints. `upkeep agent call <tool>`
runs one with its input as JSON on stdin and prints its result as JSON.

| Operation         | Access | Does                                                    |
| ----------------- | ------ | ------------------------------------------------------- |
| `status`          | Read   | Says what needs you, the parked jobs and live workers   |
| `jobs`            | Read   | Lists the jobs Upkeep runs                              |
| `runs`            | Read   | Lists runs on the server, newest first                  |
| `log`             | Read   | Prints a run's log                                      |
| `run`             | Write  | Queues a run, reusing one of the same job still waiting |
| `cancel`          | Write  | Drops a queued run, or stops a running one              |
| `retry`           | Write  | Runs a finished run again, a heal as the same heal      |
| `dismiss`         | Write  | Clears what a run left for a person                     |
| `unpark`          | Write  | Lets a parked job be queued again                       |
| `pause`           | Write  | Turns a job off until it's resumed, saying why          |
| `resume`          | Write  | Turns a paused job back on                              |
| `schedules`       | Read   | Lists the schedules on a run's agent session            |
| `schedule`        | Write  | Pauses, resumes or deletes one of those schedules       |
| `schedule_add`    | Write  | Schedules a prompt in a run's agent session             |
| `notes`           | Read   | Lists the notes agents read, and any flagged stale      |
| `note_add`        | Write  | Keeps a note for a repository, Upkeep or attention      |
| `note_edit`       | Write  | Changes a note's text or expiry                         |
| `note_delete`     | Ask    | Deletes a note                                          |
| `note_stale`      | Write  | Flags a note as out of date, asking you about it        |
| `note_keep`       | Write  | Keeps a flagged note, clearing the flag                 |
| `tasks`           | Read   | Lists the coordinator's open tasks, or all with `all`   |
| `task`            | Read   | Reads one task with its links                           |
| `task_add`        | Write  | Starts a task, with any links it already has            |
| `task_edit`       | Write  | Changes a task's title, state or summary                |
| `task_link`       | Write  | Links a thread, session, pane, issue, pull or run       |
| `task_unlink`     | Write  | Takes a link off a task                                 |
| `task_delete`     | Ask    | Deletes a task                                          |
| `worker_start`    | Write  | Starts a worker on a task with its prompt, and links it |
| `worker_take`     | Write  | Takes on a session or pane you didn't start             |
| `workers`         | Read   | Lists the workers Upkeep started or took on, and states |
| `worker`          | Read   | Reads one worker's state                                |
| `worker_read`     | Read   | Reads a worker's last reply or the end of its pane      |
| `worker_send`     | Write  | Sends a worker another prompt                           |
| `worker_stop`     | Write  | Stops a worker, keeping a worktree with work in it      |
| `swarm_start`     | Write  | Starts several workers for a task, to split or compare  |
| `swarm`           | Read   | Compares a task's swarm: state, commits and diff stat   |
| `swarm_stop`      | Write  | Stops a swarm's workers except the ones kept            |
| `wiki_add`        | Write  | Sends a piece of work's findings for the wiki at once   |
| `wiki_entries`    | Read   | Lists the entries sent for the wiki and how each went   |
| `wiki_search`     | Read   | Finds the wiki's pages matching every word              |
| `reports`         | Read   | Lists configured structured and agent reports           |
| `report_get`      | Read   | Reads one report's definition, latest entry and history |
| `report_add`      | Write  | Creates a new structured or agent report                |
| `report_edit`     | Write  | Edits a report's schedule, prompt, sections or Inbox    |
| `report_delete`   | Ask    | Deletes a report and its saved history                  |
| `report_export`   | Read   | Exports an entry as a standalone HTML page or Markdown  |
| `report_run`      | Write  | Queues a manual run of a report now                     |
| `wiki_page`       | Read   | Reads one wiki page in full                             |
| `proposals`       | Read   | Lists what source reviews proposed, and your answers    |
| `proposal_answer` | Ask    | Answers a proposal as you said                          |
| `shepherd`        | Read   | Lists Shepherd's pull requests, held fixes and settings |
| `shepherd_events` | Read   | Shows what Shepherd noticed on one and its fixes        |
| `shepherd_stop`   | Write  | Stops Shepherd fixing a pull request, saying why        |
| `shepherd_resume` | Write  | Has Shepherd fix a stopped pull request again           |
| `shepherd_pause`  | Write  | Pauses all of Shepherd, or carries on                   |
| `shepherd_answer` | Ask    | Answers a held fix as you said                          |

`opencode_restart` (write) restarts this machine's OpenCode service only once no session but the caller's is running a turn, since a restart stops their tools. On timeout it restarts nothing and lists the sessions still running.

`status`, `runs`, `log`, `run`, `cancel`, `retry`, `dismiss`, `unpark`, `pause`, `resume` and the `schedule`, `note`, `task`, `wiki`, `proposal` and `shepherd` operations talk to the server in `UPKEEP_SERVER` as the admin in
`UPKEEP_ADMIN_TOKEN`, from the environment or `~/.config/upkeep/admin.env`.
`jobs` and the `worker` operations run on the machine that calls them, so they
need no server, except for a headless worker on another machine, which is
reached through the server and that machine's channel.
`run` with the `assist` job also takes `url`, `ask` and optionally `agent`, to
have an agent draft a comment that waits for your approval in the Inbox; see
[Assist](/running#assist).
Managing tokens stays a CLI command for people, since it
hands out secrets.

## Swarms

A task can have several workers at once, started in one call and linked to it:
no agent talks to another, and the coordinator reads their results and
decides.

- **Split:** `swarm_start` with `parts`, two or more independent pieces, each
  with its own `title`, `prompt` and `repo`, and optionally `model` and
  `variant`. Each gets a worktree of its own and is told to do only its part.
- **Compare:** `swarm_start` with `prompt`, `repo` and `runs` (2 to 5, so "x3"
  is `runs: 3`) runs the same task in parallel worktrees, each on its entry of
  `models` when given. Each run commits to its branch and is told not to push
  or merge.

`swarm` reads the swarm back side by side: each worker's state and last reply,
its branch, uncommitted changes, unpushed commits and diff stat. Once one is
chosen, `swarm_stop` with it in `keep` stops the others and removes their
worktrees; a worktree with work that isn't committed and pushed is kept, with
a note, unless `discard` says to drop it. A part that can't start is reported
in `failed` while the rest run.

## OpenCode plugin

The plugin in `packages/opencode` reads the manifest from the `upkeep` on your
`PATH`, so its tools always match the binary. Write tools ask first, under the
`upkeep.write` permission.

It also gives every session the wiki. When a session starts in a checkout,
the plugin looks up the wiki page of its repository, the `upstream` remote's
first and then `origin`'s, and adds the page's summary and decisions to what
the agent is told, with decisions given by their headings when they run long.
After the agent pushes, through `dot git commit --push`, `dot.git_commit` with
`push: true` or `git push`, the push's result carries a note asking it to file
what the session settled or learned with `wiki_add`. A checkout with no page
gets neither.

Each Inbox thread a session starts, with the `plannotator_inbox` tool's
`send_message` or `submit_guide` and no `reply_to`, ends with where the
session is: its ID, the machine's name and the folder. Replies in a thread
don't repeat it.

Sessions of the `coordinator` agent are also told where their own records
stand: their open tasks, with each one's state, summary and links, and their
notes scoped to `coordinator`, the standing context that isn't a fact about a
repository. Several coordinators can run at once, so each is given its own
tasks, the ones linked to its session, plus any task no open coordinator is
linked to. The brief is read again after each compaction, and after the agent
changes a task or note, and a compaction asks the summary to keep each open
task's id, Inbox thread, workers and anything waiting on you. When the agent
marks a task done or failed, the plugin queues a compaction to run once its
turn ends, so the session stays small as work finishes.

Upkeep's worker also watches every coordinator session and the workers they
started (headless on this machine's OpenCode service or another machine's, or
in hc terminals here and on other machines). A worker is a session marked as
one or linked to an open task. Headless workers on other machines, started
there or taken on, are followed by their machine's session events through the
server, and nudged by that machine's own watcher; while their machine is
offline they keep their last state rather than counting as gone. A top-level `coordinator` session is never a worker, though
`worker_start` and `swarm_start` link it to the task too: that link makes it
the task's own coordinator, the one woken about that task. When a task has
more than one, the newest-linked one that isn't archived is woken. A task with
no open coordinator, or a worker with no task, goes to the newest-updated
coordinator, so you can start a fresh coordinator for unrelated work while
another runs.

- When a worker goes idle without finishing its task, the worker nudges that
  same session in place (`hc send` for a pane, or
  `POST /api/session/:id/prompt` on OpenCode's service for a headless one),
  never starting a new session. If the nudge doesn't take, it tells you in the
  Plannotator Inbox.
- It keeps its own persisted list of working OpenCode sessions outside
  OpenCode (`$XDG_STATE_HOME/upkeep/watcher-state.json`), so when OpenCode
  restarts for an update, reload or crash, it nudges every previously working
  session back in place once the service returns, including every coordinator
  that was working. A restart is seen by the service's identity (its
  registration's `id` and `pid`) changing, even at the same address.
- A restart also stops every background run, such as a Tear run or a `flock`
  wait, because its shells are the service's children, and nothing wakes the
  worker that started it. So after one, every idle worker on that machine is
  told its background runs were stopped and to check and rerun them, unless
  its task waits on you.
- A turn left dead shows `working` with nothing happening, and a prompt would
  only queue behind it. That's one begun before the service restarted, or
  one whose session hasn't changed for 30 minutes with no shell command
  running in its folder. The worker interrupts it first, then sends the same
  kind of check-in, and the nudge counts as taken only once the session
  changes after it. One that doesn't take is reported once, as other nudges
  are, and not interrupted again.
- When a worker's state changes to `blocked`, `done`, `failed` or `gone`, the
  worker prompts that task's coordinator over OpenCode's API, once per
  coordinator with only its own updates, and does nothing in between. A
  headless worker is `blocked` while it has an open question or a pending
  permission prompt, and the wake says what it waits on, such as
  `waiting on a permission prompt (bash: git push origin main)`.
- Once any top-level session on the machine, a worker or not, has been
  working on one turn for 30 minutes, the worker checks in on it, and again
  every 30 minutes while that turn runs. A throwaway session on a small model
  (`github-copilot/claude-haiku-5.5` as the read-only `plan` agent, with every
  tool denied) reads its newest messages and answers in one line whether it's
  fine or stuck: looping, a tool that's hung, waiting on something that won't
  come, or nothing done since the last check-in. A session waiting on a
  question or permission prompt is stuck without asking a model. Nor is one
  queued on a shared `flock` lock, such as the browser Tear lock, asked about:
  a waiter is waiting, never stuck, and its line says its place in the queue.
  Only the holder can be stuck, past the `timeout` in its own command or
  using no CPU, and it has held the lock since its command started, not since
  it began waiting. The line
  becomes the summary of the task the session is linked to, or shows on the
  session in the dashboard when it has none. Only a stuck turn wakes anyone:
  its task's coordinator, else you, under Needs you, until it's fine again or
  its turn ends. Nothing routine is posted in the Inbox. The throwaway session
  is archived once it has answered; it carries `upkeep.checkIn` metadata, so
  it's never checked in on, watched as a worker or listed among the
  sessions. A worker already reported blocked isn't checked in on.
- When you reply in a thread a coordinator sent in, the worker prompts the
  coordinator of the task that thread is linked to, else the newest
  coordinator that sent in it. A thread only an archived coordinator sent in
  is read too, so its replies still wake the task's open coordinator, or the
  newest one.

## Taking a session on

A coordinator can pick up a session it has no memory of with `worker_take`: an
OpenCode session by `session`, or a Claude Code, Pi, Codex or OpenCode agent in an
hc terminal by `pane` (its address, such as `t7`), with `machine` for one on another machine. It reads the
session's history for you, in compact form: what it is, where, its state, the
person's latest requests, what it last said and did, and what it waits on, so
you never read the whole of it. Then it links the session to the task and your
own session as the newest link, which makes you the owner of its updates.

From then on `workers`, `worker`, `worker_read`, `worker_send`, `worker_stop`
and the watcher treat it as one of your workers: a taken-on session or pane is
one linked to an open task, wherever it started. A session that another
coordinator followed moves over to you, off the tasks that held it, and that
coordinator is sent one line saying which coordinator has it now and under which
task. A coordinator's own session is refused, since a coordinator is never a
worker. To let go of one, `task_unlink` it. A pane agent can be shown, read,
typed into and taken on, but not moved to another machine.

`task_link` stays for recording a link, such as your own session or an issue; it
doesn't make a session your worker. `worker_stop` on a taken-on worker stops it
as it would one Upkeep started: an OpenCode session is interrupted and
archived, and a pane's workspace is closed.

## Moving a session to another machine

**Move to another machine** in a session's actions in the dashboard moves it to
the machine you pick, any other with an OpenCode, with no agent involved. It takes everything under it on its
machine at once: a coordinator's workers there (the sessions linked to its open
tasks) and every subagent, parents first.

1. A running turn is stopped, since only a stopped session can move.
2. Each session is exported from its machine's OpenCode, and that machine's
   Upkeep worker packs each folder: a Git checkout's commit, its commits on no
   remote as a bundle, and its uncommitted changes, untracked files included,
   as a patch. The checkout itself isn't changed.
3. The new machine's Upkeep worker makes a fresh worktree of the same
   repository at that commit, on the same branch when it's free there, with the
   changes applied. A folder that isn't a checkout is found again by where it
   sits in the home folder.
4. The sessions are imported there, keeping their IDs, and their tasks' links
   follow them, so a coordinator still finds its workers.
5. Each is sent a handoff saying where it is now and what came with it. The
   moved session starts a turn on it and carries on by itself; a worker does too
   if it was mid-turn, else it reads it when it's next prompted.
6. The originals are archived.

To a machine that's off, the move waits on the server, holding the copy, and
shows as waiting on the session, where it can be cancelled. It lands once that
machine's worker connects again. If you keep using the original meanwhile, the
copy is taken again as it is when it lands. From a machine that's off, Move is
greyed out until it's back. If the original's machine goes off as the copy
lands, the originals are archived once it's back; one that changed after the
copy was taken is left there unarchived, so nothing you typed is lost.

In **Sessions & subagents**, a button per machine moves every session it used in
the last day to the server's own machine, each with what's under it, for the end
of the day. Only OpenCode sessions move: agents in hc terminals stay where they
are, and so do workers on other machines. A machine whose worker only keeps
itself current, such as the NAS, isn't a move target.

From a terminal, `upkeep moves` does the same through the server:

```bash
upkeep moves list [--all]
upkeep moves start <session> --to <machine> [--from <machine>] [--wait]
upkeep moves cancel <move>
```

`list` shows the moves going on (`--all` adds those that ended in the last
hour) and the machines a session can move to. `start` moves a top-level
session from the online machine that has it, or from `--from`; `--wait` prints
what it does until it has landed, waits for its machine or fails. `cancel`
drops a move that's waiting for its machine.

OpenCode's export and import routes are experimental, so the `session-moves`
Tear model (`packages/server/src/Moves.tear.ts`) pins how Move behaves against
them.

Its TUI part is Solid JSX, which OpenCode only compiles outside
`node_modules`, so it loads from a built `dist/tui.js` rather than straight
from GitHub. Run `mise run build` in a checkout, again after each pull, and add
the checkout's plugin directory to your global OpenCode config:

```jsonc
{
  "plugins": ["/path/to/upkeep/packages/opencode"],
}
```

The TUI part puts the count of what needs you in the prompt footer, from
`upkeep status --json`, so it matches the bar. It reads it again every minute,
shows nothing while nothing needs you, and lists each item when clicked.

## Skills

`upkeep` reads, starts and cancels Upkeep's runs. `upkeep-shepherd` drives
[Shepherd](./running/#shepherd): what it's doing on a pull request, handing
one over, its settings and hours, pausing it and answering a fix it holds,
and it tells an agent not to watch or fix a pull request Shepherd looks
after. `upkeep-shepherd-fixing` is what Shepherd's own fixing agent works
by; the worker builds it into the agent's prompt, so it needs no install.

Install them with the [Skills CLI](https://skills.sh):

```bash
npx skills add timmo001/upkeep --skill upkeep --skill upkeep-shepherd
```

Or in Claude Code:

```text
/plugin install upkeep --marketplace timmo001/upkeep
```
