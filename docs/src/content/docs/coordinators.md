---
title: Coordinators
description: The seven coordinators, what each owns, how work is routed to them, and how they hand work and messages to each other.
---

A coordinator is the owner of a part of what Upkeep looks after. Every piece
of work and every agent session belongs to one, and workers do the work under
it. General is the general manager and the other six are team leaders. You
talk to a coordinator in the chat, and the coordinator starts and leads the
workers.

## The seven

Each has a description, shown in the dashboard and in its brief. Edit it in
**Settings**, under **Coordinators**.

To add another, open the **Agents** list's menu in the dashboard and press **Add
coordinator**. Give it a name, which its id comes from, and what it looks after,
with repositories and topics if it has any. The rest of its remit starts empty.

| Coordinator    | Owns                                                                                                                                         |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| General        | Anything. Owns what no remit claims, can reach every coordinator and suggests a new one when a topic keeps coming                            |
| Upkeep         | Upkeep itself and the tooling that keeps repositories current: skills, workflows, shared configs; automations, models and the agent workflow |
| Home Assistant | The Home Assistant workspace, and the house: automations, devices and integrations                                                           |
| Groundwork     | The Groundwork library only. Apps built on it stay with their own coordinator and hand library fixes here                                    |
| Kestrel        | Kestrel: cameras, recordings, its server and apps                                                                                            |
| Machines       | The machines and dotfiles: setup, services, disks, agent tooling and packages. Hands app causes to their owner                               |
| System Bridge  | System Bridge in full, including its Home Assistant Core integration and its own dashboards                                                  |

## Remits

A remit is what a coordinator owns, written as:

- **Repositories**, by exact name.
- **Owner globs**, such as `owner/*`, for every repository of an owner.
- **Paths**: one folder of a repository, as System Bridge owns its folder of
  Home Assistant Core. A path ranks above an owner glob, so the rest of that
  repository stays with whoever owns the glob.
- **Machines**.
- **Topics**, as hints for an item that carries no repository.

Every tracked repository that no remit names goes to General until you name an
owner. Change a remit in **Settings**: it shows where a sample of repositories,
paths and machines routes now and after the change, and warns of a clash before
you save.

