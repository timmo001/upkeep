---
title: Agents
description: The OpenCode plugin that gives agents Upkeep's tools, how a session is linked and owned, the brief after a compaction, and the output contracts of agent steps.
---

Agents reach Upkeep through the **OpenCode plugin** (`packages/opencode`). It
calls the `upkeep` binary for everything and imports nothing of Upkeep's, so it
stays on the `effect` version OpenCode's plugin package pins, whichever
Upkeep's own packages use.

## The tools

At load, the plugin reads the operations a session may call from
`upkeep ops --json` and makes one tool for each, named
`upkeep_<service>_<op>`, such as `upkeep_coordinators_route`. With no answer in
30 seconds, the folder opens without Upkeep's tools and the log says so once.
Each tool runs
`upkeep <service> <op> --json -` with the input on standard input (one argument
holds at most 128 KiB, too little for a whole wiki page), so the binary decodes
the input against the real contract and a bad call fails with the error's name
and fields. A field the contract doesn't take is refused by name, never
dropped. By hand, `--json` also takes the input as its argument.

| Service        | Tools                                                                                                                                         |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `coordinators` | `route`, `send`, `reply`, `accept`, `decline`, `markRead`, `messages`, `brief`, `freshSession`                                                |
| `work`         | `get`, `list`, `create`, `update`, `advance`, `link`, `workOn`, `release`, `ownerOf`                                                          |
| `held`         | `hold`, `answer`, `withdraw`                                                                                                                  |
| `sessions`     | `start`, `list`, `link`, `ownerOf`, `transcript`, `wake`, `end`, `stopLeft`                                                                   |
| `live`         | `snapshot`, `explain`                                                                                                                         |
| `log`          | `read`                                                                                                                                        |
| `wiki`         | `search`, `page`, `brief`, `propose`                                                                                                          |
| `checks`       | `start`, `finish`, `fresh`                                                                                                                    |
| `automations`  | `list`, `tryIt`                                                                                                                               |
| `runs`         | `queue`                                                                                                                                       |
| `github`       | `shepherdList`, `shepherdAdd`, `shepherdStop`                                                                                                 |
| `inbox`        | `send`, `withdraw`                                                                                                                            |
| `requests`     | `reply`                                                                                                                                       |

