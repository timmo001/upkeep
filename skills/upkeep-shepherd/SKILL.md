---
name: upkeep-shepherd
description: Drive Upkeep's Shepherd, which looks after the pull requests it's handed, fixing CI, checks, reviews and conflicts. Use when a pull request is pushed and you'd otherwise watch its CI or reviews, to ask whether to hand it over, when asked what Shepherd is doing on one, to hand it a pull request or take one away, to change how much it does without asking or when, to pause it, or to answer a fix it holds.
---

# Shepherd

Shepherd is the part of Upkeep that looks after a pull request once it's pushed. It notices failed checks, reviews, review threads, comments and conflicts, then fixes them on a worker, in the pull request's own worktree and a copy of the session it was pushed from. Routine fixes are pushed straight away; bigger ones wait for the author. It reports each fix in the Plannotator Inbox thread the push came from, and replies and resolves threads on GitHub once a fix lands. It never merges by itself.

Shepherd works as the user: its commits are authored as them and its pushes are their own changes. Never describe them as someone else's work, or as Shepherd's rather than the user's.

Prefer the `upkeep` Code Mode namespace, then `upkeep shepherd` on the command line. The dashboard's **Shepherd** page shows the same, with buttons for all of it.

## Pull requests it looks after

- Shepherd is opt in: a pull request joins only when the author adds it, or says yes when you ask. Never hand one over unasked. You may ask after a push whether to hand it over.
- On a yes, `dot git commit --push --shepherd` or, after the push, `dot git shepherd` hands the branch's pull request to Shepherd, or the branch until its pull request opens, with this session. Later pushes to one it already looks after send it the latest session by themselves.
- Once Shepherd looks after a pull request, don't start watching its CI or reviews yourself, and don't fix what comes in: Shepherd does.
- So the remote branch can move under you. When a push is rejected because it has new commits, fetch it and keep them: put your unpushed commits on top of the remote branch and push again, never force-pushing over it.
- `upkeep shepherd add <url | owner/name#123 | owner/name:branch>` hands one over without a session, also only when asked; `upkeep shepherd remove <pr>` takes it away.
- Someone else's pull request starts at Strict and waits until the author picks a setting.

## Working on a stack

Shepherd works on every layer of a stack, so an agent rebasing, editing or pushing any layer at the same time ends up on top of its work, or under it. Before touching a stacked pull request that Shepherd looks after:

1. Hold it: `shepherd_hold` with the pull request, or `upkeep shepherd hold <pr>`. That stops Shepherd on every layer of the stack for your session, and waits for a fix it's already running to end.
2. Fetch whatever it says Shepherd pushed meanwhile before you change anything. When it says a fix is still running, fetch again before you push.
3. Work as usual. Your push through `dot git commit --push` lets go of your holds. After a `gh stack push` with no commit, let go with `shepherd_release` or `upkeep shepherd release`.

Hold rather than `stop` or `remove`: a hold belongs to your session, keeps Shepherd's history and held fixes, and ends with your push. This is the one change to Shepherd you make without the author asking.

## Seeing what it's doing

- `upkeep shepherd list` lists its pull requests with their setting and state, the repositories' settings, whether it's paused and how many fixes are held.
- `upkeep shepherd events <pr>` shows what it noticed on a pull request, from whom, and each fix it made.
- `upkeep shepherd watch <pr> [--stop-on review|failure]` follows a pull request's checks and reviews until they settle, a line for each as it comes: run it in a background shell when the next step waits on it. It exits 0 when everything passed, 1 on a failed check, 3 when stopped early and 124 out of time.
- `upkeep shepherd reviews <pr> [--json]` prints the checks, reviews and every unresolved thread once.

A state of **off-hours** means it's work outside working time, so Shepherd isn't reading or fixing it until working time is back.

## Changing what it does (write)

- `upkeep shepherd level <pr | owner/name> hands-off|light|standard|strict|default` sets how much it does without asking: Hands-off ships everything, Light shows the bigger fixes, Standard asks about changes in behaviour, and Strict asks about anything past the routine.
- `upkeep shepherd hours <pr | owner/name> work|any|default` sets when it may work on one: working hours only, or any time. Repositories on the author's work sites keep working hours unless they choose otherwise.
- `upkeep shepherd stop <pr>` and `resume <pr>` stop and restart one; `pause` and `carry-on` stop and restart all of Shepherd.
- `upkeep shepherd answer <run> approve|send-back|drop [--note]` answers a fix it holds, as the Inbox question and the dashboard do. Approve pushes it; send-back gives the next fix the note; drop lets it go.

These change what Shepherd does to someone's pull requests, so make them only when the author asks.