A coordinator can also list, in order, the machines its workers use: see
[Running it](/running#workers). That is separate from the machines in its remit,
which route work to it.

## Routing

`coordinators.route` answers who owns something. It takes the first match of
these, in order:

1. **Open work**: the coordinator of the subject's open work.
2. **Named**: a coordinator the automation names.
3. **Repository**: an exact repository in a remit.
4. **Path**: a remit's path the subject is under. The longest path wins.
5. **Owner glob**: the glob with the most literal characters.
6. **Machine**: a machine in a remit.
7. **Topic**: a topic the item carries. More than one match goes to General.
8. **General**.

Work across several repositories belongs to the coordinator that started it,
or whose remit holds the source of the change, never to General by default. The
others get an FYI. A symptom on a machine starts with the machine's owner,
which hands it over once the cause is found in an app.

## The owner chain

Every session has an owner:

- A session another session started inherits its work and coordinator.
- Otherwise it has the coordinator of its work.
- Otherwise a linked session has the coordinator whose remit claims its
  folder's repository, read from the checkout's `origin` on its own machine.
  The Log says which coordinator and why.
- Otherwise it has General's, marked as unowned, and Decisions asks who looks
  after it: which session, the machine, the folder and when it started. The
  item takes the session's new name when it's renamed, and is withdrawn when
  the session ends.

Nothing ever falls back to the newest coordinator. A session that can't be
placed fails loudly with `LinkFailed`, and its session sees a notice about it.

## Messages between coordinators

General can reach every coordinator, and coordinators message each other.
Every message is also a row in the [Log](/dashboard#log). There are four kinds:

| Kind       | Does                                                                                         |
| ---------- | -------------------------------------------------------------------------------------------- |
| `handover` | Gives work to another coordinator. Wakes the receiver, and carries the wiki pages it updates |
| `fyi`      | Tells another coordinator something. Never wakes it: it waits in the brief's unread messages |
| `ask`      | Asks another coordinator a question. Wakes the receiver                                      |
| `reply`    | Answers an ask, and invites no further reply                                                 |

A handover can be declined once, with a reason. It then goes back to its
sender; a later decline in the same chain goes to General, and General's
decline holds one decision for you. The receiver of a handover re-reads the
wiki pages it names.

A request of yours that is outside the coordinator you're talking to goes to
the one that owns it, or waits until the end, or starts a new session. Work is
never duplicated, and related requests are linked.

When a wiki change lands, every coordinator whose remit covers a page it
changed gets an FYI saying what the page now says. A change to one of your
marked decisions that touches open work also wakes the coordinator's session,
so it checks work in flight.

## The brief

The server builds each coordinator's brief when its session starts and after
every compaction or fresh session. It holds:

- its own record: name, description and remit;
- its state page, `coordinators/<id>/state`, up to 8,000 characters, with a
  pointer to the page when it's longer;
- every other active coordinator's name and description;
- its open work, in backlog, todo, in progress or review, with each title,
  stage, state and thread;
- its running workers, with their work and why they exist;
- open work by others on its repositories, so worktrees don't collide;
- unread handovers, FYIs and asks, oldest first;
- its own open held items, with id, kind, title and age, newest first, at most
  ten;
- your marked decisions from its own wiki page, and the wiki pages for its
  remit, with fresh verified facts only, cut to what fits;
- for each repository with open work, a scan of the checkout on one connected
  worker (branch, uncommitted files, unpushed commits, worktrees), the pull
  requests known for it, the commits on its default branch since its last
  checkpoint (a week back when it has none), and which machines run a build
  that contains them; for its other repositories, only how many commits are
  new.

The server renders the brief as text itself, section by section within budgets,
and the plugin puts that text into the session unchanged. The scan has five
seconds: when no worker answers in time, the repositories say the scan is
unavailable and why, and the rest of the brief is unaffected.

The log is never in a brief.

A new failure, unowned session or question that asks you wakes the
coordinator that owns it once, with the item's title, summary and id. An item
on a coordinator's own session, or on one that no longer exists, goes to
General. Wiki changes and reviews wake no one. The woken coordinator says what
broke, the cause and the fix, and does the fix when it's obvious and the
repository pushes first; otherwise it holds the fix as a decision with a
recommendation.

A permission request wakes a coordinator at once, on its own, with the parts of
the command that asked and why (when the guard reported them), the whole command
and the item's id, and it has 15 minutes to allow it once or deny it, saying
what to do instead, or it's denied. One it can't allow, it may pass on to you
when you asked for that very thing. See [Decisions](/dashboard/#decisions).

Your answer to a held item, with anything you wrote, wakes the session the item
is about. When it names no session, it wakes the current session of the
coordinator that held it, or General when that has none. Answers Upkeep acts on
by itself, such as a wiki change or **Retry now** on a parked automation, wake
no one.

## The prompt

The stable instructions every coordinator gets say this, in short:

- The brief and the wiki are the current state. Where they disagree with the
  conversation, they win, but check what you rely on against the real thing.
- Work outside your remit goes to the coordinator that owns it, as a handover
  or an FYI. Reaching you doesn't make it yours.
- Don't jump to a build. Gather what's sent, ask what's missing, read it back,
  and start only on a yes.
- You're the last resort for a question. Whatever the code, the wiki, a check
  or a research agent can answer goes there first. Never speak for you.
- No model picks a model: each role's model comes from the models setting.
- Every change gets a separate review agent once it's built.
- Say what you start and why, so Now always shows why each worker exists and
  why it's still there.

### Coordinator: Upkeep

Upkeep's coordinator adds one rule to the prompt:

- Upkeep changes; it doesn't add. A request for something new starts with a
  short question and answer on where it goes in what already exists: which
  view, service, automation or store it changes.

## Compaction and fresh sessions

A coordinator compacts on its own once its work finishes, with no prompt, and
then re-reads the wiki and its current state. The server decides when, not the
plugin: it compacts a coordinator that has no running turn and no work in
progress. After a compaction the plugin puts a fresh brief into the session.

Now and then a coordinator also gets a brand-new session from a written
handover, so old context doesn't linger. `coordinators.freshSession` does it,
for one of these reasons:

| Reason       | When                                                                          |
| ------------ | ----------------------------------------------------------------------------- |
| `switch`     | Once, at the switch to this version: each coordinator started from a handover |
| `periodic`   | Its session is older than the fresh session days setting and it's idle        |
| `compaction` | A compaction couldn't bring the session back under its context budget         |
| `by-hand`    | You asked, from the dashboard or the CLI                                      |

A fresh session never starts mid-conversation: a periodic one waits until the
coordinator has no running turn, no open ask to you from this session and no
message from you in the last hour. The handover is written by the outgoing
session, and covers its open work, the workers running and why, open questions
to you, your recent direction, anything promised and not done, and the wiki
pages it changed or relies on. The new session starts with the brief and the
handover, and the old one ends and stays readable.

Workers carry on: their owner is the coordinator, not its session. Your
replies in the Inbox to an old thread route by work, so they reach the new
session. A reply about one message, such as a verdict on a review or an
answer to a question, goes to the session that wrote it, or to that session's
coordinator once it has ended, even in a thread listed under another. A reply
typed under someone's message never answers another's open question card. A reply
Plannotator sends straight to the old session, to a message that session
wrote, is passed on by the plugin to the new one, and the old session doesn't
act on it.

## Sleeping coordinators

An area coordinator whose session has sat idle for 15 minutes is put to sleep
when it has no live or waiting workers, no permission to answer and nothing on
its way to it. `coordinators.sleep` does the same on request. General and the
coordinator that answers requests never sleep.

Sleeping ends and archives the session. Nothing asks it to save first, so what
it hadn't written to the wiki stays only in the old session's transcript.
Anything sent to it starts a new session from its saved state, in the same
folder: a message, a permission, an answer, a command a worker left running, or
an OpenCode automation aimed at the old session.

## Retiring a coordinator

`coordinators.retire` moves a coordinator's open work and messages to a
successor. Its record and sessions stay readable. General can't be retired.
