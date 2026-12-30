# Models: an ordered list per role

The approved role lists, which Infra seeds into `Profiles.roles` in the baseline (S1) and which coordinators start every worker from. No agent picks a model: a session's `role` names its list, a coordinator's or a repository's list for the role wins over the global one, and the lists decide. A session starts on the first model of its list; moving down it on a failure is the failure rules' only job.

## Profile strings

A profile is written `<provider>/<id>#<variant>`, such as `github-copilot/claude-opus-5.6#high`. The variant is optional. `Profile` in `packages/api/src/sessions/Schema.ts` checks the shape; the worker splits it into OpenCode's provider, model and variant when it starts a session.

## The lists

`Profiles` in `packages/api/src/infra/Schema.ts` holds each role's global list (`roles`), then lists a coordinator sets for any role (`coordinators`) and lists a repository sets for any role (`repos`). A list is never empty. A session reads its repository's list for its role (from its work's repositories, else its run's), else its coordinator's, else the global one (`modelsFor` in `packages/api/src/infra/models.ts`). The settings written before lists, a lone profile for a role and a lone profile for a coordinator, still decode: a lone profile is a list of one, and a coordinator's is its `coordinator` list.

A session records the list it was started from and the place in it that it runs on (`models` and `position` on `Session`); the place is empty once it's switched by hand to a model that isn't in the list.

Saving `Profiles` gives every open session whose list it changed the new one and switches it, the way `sessions.setModel` does, to the first entry that isn't cooled down and has room for what it holds. A model picked by hand (in Upkeep, or in OpenCode since Upkeep last set it) or named in the `subagent` call stays. A session from before picks were recorded counts as picked when its model isn't on its list. What can't be switched now (an offline machine, a move, every entry cooled down) is tried again when the machine connects, before the session's next message and on the server's sweep. The session's `moved` has `listed: true`, and the save writes one Log row. A role's subagent follows while it's running; a session with no list (`general`, `explore`, one Upkeep didn't start) doesn't.

Six roles, the `Role` literals in `packages/api/src/sessions/Schema.ts`. There is no `writer` role: writing (docs, reports, wiki proposals) is a builder's job from a full brief. A Shepherd fix runs on the investigator's list.

| Role           | First                                   | Second                                | Used for                                              |
| -------------- | --------------------------------------- | ------------------------------------- | ----------------------------------------------------- |
| `coordinator`  | `github-copilot/claude-opus-5.6#high`   | `claude-agent/opus#high`              | Each coordinator's own long-lived session             |
| `researcher`   | `github-copilot/gemini-4-neon#high`     | `github-copilot/claude-opus-5.6#high` | Research stages, catch-up, sorting sources            |
| `investigator` | `github-copilot/claude-opus-5.6#high`   | `claude-agent/opus#high`              | Bugs, failures, root causes, security, Shepherd fixes |
| `builder`      | `github-copilot/claude-sonnet-5.6#high` | `github-copilot/claude-opus-5.6#high` | Build stages and agent steps, from a full spec        |
| `reviewer`     | `github-copilot/gemini-4-neon#medium`   | `github-copilot/gpt-6.3-astra#medium` | The review after every change, and the `review` step  |
| `quick`        | `github-copilot/claude-sonnet-5.6#high` | `github-copilot/claude-haiku-5.5`     | Mechanical edits with no decisions                    |

## Moving down the list

Each turn that fails on a session's model reaches the server as `sessions.failed` with OpenCode's own error, and the server sorts it (`packages/server/src/sessions/failover.ts`):

| Class      | What it is                                                                                         | What happens                                                                                                         |
| ---------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `limit`    | A quota, spend or rate limit (`provider.quota`, `provider.rate-limit`, HTTP 429)                   | The model is cooled down and the session moves to the next entry at once                                             |
| `context`  | The prompt didn't fit the window                                                                   | The session is compacted first; if it fails again within 30 minutes, it moves to the next entry with a larger window |
| `provider` | A transport failure, a 5xx, or a request cut off (408, 444, 460, 499)                              | Tried once more on the same model; a second failure within 10 minutes moves to the next entry                        |
| `auth`     | The model isn't signed in on that computer (`provider.auth`, a 401, Claude Code's "not logged in") | The session moves to the next entry from another provider at once, and the computer skips the provider for a while   |
| `route`    | OpenCode doesn't serve the model (`provider.no-route`)                                             | `auth` when the computer serves none of the provider's models, else `missing`; nothing when it can't say             |
| `missing`  | Only that model isn't served there                                                                 | The session moves to the next entry at once, with no cooldown, skip or card                                          |
| `other`    | Anything else (aborted, a 403 that isn't about the sign-in, a crash)                               | Nothing changes                                                                                                      |

A cooldown lasts until the reset the provider gave (its wait, or a time in its words), an hour if it gave none, and a reset more than 31 days off isn't believed. Cooldowns are stored (`model_cooldowns`) by `<provider>/<id>`, so every variant of a limited model is skipped, and expire by themselves. A start skips cooled models, and skips any entry whose window (OpenCode's `limit`, 90% of the smaller of the context and input caps) can't hold the prompt and brief; a model with no known limit is taken to fit. A start that OpenCode refuses is sorted the same way. An entry that is moved to is switched through `setModel`, so the session's `position` follows, and `moved` on `Session` records where from and to, why, and for a limit when the model is back. The move is a Log row (`Moved <title> from <a> to <b>: usage limit, back at <time>`) and a "Moved" line in the session view. A list with nothing usable left changes nothing and says so in the Log.

A provider that isn't signed in is the computer's, not the model's, so nothing is cooled down. `provider_signouts` holds it by machine and `<provider>` (`sessions/signedOut.ts`), and starts, moves and subagents on that machine skip every model of that provider for four hours, or until the machine reports another OpenCode service (`MachineLoad`'s `opencode`, which a worker from before this leaves out, so it waits the four hours). Only a failed turn shows it: a stored sign-in can be there and not work. A `failure` item in Decisions, not urgent and with no choices, says it once per machine and provider, keyed by when it was first seen, so dismissing it lasts. It's withdrawn, and the row dropped, once a session there goes idle on a reply from that provider with no error. A move for it has `signedOut: true`, and the session goes back up at the first turn's end that finds the provider no longer skipped, whatever its `backAt` says. A move off a `missing` model is tried again after the same four hours.

A run's session whose turn failed isn't asked for its outcome block: the worker waits for the next reply, and fails the run with the provider's words once the session is `stopped`, or after three minutes with no reply.

## Rules that go with it

- The reviewer is from a different lab than the builder, so a change is checked by another family of model.
- A builder that fails twice on the same part goes up to the investigator's list. That's the coordinator's move, recorded on the work; the builder never switches itself.
- The model check step (`model-check`) holds a decision when a model in a list disappears from what OpenCode serves or is marked retired; it never switches on its own. It also keeps a read-only Recommended record (Settings > Models) of how each role's models and the best few others score on public rankings, and only the user's Apply puts one into a list.
- Changing the lists is his decision, in Settings > Models, where each role's list can be reordered, added to and taken from, and coordinators and repositories can set their own. The models review (18 December 2026) that chose the first models is on the wiki's model-choices page, which this file follows.