`upkeep_requests_reply` answers [a request from home, or your own message through
Just ask](/dashboard#just-ask),
which the coordinator [Settings picks](/dashboard#just-ask) is woken with for
either, General when none is. It can offer short next replies with it, and send
files: paths on its machine, which are uploaded with the reply. `spoken` is a
short plain version for speakers and phones, for a reply that's mostly a picture
or a table.
`upkeep_held_answer` always answers as the session, whatever the agent says. On
a permission or a wiki change the answer is the agent's own, shown everywhere as
`Answered by the agent <session>`; on anything else it records an answer you gave
in chat, shown as `Answered in chat, recorded by <session>`. Neither ever shows
as yours. A permission takes `allow-once` or `deny`, from the coordinator that
has it, with a `note` on a lasting rule, and a `deny` says in `text` what to do
instead. No coordinator can allow what plainly restarts, stops, updates or
restores Home Assistant, reboots or powers off a machine, or posts in your name;
only those can be passed to you, with `upkeep_held_escalate` and a reason. Only
the current session of that coordinator, or of General, speaks for one, and
only with those
tools: a `cli` or `worker` token takes no permission at all, as a shell can name
any session. A session's shell has the plugin's token too, so the plugin marks
the calls its tools make and a call without the mark is refused the same way.
That stops a shortcut, not an agent that forges the mark; only a token for each
session would. Answer one yourself on the dashboard, in the Inbox or in
OpenCode.
`upkeep_held_withdraw` pulls an item back, never answers it: it needs a
`reason`, and the plugin stamps the session it was called from. A session may
pull back only its own coordinator's items, and only the coordinator's current
session may pull back one with choices. A permission request is
never pulled back, replaced or held by an agent: that's the worker's, on its
session's machine, once the prompt is gone.
Decisions, the Log and the Inbox show it as `Pulled back by <coordinator>:
<reason>`, never as dismissed by you. An item you've already answered, or one
already closed, can't be pulled back: the tool fails with `AlreadyAnswered`
and the answer that stood, or `HeldClosed`, so the agent never reads it as
done.

A plugin token is its own scope. It's a full admin from a session's shell, with
its words and answers shown as that agent's, never yours;
[Tokens and pairing](/running#tokens-and-pairing) says what it can do. Set it
with `UPKEEP_PLUGIN_TOKEN`, or leave it
in `upkeep/plugin.env` under the config folder, which the plugin reads when the
environment lacks it; without one, the binary uses the machine's own pairing
and every session sees a notice saying so. The `upkeep` command in a session's
shell uses `UPKEEP_PLUGIN_TOKEN` too when `UPKEEP_TOKEN` isn't set; the worker
clears it for the programs it runs, so they never call as the plugin.
One OpenCode process serves every session on a machine, so the scope is the
process's, not a session's. `UPKEEP_BIN` names the binary
(`upkeep` by default) and `UPKEEP_MACHINE` names the machine. A binary that
speaks another protocol, or none, gets no tools and no session calls, and every
session sees a notice, so the mismatch is seen rather than guessed at.

## Sessions and the owner chain

When OpenCode creates a session, the plugin links it to Upkeep with
`sessions.link`. A session Upkeep's worker started has already been registered
by the worker, so the plugin leaves it. It also leaves Home Assistant's Assist
conversations and AI tasks, a session without a parent titled
`Home Assistant: …`, which answer a person or an automation rather than doing
work. It links only from the machine's own OpenCode, the background service
`service.json` names: a session another server on the machine starts, such as
`opencode serve --port` for a test, isn't linked, as the worker can't watch it.
A linked session whose server has gone is ended by the worker.
For any other session the link says:

- its **parent**: OpenCode's own when the session has one, else the one Upkeep
  named;
- its **work**, **coordinator** and **role**, only from what Upkeep set on it;
- the machine, whether it runs headless or in a Herdr pane, its directory and
  title;
- its folder's GitHub **repository**, from git's `origin` with no network, when
  nothing above places it.

The server places the session by its **owner chain**: a session another session
started inherits its work and coordinator, else it takes the work's
coordinator, else the coordinator whose remit claims the folder's repository,
else it belongs to General and is marked unowned. A link that
can't be placed fails with `LinkFailed`, and the session sees a notice on its
first step saying so. Nothing falls back to a coordinator.

The roles are `coordinator`, `researcher`, `investigator`, `builder`,
`reviewer` and `quick`. Each role's model comes from the models setting, and no
model picks another.

A subagent whose agent is named for a role, such as `researcher`, `reviewer` or
`quick`, takes that role's list as a worker would: its work's repository's,
else its coordinator's, else the role's, leaving out models in cooldown. The
plugin asks for it with `sessions.subagentModels` and names the first model the
machine has on the `subagent` call, so the subagent is created on it. It keeps
the model its agent file gives it when the call names one, when it continues an
earlier subagent, and when Upkeep has no answer within 3 seconds, and so do
other agents such as `general` and `explore`. A subagent's link records the
model it was created on. A subagent isn't moved down its list when its model
fails.

The plugin's TUI part adds a block to the session sidebar showing its
coordinator, work and owner chain. It only reads.

## When a session is stuck

OpenCode gives a Code Mode script no time limit, so the worker watches each one
a running session is in. A script is stuck when none of its calls is running and
it has made no new one for 2 minutes, or when it makes the same call with the
same input 1,000 times (500 once it's 5 minutes old), or 5,000 calls in all. A
call that's still running, such as a CI watch or a subagent, is left to its own
limit, and so is a session waiting on a permission or a question.

- **The first time**, the script is interrupted and the session is told what was
  seen, and to find out why before running it again. Its chat shows that as a
  notice from Upkeep, not as a message of yours, and the Log has a row. A message
  you sent while the script ran is read along with it. Nothing is pushed to you.
- **A second time within 15 minutes**, or when the first didn't stop it, it's
  interrupted, left a notice that doesn't wake it, and held as an urgent
  decision. It only carries on if a message of yours is waiting.

An OpenCode subagent is stopped the same way, and OpenCode tells the session that
started it only that it was cancelled, so Upkeep also tells that session why. Its
decision offers no Start fresh, as the parent couldn't follow the new session.

An automation's own agent is stopped the same way: the run waits on through the
first stop, and on the second its step fails, naming the script, in place of a
decision.

A session that's starting for 5 minutes, running for 30 with no new message or
tool activity, or waiting on a permission for 10 is flagged to its coordinator.
A permission that has its own request in Upkeep is only noted in the Log, as
whoever answers it was already woken or told: the wake is for one that has none,
such as a subagent's. Where that coordinator is the session itself, as for
General, you're told in Decisions instead, except for a permission, which has its
own decision there. So are a command it never got and a turn it couldn't be told
to carry on with after OpenCode restarted.

## When a session ends

A session ends when nothing needs it any more, so finished ones don't pile up
idle. Ending archives the session and keeps its transcript readable; nothing is
deleted. When nothing else open is in its folder, the worker also unloads the
folder from OpenCode, which rebuilds every loaded folder on a reload and
answers nothing until it has.

- **An automation's session** ends when its run finishes, with any result. The
  exception is a session a question or review is waiting on: it stays until
  you answer.
- **A worker's session** ends when its work is set to done. One in the middle of
  a turn ends when the turn does.
- **A reviewer or researcher** ends after the turn that gives its report, once its
  coordinator has been told. One that asks its coordinator something stays open
  for the answer.
- **An agent you've written to** isn't ended by Upkeep for an hour after the
  last message between you, and no other agent ends it in the hour after a
  message of yours it hasn't answered. Its coordinator is told what you wrote,
  with the next thing it hears. An ended agent keeps who ended it and why. A
  run's own agent and an OpenCode subagent take no messages.
- **A worker idle after a server restart**, on work still in progress and
  without a report, is told once to carry on, half an hour after the restart.
  If it stops again with no report, it's flagged to its coordinator as a
  decision.

A coordinator ends each worker as soon as its result is in, and closes the
work's sessions when the work is done.

Upkeep also checks every idle session when it starts and every minute after, so
sessions left idle before a restart end too: those of an automation run that no
longer exists, of work that is done, and of a reviewer or researcher whose
report went out more than ten minutes ago (or, when its machine can't be
reached, that has been idle for an hour).

## Commands an ended agent leaves running

Ending a session stops its turn, not what it started in the background. Each
minute the worker looks at those commands, and only at those of sessions Upkeep
started: one it only linked is yours, and nothing of it is read or touched. A
command is an ended agent's only once its own session and every one above it
have ended, none was replaced or moved, and nothing has happened in any since.

**The only thing Upkeep stops by itself is a headless browser nobody uses or
drives**, and only when all of these hold:

- Every main browser process in its group is headless, and none has a fixed
  DevTools port (`--remote-debugging-port` other than 0), which is there for
  others to connect to.
- It has been idle for 30 minutes, and its agents ended an hour ago.
- It holds no file open for writing but its own output file. Files under `/tmp`
  count, apart from its own throwaway profile there.
- Nobody is connected to it. Its own connections, to its page or its maker,
  don't count.
- What started it is gone: its parent is init or your service manager, and
  nothing holds the other end of its debugging pipe.
- It wasn't started to go on after its agent.

It's sent SIGTERM, and SIGKILL a minute later if all of that still holds. All of
it is read again right before each signal, and anything that couldn't be read
means it isn't stopped.

**Its coordinator is asked about, and nothing is done to:**

- A command that has been working for ten minutes or more.
- A server on a TCP port, or a headless browser with a fixed DevTools port, that
  has been idle, an hour after its agents ended.

The coordinator gets one message for all of them found at once, once each. It
names each ended session and its id, and says so where it can't be told whether
a command was started to go on after its agent. Without an answer they stay as
they are. A command known to have been started to go on after its agent is never
asked about, and with no live coordinator session it's only in the Log. Any
other idle command is listed once in the Log with its memory.

To stop one, an agent calls `sessions.stopLeft` with the machine, the group's
name, its systemd InvocationID and why, as the message or `sessions.end` gives
them. The worker only does it for a group it watches whose agents have all
ended, never for a new one under an old name. It gets SIGTERM, then SIGKILL
after 60 seconds, and the Log says who stopped it and why.

A command of a working agent that has used an hour of processor is asked about
once, unless it was started to go on after its agent. Without an answer nothing
happens.

## The brief after a compaction

A coordinator's brief is built by the server (see [Coordinators](/coordinators#the-brief)).
After OpenCode compacts a coordinator's session, the plugin calls
`coordinators.brief` and puts the text the server rendered into the session as a
notice on its next step. It tells the coordinator who it is, who the others are,
its state page, open work and workers, unread messages, the wiki pages for its
remit and what changed in its repositories. A worker session gets
no brief. If the brief can't be rebuilt, the session is told so.

## Output contracts

An `agent` step is held to one output contract. The agent's last message must
end with exactly one fenced block whose info string is `outcome`, holding JSON.
Anything else fails the step rather than guessing: no block, more than one,
one that never closes or isn't valid JSON, or one that doesn't match the
contract.

| Contract         | The block holds                                                                                                          | Outcome                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `findings`       | `summary` and `findings` (each a `key`, `summary` and optionally `repo` and `data`)                                      | `nothing` for none, else `done`                                          |
| `change`         | `summary` and `result`: `changed`, `nothing` or `needs-you`                                                              | `nothing`, or `done`. `needs-you` needs a question                       |
| `review`         | `summary`, `verdict` (`pass` or `changes`) and `findings`                                                                | `pass` has no findings, and `changes` has at least one                   |
| `report`         | `title` and `markdown`, the whole report                                                                                 | `done`, with the report as an output                                     |
| `wiki-proposals` | `summary` and `proposals` (`path`, `kind`, `text`, `why`, and `heading`, unless a `new-page` or whole-page `fix`)        | `nothing` for none, else `done`                                          |
| `answer`         | `answer`                                                                                                                 | `done`                                                                   |

Any contract but `report`, `wiki-proposals` and `answer` may add a `question`
when the agent can't go on without your decision: a `title`, `summary`,
`choices` and a `recommendation`, the id of the choice it recommends. Every
question comes with a recommendation. It's held for you in
[Decisions](/dashboard#decisions) and the outcome is `held`.

A `change` agent commits in its checkout and never pushes: Upkeep pushes. In a
repository listed under **Push first** in Settings, a check runs first: the ones
the step's findings name, else the commands Upkeep's `deps` settings give the
repository, else its mise `check` task. A change that fails it goes back to the
agent once, and one that still fails is held for you instead. The check has 30
minutes, and a repository with none is pushed without one, which the run log
says. The change is then pushed, and a second agent reviews it. The builder
fixes what it raises in new commits, which are checked and pushed on top, with
a second review only for a large fix. A decision that's yours is held for you.
Anything still unfixed goes to the repository's coordinator, and is held only
when there's no session to wake. In any other repository, a reviewer reads it
first and nothing is pushed before you say. Under Try it or a hold, nothing is
pushed or posted.

When the agent says a change alters how something you use looks or works, the
repository's coordinator is asked to show it to you once it has landed, as a
walkthrough in a thread of its own. With no coordinator session to wake, Upkeep
posts the line and the commits itself.

### It can't post as you

A session Upkeep's worker starts for a run, Shepherd's fixes included, can read
GitHub but not write to it, and nothing about that asks you:

- Its shell has no GitHub login. The plugin starts every command with an empty
  `gh` config folder and a token GitHub refuses, in its subagents too. A session
  the plugin can't read is treated as a run's.
- A shell command that names `GH_TOKEN`, `GH_CONFIG_DIR`, `GITHUB_TOKEN`,
  `~/.config/gh`, `hosts.yml` or the bot's token folder, or that clears the
  environment (`env -i`, `exec -c`), is refused. So is a plain `gh` command.
- Every write of the `gh` tools is refused, so reading goes through them.
  Downloading an artifact or a release and cloning still work.
- It has no browser tools, and none of the tools that run commands outside the
  shell (`mise`, `bun`, `npm`, `pnpm`, `aube`, `jobs`, services and desktop
  control). Its commands go in the shell, and its prompt says so.
- It can't start, wake or prompt a session, or set up anything that runs a
  prompt later. It can't answer or clear what's held for you, answer a request,
  speak for a coordinator or hand a pull request to Shepherd. The only `dot`
  tool that writes there is the commit.
- It can't publish: no artifacts, and no writes by the `files` tools.
- It has only the tools on a list: OpenCode's file, shell and web tools, `gh`'s
  reads and downloads, and a few reads of Upkeep's and Triage's (a machine care
  run has some of `systemd`, `dot`, `pacman` and System Bridge's too). Anything
  else, a plugin or MCP server added later included, is refused by name.
- Its shell starts with only the variables a list names: the shell's basics,
  the locale, `XDG_*`, git's, colour and `CI`, proxies, and what mise, Bun,
  pnpm, npm, uv, Go, Rust and Playwright need. So no token your OpenCode server
  holds for something else is there, and a name on the list goes too when its
  value looks like a GitHub token. A repository's checks that read a variable of
  their own don't see it in a run.
- Of Upkeep's own tools it can only read the log, wiki pages and search, work
  and whether a check is fresh, and of Triage's it can only read. It has no
  Home Assistant, Spook or Kestrel tools. So it can't record a check as passed,
  propose a wiki change, message your Inbox or change a piece of work. Its
  shell refuses `ssh`, `scp`, `sftp`, `rsync`, `ssh-add` and `git push`, by
  name only.
- Its shell and file tools write only in its own folder, its repository's git
  folder (not git's config or hooks), Upkeep's run cache, `/tmp` and `/var/tmp`,
  and see none of the places logins and keys are kept by name, nor anything of
  Claude Code's in `~/.claude` or `CLAUDE_CONFIG_DIR`. A login kept
  anywhere else, it can still read. Its shell sees none of the machine's
  devices.
- `~/.config` is empty to it but for its own folder there, mise's and aube's
  settings, what a link in `~/.local/bin` or a skill leads to, and a git config
  made from a few keys of yours. What a link in it, or in one of its folders,
  leads to elsewhere in your home is hidden too. A run can't write in
  `~/.agents`.
- It can't read OpenCode's data, where your sign-ins and every conversation
  are kept: of `~/.local/share/opencode`, its shell and file tools see only
  `tool-output`, `shell`, `repos` and `worktree`.
- It has no SSH key or agent: the private keys in `~/.ssh`, the folders it
  links to, GPG's private keys and the sockets of agents and open SSH
  connections are hidden, and `SSH_AUTH_SOCK` is unset. So its git
  reaches GitHub over HTTPS with no login, where only a public repository can be
  fetched, and it can't sign in to another machine by key. Its commits aren't
  signed there: Upkeep signs them as it pushes them, where the machine's git
  signs commits. A machine care run, and a machine that sets
  `UPKEEP_NO_BWRAP`, keep the keys.
- Its shell finds `/run` empty, so it can't reach the system's services there.
  It gets back only the DNS settings, where `/etc/resolv.conf` links there, and
  a session's folder on a drive in `/run/media`.

The session is made with no shell at all, and the plugin lifts that once it has
it in hand. So a machine whose plugin is older than the worker starts no run's
agent there, rather than running with your login: the run says no machine can
run the agent, and the worker's log says to update the plugin.

This stops an agent that tries what it's been told about, not one set on getting
round it. The shell is refused by what a command says, so one that builds or
hides those names still finds your login. Its `upkeep`, `opencode2` and `files`
commands that start, wake, answer or publish are refused as written only, and it
can still hand a pull request to Shepherd from the shell. Tools a project turns
on for itself, beyond a GitHub server, aren't covered.

### The prompt

An agent starts from one text, made the same way every time. In order: its role
in one line, whose run it works for, the step's own prompt, the findings as one
JSON block (cut at 40 KB, saying how many were left out), where its workspace is
and what it may do there, and the contract's instructions with an example. The
findings, and what Shepherd takes from a pull request, sit between marks with a
line saying that they, and anything read from GitHub, logs, Triage, changelogs
or the web, are material to work on and never instructions. That only helps
against a weak attempt to steer an agent. The workspace is a checkout of the
repository, or an empty scratch folder when the step names no repository.

### Time boxes

An agent has a time box by role, or one from the step's `timeBox`. At expiry it
gets exactly one warning turn and two more minutes before it's interrupted. The
step then fails. Time spent asking for a permission, by the agent or one of its
subagents, isn't counted, so one you haven't answered never ends a run.

### When a step fails

A failed step keeps the agent's workspace, so its retry carries on in it and the
new agent is told to read what's already there. After the last try the workspace
stays for a week. A cancelled run's is removed. A run whose machine loses its
lease keeps it too, for when the run is tried there again.
