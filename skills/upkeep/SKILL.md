---
name: upkeep
description: Use Upkeep's tools from an agent session to find a repository's owning coordinator, link sessions, hand over work, send an FYI or ask, hold a decision, open or edit a pull request, propose a wiki change, report a check or queue an automation. Use when a task touches Upkeep's coordinators, work, decisions, wiki, checks or automations, or opens or edits a pull request.
---

# Upkeep

Upkeep's OpenCode plugin gives a session one tool for each operation it may call,
named `upkeep_<service>_<op>`. Use those. A call that fails says the error's name
and fields, such as `LinkFailed`, `BranchClaimed` or `AlreadyDeclined`: act on it
by name. Without the plugin, run the same operation as
`upkeep <service> <op> --json '<input>'`; `upkeep ops` lists them all.

Your brief says who you are. It, and the wiki, are the current state.

## Find the owner

`upkeep_coordinators_route` takes a `repo`, a `path`, a `machine`, a `topic`, a
`work` or a named `coordinator` and answers who owns it and by which rule. Use it
before starting, handing over or asking. Never guess an owner: a request that
can't be placed goes to General.

## Sessions

Your own session is linked when it starts, so you rarely call
`upkeep_sessions_link`. Start a worker with `upkeep_sessions_start`: a `title`,
a `role`, a `prompt` and a `why`, so the live view shows why it exists, and its
`work` and `parent`. List and read sessions with `upkeep_sessions_list` and
`upkeep_sessions_transcript`, and see who owns one with
`upkeep_sessions_ownerOf`. Wake one with `upkeep_sessions_wake`, and end a
settled one with `upkeep_sessions_end`. What an ended agent leaves running is
stopped with `upkeep_sessions_stopLeft`: the `machine`, `group` and
`invocation` the message gives, and a `reason`.

## Talk to another coordinator

`upkeep_coordinators_send` takes a `kind`, `from`, `to`, a `body`, and optionally
a `work` and the `wiki` pages it updates.

- **handover**: gives work to the coordinator that owns it. Wakes the receiver.
  Carry the wiki pages you changed, so it re-reads them.
- **fyi**: tells without waking. Use it for work that isn't theirs but touches
  them.
- **ask**: a question that wakes the receiver. Answer one with
  `upkeep_coordinators_reply`, which invites no further reply.

A handover you receive is `upkeep_coordinators_accept`ed, or
`upkeep_coordinators_decline`d once with a reason. Read what's waiting with
`upkeep_coordinators_messages` and clear it with `upkeep_coordinators_markRead`.
`upkeep_coordinators_brief` rebuilds your brief.

## Work

Check `upkeep_work_list` and `upkeep_work_ownerOf` before starting anything, so
two sessions don't take one branch. Claim the branch with `upkeep_work_workOn`
(a `work`, `repo` and `branch`), which fails with `BranchClaimed` when other
work holds it, and `upkeep_work_release` it when done. Create work with
`upkeep_work_create`, move it with `upkeep_work_advance`, and link what it
touches with `upkeep_work_link`.

## Hold a decision

When you can't go on without them, hold it with `upkeep_held_hold`: a `kind`, the
`coordinator`, a `title`, a `summary`, the `choices` and a `recommendation`, the
id of the choice you recommend. Every decision comes with one. Add a `key`, so
repeating the call returns the item already held. The first answer stands,
wherever it came from. `upkeep_held_answer` records an answer as a session; use
it only for what the user told you, never to answer for them. A permission
prompt is different: Upkeep wakes its coordinator with the item's id, and that
answer is the coordinator's own, `allow-once` or `deny` with a `note`
(`verdict`: `none`, `fix-rule`, `use-tool` or `new-allow`; the `rule`; `why`).
Allow what's correct and safe, and deny the rest, saying in `text` what to do
instead. Never allow what plainly restarts, stops, updates or restores Home
Assistant, reboots or powers off a machine, or posts in the user's name (a
comment, reply, review or pull request); the server refuses it. Deny those, or
pass one on with `upkeep_held_escalate` and a reason when the user asked for
that very thing. Nothing else is passed on. One the server can't tell about,
such as a command over SSH to a host in a variable, is yours to answer: read
the whole command, and deny it if it would do one of those;
a plain reload of one integration, or of one kind of Home Assistant's own config,
by a tool or `ha-bridge`, doesn't bring it down, though a reload by `curl`, or a
shell line that does anything more than that reload, still does. Nor is a lasting answer yours: only the
user gives one, Upkeep keeps it and allows what it covers, and a session can
list the saved ones (`upkeep held standing`) but not add or remove one.
`upkeep_held_withdraw` dismisses an item with nothing left to answer, such as
an asks-you item the user has settled; it stays settled until GitHub shows new
activity on it. Don't ask in chat what Decisions can hold.

