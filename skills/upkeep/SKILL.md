---
name: upkeep
description: Read, start, retry and cancel Upkeep's runs from an agent, and offer change jobs. Use when asked which jobs Upkeep has, how a run went, why one failed, to run a job, to run a failed run or heal again, to dismiss one or to cancel a run, and when work turns up that an Upkeep change job could make, such as the follow-ups a review or a fix finds in other repositories.
---

# Upkeep

Prefer the `upkeep` Code Mode namespace, then the MCP server (`upkeep mcp`); fall back to the CLI with `--json`. Server operations need `UPKEEP_SERVER` and `UPKEEP_ADMIN_TOKEN`.

- `upkeep status --json` says what needs you, with the dashboard page for each, the parked jobs and the live workers. Start here.
- `upkeep jobs --json` lists the jobs Upkeep runs.
- `upkeep runs --json` lists runs, newest first; filter with `--job` and `--state failed`.
- `upkeep log <run> --json` prints a run's log as JSON lines. A failed run's `error` holds why it failed.
- `upkeep run <job>` queues a run (write). `upkeep run <job> --local` runs it on this machine and reports nothing, which is the safe way to try a job. Add `--repo owner/name` to work on only that tracked repository.
- `upkeep change <owner/repo>... --prompt "<change>"` queues a change job: an agent on a free worker makes the change in each repository, runs their checks and pushes to the default branch (write). Several can wait at once. It asks in the Plannotator Inbox when it needs you, and your answer there resumes it. For a mechanical change, add `--script "<shell command>"`: the worker runs it in each checkout, runs the checks and pushes with no agent, the prompt's first line as the commit subject, and the agent takes over only where it fails.
- `upkeep cancel <run>` drops a queued run or stops a running one (write).
- `upkeep retry <run>` runs a finished run again, a heal as the same heal, and dismisses the old one (write). `upkeep dismiss <run>` clears what a run left for a person and its Needs you item (write).
- `upkeep runs --job heal` lists heals: what each one heals, what was decided and what was done (read).
- `upkeep unpark <job>` lets a parked job be queued again (write). With triage set up, resolving the job's triage issue unparks it too.
- `upkeep repos list --json` lists the repositories Upkeep works on and the jobs each is opted into (read). `upkeep repos add <owner/name>`, with `--job` to opt into only some jobs, and `upkeep repos remove <owner/name>` change them (write).
- `upkeep schedules list <run> --json` lists the OpenCode schedules on the agent's session a run worked in, such as a heal's (read). `upkeep schedules pause|resume|delete <run> <schedule>` changes one and `upkeep schedules add <run> "every 30 minutes" <prompt>` adds one, on the session's worker (write).
- `upkeep tasks list --json` lists the coordinator agent's open tasks, each with its state, summary and links to Inbox threads, sessions, panes, issues, pull requests and runs (read; `--all` adds the done and failed ones). `upkeep tasks add|edit|link|unlink` start and keep them up to date (write), as the `task_*` tools do; deleting one (`upkeep tasks delete`, `task_delete`) is the person's call.
- `opencode_restart` restarts this machine's OpenCode service safely (write): it waits until no session but yours is running a turn, since a restart stops their tools, then schedules the restart after your turn ends; on timeout nothing restarts and it lists the sessions still running. Use it instead of `opencode2` `service_restart`, only when `opencode reload` isn't enough, then check each open task's workers.
- `workers` lists the workers the coordinator started for its tasks, headless on this machine's OpenCode or in Herdr panes here or on other machines, each with its state (read; Code Mode or MCP only, no CLI command). `worker_start` starts one with its prompt, `worker_send` prompts it again and `worker_stop` stops it (write); `worker` and `worker_read` read its state and what it said. Always pass `task` to `worker_start`: it links the worker's session (or its pane and machine) and your own session to that task, so the worker shows under you on the dashboard, and its `note` says when your session couldn't be linked. For several at once, `swarm_start` starts and links them the same way: `parts` splits a task into independent pieces, each in its own worktree, and `prompt` with `repo` and `runs` (2 to 5, "x3" is 3) runs the same task in parallel to compare, on `models` when given, each told not to push. `swarm` compares them (state, last reply, branch, commits, diff stat) and `swarm_stop` stops the rest once you `keep` one, removing their worktrees (`discard` drops unpushed work). Workers never talk to each other. Upkeep's worker watches these sessions and the coordinator's own session: it nudges idle-but-unfinished workers in place (surviving OpenCode restarts and telling you in the Inbox if a nudge doesn't take) and prompts the running coordinator session over OpenCode's API when a worker moves to blocked, done, failed or gone, or when you reply in the Inbox.
- `upkeep agent tools --json` prints every operation with its input schema and how an agent may use it; `upkeep agent call <tool>` runs one with JSON input on stdin.

## Offering change jobs

When you find work a change job suits, such as the issues a review's proposals lead to or a fix that belongs in another repository, offer to start it rather than only listing it or starting it unasked. Ask with a question (in the Plannotator Inbox where you have it), with one choice per change naming its repositories and the prompt you'd give it, and a choice to make it here in this session when that works. Queue each one they pick with `upkeep change`, and say which runs it started. Separate changes are separate runs; don't fold unrelated work into one prompt.

Token commands (`upkeep admins`, `upkeep workers`) hand out secrets: leave them to the person.
