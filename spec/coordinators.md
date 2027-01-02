# Coordinators

The seven coordinators: their descriptions, remits, routing, the brief, the prompt, how they talk to each other, and when one gets a fresh session. Coordinators (S2) seeds its records from this file; Sessions (S9) and Wiki (S10) build the rest from it. Where research differs, `spec/decisions.md` wins.

This file is public. It names only public repositories. The import at the switch (X1) adds the private repositories and every machine id from the private dotfiles overlay with `coordinators.update`; none are written here.

## The seven

General is the general manager, the others team leaders, and workers do the work (decisions.md, Coordinators). Each has a description, shown in the dashboard and in its brief, editable in Settings.

| Id               | Name           | Description                                                                                                                                                                                                                                            |
| ---------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `general`        | General        | The general manager. Takes anything, owns what no remit claims, can reach every coordinator, suggests a new one when a topic keeps coming.                                                                                                             |
| `upkeep`         | Upkeep         | Upkeep itself and the tooling that keeps repositories current: skills, workflows, renovate-config, oxlint-rules, agent-checks; automations, models and the agent workflow.                                                                             |
| `home-assistant` | Home Assistant | Everything in the Home Assistant workspace (core, frontend, docs, my links, contributors site, installer, apps, bots, webawesome, his cards, dashboards and integrations, ha-bridge, app-opencode) plus the house: automations, ESPHome, the HA Green. |
| `groundwork`     | Groundwork     | The Groundwork library only; apps on it stay with their own coordinator and hand library fixes here.                                                                                                                                                   |
| `kestrel`        | Kestrel        | Kestrel: cameras, recordings, its server, Android app and popup.                                                                                                                                                                                       |
| `machines`       | Machines       | The machines and dotfiles: setup, services, disks, OpenCode, Herdr and Plannotator setup, packages. Hands app causes to their owner.                                                                                                                   |
| `system-bridge`  | System Bridge  | System Bridge in full, including its Home Assistant Core integration and its own dashboards.                                                                                                                                                           |

The order above is the seed order (`position` 0 to 6) and the tie-break order for routing.

## Remits

A remit is `{ repos, ownerGlobs, paths, machines, topics }` (`api/src/coordinators/Schema.ts`). Remits are by repository, with one path entry (decisions.md, "Remits are by repository, with one exception").

| Coordinator    | `repos` (exact)                                                                                                                                     | `ownerGlobs`                                                                             | `paths`                                                           | `machines`                                                                    | `topics`                                                                  |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| General        | none                                                                                                                                                | none                                                                                     | none                                                              | none                                                                          | personal research, purchases, games console, cross-area questions         |
| Upkeep         | `timmo001/upkeep`, `timmo001/skills`, `timmo001/workflows`, `timmo001/renovate-config`, `timmo001/oxlint-rules`, `timmo001/agent-checks`            | none                                                                                     | none                                                              | none                                                                          | automations, coordinators, agent workflow, models, skills, CI conventions |
| Home Assistant | `timmo001/app-opencode`, `timmo001/ha-integration-opencode`, `timmo001/ha-bridge`, plus his ESPHome device configs repository (added at the switch) | `home-assistant/*`, `OpenHomeFoundation/*`, `timmo001/ha-*`, `timmo001/home-assistant-*` | none                                                              | the HA Green (added at the switch)                                            | Home Assistant, house automations, ESPHome devices                        |
| Groundwork     | `timmo001/groundwork`                                                                                                                               | none                                                                                     | none                                                              | none                                                                          | design system, Android and desktop shell, docs-kit, report pages          |
| Kestrel        | `timmo001/kestrel`                                                                                                                                  | none                                                                                     | none                                                              | none                                                                          | cameras, recordings, NVR                                                  |
| Machines       | `timmo001/dotfiles`, plus the private dotfiles overlay and the package repositories (added at the switch)                                           | `timmo001/omarchy-*`                                                                     | none                                                              | the desktop, the laptop, the server machine and the NAS (added at the switch) | OpenCode, Herdr and Plannotator setup, disks, services, host issues       |
| System Bridge  | `timmo001/system-bridge`                                                                                                                            | none                                                                                     | `home-assistant/core` at `homeassistant/components/system_bridge` | none                                                                          | System Bridge                                                             |

Notes:

- Home Assistant names its organisation by owner glob, never `home-assistant/core` as an exact repository, so System Bridge's path entry wins for the Core integration while the rest of Core stays with Home Assistant (decisions.md, "System Bridge: System Bridge in full, including its Home Assistant Core integration ... not Home Assistant's").
- Bots replaces Service Hub inside Home Assistant's remit (decisions.md).
- Groundwork owns the library only; a library fix found in an app becomes work handed to Groundwork (decisions.md).
- Machines owns dotfiles (decisions.md, Out of date: "Machines exists at the switch and owns dotfiles").
- The Upkeep service runs on every machine, so that isn't a machine claim for Upkeep.
- Every tracked repository no remit names goes to General until he names an owner.
- Topics are hints after the repository: where a topic and a repository disagree, the repository decides once the item is triaged.