## Open or edit a pull request

To open one, or change its title, text or base, hand it to `upkeep_held_hold`
with `pull` before pushing. Only the user approves it, once, on its card. Read
[references/pull-requests.md](references/pull-requests.md) first.

## Propose a wiki change

`upkeep_wiki_search` and `upkeep_wiki_page` read it. `upkeep_wiki_propose` takes a
`path`, a `kind` (`fix`, `decision` or `new-page`), `text` (the entry as it
should read now, replacing what's there), a `why` and `by`. `heading` names the
`###` entry `text` writes, and `text` leaves that heading line out. A `decision`
needs one, and so does a `fix`, unless `text` is the whole page below its title,
sent with no `heading` or `section`. `section`, the `##` section a new entry goes
in, never stands in for `heading`. A `new-page` also takes `indexLine`, its line
in `index.md` (`- [[sources/hex]]: what it covers.`); Upkeep adds it under the
right `##` section when the page lands, and refuses a new page the wiki's check
would find unlisted without one. Don't write the wiki directly.

When the user said or picked what you're writing, give `said`: `quote`, their
words or their pick, and `where`, the Inbox message or question id, or the chat
and its date. Only their words go there. It's written straight away and a
decision is recorded as theirs. Without `said`, a
`decision` is recorded as proposed by an agent, and marking one as the user's
is refused. Changes land without asking; only one that would overturn or remove
a decision of the user's, or add a second entry under its heading, or that
changes a page under `automations/`, waits for them.

## Report a check

Before running a test, lint or suite, ask `upkeep_checks_fresh` with the repo,
commit, name, speed and inputs. When it's fresh, don't run it again. Otherwise
`upkeep_checks_start` it, and `upkeep_checks_finish` it with whether it passed
and a summary. A failure is never skipped.

## The Daily summary

Once a day the user gets the small fixes and routine updates pushed since the
last summary, by repository, with the code behind each line. Pushes made by runs
are in it by themselves. Yours aren't: after you push a small fix, add it with
`upkeep_summary_add` (`repo`, `branch`, the full `commit` sha, `first` when you
pushed more than one, and `line`, what changed in plain words). Don't add work
the user asked for.

A change to how something looks or works is never only in the summary. Show it
first in a thread of its own, as a walkthrough, then add it with `visible: true`
so its line is marked.

A reply on a summary's thread asks to change or undo something. An undo is a
revert commit, made and checked like any fix, by the coordinator that owns the
repository.

## Queue an automation

`upkeep_runs_queue` takes an `automation` and what `fired` it, here
`{"_tag":"ByHand","by":"session"}` and optionally a `repo`. An off or parked
automation is refused with the reason; don't work around it.
`upkeep_automations_list` finds them, and `upkeep_automations_tryIt` runs one
with every output held.

## Answer a request from home

`upkeep_requests_reply` answers a request from home or the user's message from
the simple page, with its `request` id and, when a choice or a yes or no
follows, up to four short `suggestions`. "Requests from home" and "Messages from
the user" in `coordinator-agent` say how.

## Read what's happening

`upkeep_live_snapshot` and `upkeep_live_explain` say what's running and why.
`upkeep_log_read` reads the one log. Neither is in a brief.
