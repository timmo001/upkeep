---
name: upkeep-shepherd
description: Hand a pull request to Upkeep's Shepherd, take one away, change its setting or hours, or check what it's doing. Use when a pull request is pushed and you'd otherwise watch its CI or reviews, or when asked what Shepherd is doing on one, to hand it one, to change how much it does without asking, or to answer a fix it holds.
---

# Shepherd

Shepherd looks after a pull request once it's handed over: it notices failed
checks, reviews, review threads, comments and conflicts, and fixes them on a
worker, in a checkout of the pull request's branch. It's opt in. Never hand it
a pull request unasked; once a push is done, ask whether to.

It's the `shepherd` step of two automations, `shepherd` and `shepherd-sweep`,
with a `mode`:

- `watch`: on a pull request, review, comment or check event. Reads the pull
  request, records what came in and passes what trusted people and checks raised
  to a fix.
- `fix`: fixes it, code first and an agent for the rest, and lands each fix by
  the pull request's setting.
- `sweep`: hourly. Catches up on every pull request, lets go of merged and
  closed ones, and resumes those held back outside work time. Outside work time
  it runs only while a pull request is set to `any`, and reads only those. It
  reads one in full only when something moved since the last read: a new commit,
  its checks, a review or comment, or a conflict with its base.

It runs on events plus the hourly sweep, and the automations have no schedule
while they're off. It never merges by itself. Once it looks after a pull
request, don't watch or fix its CI and reviews yourself.

Trusted people are those with write access, Copilot and the worker's `trusted`
list. Where GitHub refuses to say who has write access (`home-assistant/core`),
also the owner and collaborators, the base branch's code owners of the files
changed, and a member's review asking for changes with its threads.

## Hand over, take away, change

Use the plugin's tools:

- `upkeep_github_shepherdAdd` hands one over: `repo`, `number`, and optionally a
  `setting` and `hours`. Calling it again for the same pull request changes its
  setting or hours.
- `upkeep_github_shepherdList` lists what it looks after, and
  `upkeep_github_shepherdStop` takes one away.

Shepherd fixes pull requests from your own forks, pushes to them with your own
GitHub login, and refuses anyone else's with the reason, even where maintainers
may push.

A pull request's **setting** says how much Shepherd does without asking:

| Setting     | Pushes without asking                                      |
| ----------- | ---------------------------------------------------------- |
| `hands-off` | Every kind of fix, bar one that should be separate         |
| `light`     | Most fixes, and shows those that change behaviour or logic |
| `standard`  | Small, safe fixes. The default                             |
| `strict`    | Only the safest: tests, base merges and small docs         |

One with no setting takes its repository's, else `standard`. Its **hours** are
`work` (the default), so it's read and fixed only in work time, or `any`, which
is swept and fixed at night, at weekends and on days off too. A fix lands as
**ship** (pushed), **show** (pushed and pointed out), **ask** (held until the user
approves) or **follow-up** (left for an issue or pull request of its own),
by the row the fix falls in and the setting. A bigger or riskier fix can only
land stricter than the agent picked.

## What it holds

A fix that needs the user's say is held in Decisions with the commits kept in its
checkout, to push or send back on their answer. A sent-back fix is changed as they
say and held again. Answer one with the dashboard's **Decisions** sheet, or
`upkeep_held_answer` for what the user told you. The **Push first** setting is for
agent changes made by other automations, not Shepherd's: its fixes land by the
setting's row.

## What it posts

Once a fix lands, it resolves review threads on GitHub as the author. It never
replies to people, under any setting, and approving a held fix doesn't change
that. The one reply it posts goes in a review thread a bot started where, read
again just before posting, only bots and the author have said anything. A plain
comment or a review never gets a reply. A thread a person has spoken in since the
agent read it is left open, on Approve too, and counts as theirs to answer. What a
person raised is told to the user
in the Inbox instead, once, with the link, what was done or why not and whether
the thread was resolved: any answer is theirs to write. It never posts test
results: CI shows them. An agent working inside a fix is told to post nothing
itself. The agent that fixes works by `upkeep-shepherd-fixing`, which is built
into the worker.

It also marks a draft ready for review, as the author, when a bot made it a
draft straight after a review asked for changes, every reply and resolve it
tried went through, nothing trusted people asked for is left or waiting on the
user, and it doesn't conflict with its base. A person's request it didn't do is
still the user's to answer, so the draft stays one. It doesn't wait for CI,
never touches a draft a person made and does it once for each request for
changes. The run log says why one stays a draft. A held fix's message and
Approve button say when approving will also mark it ready.

A held fix that was sent to the Inbox gets one message in that thread once it's
approved: what was pushed, resolved and replied to, what became of a draft and
what people raised, or that nothing was pushed and why.

Its pushes carry the run's `Upkeep-Run` trailer, so they never queue more runs
of their own.

What it pushes without approval names Upkeep's GitHub App bot as co-author; an
approved held fix names only the user. Commits anyone else wrote never gain the
bot, restacked ones included.