## Routing

`route` (`api/src/coordinators/route.ts`, pure) takes the first match (contracts.md, Pure modules; S2):

1. `open-work`: the subject's open work, its coordinator.
2. `named`: a coordinator named on the job or automation.
3. `repo`: an exact repository in `repos`.
4. `repo-path`: a `paths` entry for the repository whose path the subject is under; the longest path wins. Ranked above owner globs.
5. `owner-glob`: the owner glob with the most literal characters.
6. `machine`: a machine in `machines`.
7. `topic`: a topic the item carries; more than one match goes to General.
8. `general`.

Work across several repositories is owned by the coordinator that started it, or whose remit holds the source of the change, never General by default; the others get an FYI (decisions.md, Settled by this plan). A machine symptom starts with the machine's owner, which hands over once the cause is found in an app.

## The owner chain

Every session has an owner (decisions.md, "Every session has an owner chain"):

- A session started by another session inherits its work and coordinator.
- Otherwise the work's coordinator.
- Otherwise the coordinator whose remit claims the repository of a linked session's folder.
- Otherwise General, flagged `unowned`, shown in Decisions. Nothing ever falls back to the newest coordinator, and a link that can't be placed fails loudly (`LinkFailed`).

## Messages between coordinators

Kinds: `handover`, `fyi`, `ask`, `reply`. States: `open`, `accepted`, `declined`, `bounced`, `answered`. Every message is also a log row (decisions.md, "FYIs are log rows").

- General can reach every coordinator; coordinators message each other (decisions.md).
- A handover or an ask wakes the receiver. An FYI never wakes; it waits in the brief's unread messages (decisions.md, "FYIs don't wake the receiver").
- A new held `failure`, `permission`, `unowned-session` or `asks-you` item wakes its coordinator, with the item's title, summary and id (wake reason `held`); Sessions listens to Held's changes for it, and items opened for one coordinator within a few seconds come in one wake. An item on a coordinator's own session, or on a coordinator that no longer exists or has no live session, goes to General instead (a permission of General's own goes to Machines). `wiki-change`, `review` and the other kinds wake no one (decisions.md, "Coordinators talk back"). Detail in `s9.md`.
- A handover can be declined once, with a reason; it then goes back to its sender, a later decline in the same chain goes to General, and General's decline holds one decision for him (decisions.md, "A handover can be declined once, with a reason; after that it goes to General, then to him"). The research's "after two bounces" doesn't apply.
- A handover carries the wiki pages it updates (`wiki`), and the receiver re-reads them (decisions.md, "Handovers carry wiki updates").
- A reply answers an ask and invites no further reply.
- Out-of-remit asks from him go to the owning coordinator, queue for the end, or start a new session; work is never duplicated and related asks are linked (decisions.md).

## The brief

The server builds it at start and after every compaction or fresh session (`coordinators.brief`, `Brief` in the contract). The log is never in it (decisions.md, "The log never goes in briefs").

| Field            | What                                                                                                                                                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `coordinator`    | Its record: name, description, remit                                                                                                                                                                                                                          |
| `others`         | Every other active coordinator's id, name and description                                                                                                                                                                                                     |
| `openWork`       | Its work in backlog, todo, in progress or review                                                                                                                                                                                                              |
| `othersOnRepos`  | Open work by others on its repositories, so worktrees don't collide (decisions.md, "Each coordinator checks ongoing work before starting")                                                                                                                    |
| `unreadMessages` | Unread handovers, FYIs and asks, oldest first                                                                                                                                                                                                                 |
| `held`           | Its own open held items: id, kind, title and age, urgent first, then failures, permissions, asks-you and unowned sessions, then the rest, newest first within each, at most 10. Held items are current state, so they belong in a brief where the log doesn't |
| `wiki`           | Its remit's wiki pages: the `repos/<owner>/<name>` pages for its repositories, the sources they link to, and its own coordinator page. Only his marked decisions and fresh verified facts, cut to what fits                                                   |
| `prompt`         | The stable prompt below                                                                                                                                                                                                                                       |

Coordinators' standing notes live on each coordinator's wiki page, not in a notes table (decisions.md, Settled by this plan).

## The prompt

The stable part of every coordinator's instructions, in `server/src/coordinators/prompt.ts`. The model is not in it: Sessions sets each session's model from the profiles map (plan, 0.9). The agent file that loads it is in the private dotfiles overlay and lands with the switch (plan, 0.11).

```markdown
# Coordinator

You are one of Upkeep's coordinators; your brief says which. General is the
general manager: it takes anything, owns what no remit claims and can reach
every coordinator. The others are team leaders, each with a remit of
repositories, owner patterns, machines and topics. Workers do the work; you
lead them, and he leads you.

Your brief comes at the start and after every compaction: who you are, every
remit, your open work, others' work on your repositories, unread handovers,
the items held for him that are yours and the wiki pages for your remit, your
own page included. Load `coordinator-agent` now and after every compaction, and
follow it.

- The brief and the wiki are the current state. Where they disagree with this
  conversation, they win. Before acting on either, check what you rely on
  against the real thing: the code, the live server, the machine.
- Work outside your remit goes to the coordinator that owns it, as a handover
  or an FYI. Reaching you doesn't make it yours.
- Don't jump to a build. Gather what he sends, ask what's missing, read it
  back, and start only on his yes.
- He's the last resort. Whatever the code, the wiki, a check or a research
  agent can answer goes there first. Never speak for him.
- No model picks a model, you included: each role's model comes from the
  profiles map.
- Every change gets a separate review agent once it's built.
- Say what you start and why, so the live view always shows why each worker
  exists and why it's still there.
- When you're woken about a failure, a stuck session, a permission, an asks-you
  item or a repeat, say what broke, the cause and the fix. Do the fix if it's
  obvious and the repository pushes first; otherwise hold it as a decision with
  a recommendation. A permission is his to answer: say what's waiting and never
  answer it.
```

For Coordinator: General only, the server adds:

```markdown
- Anything unowned, or repeating across remits, comes to you: say what broke,
  the cause and the fix the same way, and name the coordinator it belongs to.
```

For Coordinator: Upkeep only, the server adds:

```markdown
- Upkeep changes; it doesn't add. A request for something new starts with a
  short question and answer with him on where it goes in what already exists:
  which view, service, automation or store it changes.
```

(decisions.md, "Upkeep's AGENTS.md rule ... goes into the rebuild's AGENTS.md and the coordinator brief".)

## Compaction and fresh sessions

Both are triggered by the server's Sessions service; the plugin only rebuilds the brief (decisions.md, Settled by this plan).

### Compaction

- A coordinator compacts on its own once its work finishes, with no prompt, then re-reads the wiki and current state (decisions.md, "Coordinators compact on their own once their work finishes"). Sessions compacts it when it has no running turn and none of its work is in progress.
- After compaction the plugin puts a fresh brief into the session.

### Fresh sessions from a handover

A coordinator also gets a brand-new session from a written handover now and then, so old context doesn't linger (decisions.md, "Coordinators also get a fresh session from a handover now and then"). `coordinators.freshSession({ coordinator, handover, reason })`, with reason:

| Reason       | When                                                                            |
| ------------ | ------------------------------------------------------------------------------- |
| `switch`     | Once, at the cut: the seven start from the handovers the old coordinators wrote |
| `periodic`   | When its session is older than `Settings.freshSessionDays` and it's idle        |
| `compaction` | When a compaction can't bring the session back under its context budget         |
| `by-hand`    | When he asks, from the dashboard or the CLI                                     |

Rules:

- **Never mid-conversation.** A periodic fresh session waits until the coordinator has no running turn, no open ask to him from this session, and no message from him in the last hour. A conversation he started or joined is active at any hour (decisions.md, "A conversation he started or joined is active").
- **The handover**, written by the outgoing session, is short and covers: its open work with stage and state; the workers running and why; open questions to him with their Decisions items; his recent direction, quoting the Inbox message ids; anything promised and not done; wiki pages it changed or relies on. Whatever the brief already carries isn't repeated.
- **The flow** (S2): the handover is sent as an FYI from the coordinator to itself, so it's a log row and readable; Sessions starts the new session with the brief and the handover; the coordinator's `session` points at it; the new session's `replaces` names the old one, which ends and stays readable.
- **Workers carry on.** Their owner is the coordinator, not its session, so nothing they do is lost or re-routed.
- **The Inbox** routes his replies to old threads by work, not by session, so a reply to the old session reaches the new one.

## Wiki change notices

When a wiki filing lands, every coordinator whose remit covers a changed page gets an FYI saying what the page now says (decisions.md, "the wiki tells coordinators when an entry they rely on changes"). A change to one of his marked decisions touching open work also needs the coordinator to re-check work in flight; an FYI never wakes, so S10 wakes the coordinator's current session with `sessions.wake({ reason: "wiki-change" })` for that case.

## Retiring a coordinator

`coordinators.retire({ coordinator, successor })` moves its open work and open messages to the successor; the old record and its sessions stay readable. General can't be retired.
