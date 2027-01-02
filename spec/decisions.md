# Upkeep rebuild: settled decisions

Every settled decision, current answer only, one line each. Phase 0's spec is written from this list. Where two lines touch the same point, the newer answer is the one given here.

Each line names its source: "interview" is his answer or a read-back he said yes to; "report" is a "Decided, and how it works now" line from the choices report he didn't change; "research" is named only where the decision was made on its recommendation and he let it stand.

## Out of date in the choices report

These choices were answered differently from the report's recommendation, or a Decided line has since changed. Phase 0 follows the answers below, not the report.

- **Naming (choice 1):** the report recommended Project > Initiative > Item > Sub-item. He rejected every option; the answer is Project › Goal › Task, Bug, Feature or Research, with stages Research, Spec, Build, Review, only the ones the work needs. (interview)
- **Coordinators (choice 2):** the report recommended the four plus Kestrel. The answer is seven: General, Upkeep, Home Assistant, Groundwork, Kestrel, Machines and System Bridge. (interview)
- **Builders (choice 5):** the report recommended 6 at once. The answer is waves, one per milestone, with no duplicated work; quota isn't a concern. (interview)
- **Attention (choice 3):** the report said a GitHub "sheet" and "Waiting on you". The answer is a GitHub panel per coordinator, Core included, with asks-you rows also in Decisions, which is his name for the one queue. (interview)
- **Off-site backup (choice 6):** the report made it a step of the cut. The answer is its own task, fixed in parallel, plus a good copy on the NAS or desktop now. (interview)
- **"Costs" (choice 8):** dropped. The catch-up is grouped by area across codebases instead. (interview)
- **Decided line on dotfiles and machines** ("sit with General until a Machines coordinator exists", report): out of date. Machines exists at the switch and owns dotfiles. (interview)
- **Decided line on Home Assistant's remit** (report): still true for the house, but the remit is now his whole Home Assistant workspace, and System Bridge's Core integration moves out of it. (interview)
- **Decided line on fresh coordinator sessions** (report): still true, and widened: coordinators also get fresh sessions from handovers now and then, not only compaction. (interview)

## Words and structure

- Levels: Project › Goal › Task, Bug, Feature or Research. "Work" is the generic word. (interview)
- Stages under a piece of work: Research, Spec, Build, Review, only the ones it needs. Research-only work stops at findings; a write-up ends with the task or issue written (backlog or GitHub), with no Build. (interview)
- Each firing of an automation is a run; "automations" is the name, not "jobs". (interview)
- Everything has a state, Kanban-like: backlog, to do (needs him), in progress, review, done, plus stale conversations that need to go back. State names are ours to pick. (interview)

## Coordinators

- Coordinators are the way in for everything; each has a remit, and any coordinator hands work to the right one if it lands in the wrong place. (interview)
- Coordinators talk back: when a job fails, a session is stuck, a permission blocks a worker or an item asks him, the coordinator that owns it is woken, says what broke, the cause and the fix, and does the fix if it's obvious and the repository pushes first; otherwise it holds the fix as a decision with a recommendation. A coordinator's own items with no owner go to General, as does anything unowned or repeating across remits. Quiet outcomes (a wiki change, a review) wake no one. (interview)
- Seven at the switch: General, Upkeep, Home Assistant, Groundwork, Kestrel, Machines, System Bridge. (interview)
- Each starts as a brand-new session from a written handover; old sessions stay readable. (interview, report)
- Coordinators also get a fresh session from a handover now and then, so old context doesn't linger; the design goes in the spec. (interview)
- Each coordinator has a description, shown in the UI and in its brief; the drafts were sent as Decided and stay editable. (interview)
- Home Assistant: everything in his Home Assistant workspace (core, frontend, home-assistant.io docs, my.home-assistant.io, contributors site, installer, apps, bots, webawesome, his cards, dashboards and integrations, ha-bridge, app-opencode) plus the house (automations, ESPHome, the HA Green). Bots replaces Service Hub. (interview, report)
- System Bridge: System Bridge in full, including its Home Assistant Core integration and its own dashboards, in System Bridge's remit, not Home Assistant's. (interview)
- Machines: machine changes including dotfiles; a machine change that touches another part hands to or tells that part's coordinator, or General, or does it itself. (interview)
- Groundwork owns the library only; each app stays with its own coordinator, and a library fix found in an app becomes work handed to Groundwork. (report)
- Upkeep owns the tooling repositories: skills, workflows, renovate-config, oxlint-rules, agent-checks. (report)
- General is the general manager, the other coordinators team leaders, workers do the work. (interview)
- General can reach every coordinator; coordinators message each other; handovers can be FYI only; FYIs don't wake the receiver. (interview)
- Each coordinator checks ongoing work before starting, so worktrees don't collide. (interview)
- Handovers carry wiki updates; the wiki tells coordinators when an entry they rely on changes. (interview)
- Coordinators compact on their own once their work finishes, with no prompt, then re-read the wiki and current state. (interview)
- The coordinator is the one that knows what changed and tells its agents to re-read. (interview)
- Every session has an owner chain: a worker started by a worker inherits its work and coordinator; nothing falls back to the newest coordinator; anything unowned goes to General, flagged; link calls fail loudly. (interview)

## How work flows (every coordinator)

- Don't jump to a job: gather his messages, ask what's missing, read it back, start on his yes. (interview)
- Research and planning are swarmed before any build; the build worker gets a written spec: "here's the spec, do the spec". (interview)
- A coordinator does single-prompt work itself; delegation is for research across areas. Handoffs are succinct; a confused agent asks rather than guesses. (interview)
- An unsure worker asks the coordinator that gave it the work. Agents on a task share its Inbox thread and can read each other. (interview)
- Workers read the task's Inbox thread; only the coordinator posts there. (report)
- New questions go to a research agent on a big high-thinking model; only real decisions reach him. He is the last resort. (interview)
- A deviation from the spec: the worker flags it and carries on where it can. (interview)
- Lint and checks run in the background throughout, reporting status; review goes off meanwhile. (interview)
- Bugs and failures go to an investigator on a high-thinking model, not the build worker; small clear asks just get done. (interview)
- Always a separate, fast review after every change, by a review agent. (interview)
- That review-after rule applies to work under Upkeep's coordinators; other sessions keep today's rule. (report)
- Push-first repos: dotfiles, Groundwork, Upkeep and Kestrel: light research if needed, do it, push, then a post-push review. Each repo's own rollout rule is the one list; Cardstock and two private repos stay push-first. (interview, report)
- Skip boxes: "Don't research, just do it", "Do it all in one" and "Don't review, I'm happy with it" as plan card Decision rows at read-back, plus "Don't review" beside "Commit only" on guided reviews. Defaults are the full flow; the coordinator recommends per task. (interview, report)
- Every decision, in the Inbox or Upkeep, comes with a recommendation. (interview)
- He can interrupt any time; it's written down and passed on. Out-of-remit asks queue for the end or start a new session, never duplicate work; related asks get linked. (interview)
- Never ask him to decide from an unknown. Obvious changes that don't affect him are just done and shown in the summary. (interview)
- The reviewer usually wins unless he pushes, and his push is backed by evidence that still holds. (interview)
- Permissions: "Allow once / Allow always / Allow for X" (these repos, all repos, globally). The job carries on at once; the coordinator makes the config change itself and reports "done". A prompt that blocks a running session is held urgent, so it pushes and may reach the Inbox. (interview)
- Lasting permission answers, replacing those three choices (30 Dec): Upkeep keeps the user's lasting answers itself. A saved answer never beats the always-ask list, bringing down Home Assistant or a deny in the rules, and those prompts offer none. Only the user's own answer can be saved; a coordinator's is always for once. Always is that kind of command in that project, then the exact command only; all repositories and everywhere come last, below Deny. Before it's saved the card says in plain words what it will cover, and on which machines. Settings lists each with Remove, the permission log records each use, and if Upkeep can't be reached the prompt asks. Only an answer for everywhere still goes to a coordinator (Machines) for the global rules. (General, permissions audit)
- Answers that end by themselves (1 Jan 2027): "theres still no allow always, allow for etc. why are those missing". With no repository, the exact command lasts for its folder on its machine. Where every command can be named (a program on a short list of ones that only read, print or render, a vetted `git`, `bun` or `mise` command, a program's reading commands, or `--help` for one of those), for a folder, and for the few tools placed by what they do, the user can allow it until the agent ends or the work is done. A tool that merges, publishes, touches secrets or access, edits or deletes a repository, restarts or stops something, or clicks or runs in an app is never covered, nor is one not yet placed. `git`, `bun` and `mise` can run what a folder holds or its settings say, so outside the agent's own folder only in a tracked or work-named repository. A push publishes, so it counts only there, or from the agent's own folder when `origin` is the user's own and no fork. Any other program, or an option that could write, delete or run, gets the exact answer only, as a list of what's never covered always misses some. A card with no lasting answer, or no such one, says why. (permission cards work)
- Permission records: "If perm requests are not being logged correctly, fox that for the next audit." Every request is kept for 90 days, in any session, with how it ended. A subagent's request gets a card like any other, asked as its parent session's own, and only an unowned session's makes none. (permissions audit, 29 Dec; subagents, 2 Jan)
- Who's asked about a permission (2 Jan, replacing 29 Dec's "Their list comes straight to them... passes on what it can't settle"): "coordinator looks first. always. it should be able to determine if its correct and safe" and "I'd rather deny over asking it drives me nuts". Every request goes to a coordinator first (the session's own; General for a coordinator's own; Machines for General's own; General for one with no owner or no record). It allows once what's correct and safe and denies the rest, saying what to do instead. No coordinator allows what brings Home Assistant down, reboots or powers off a machine, or posts in the user's name (pull requests among them): it denies those, or passes one on when the user asked for that very thing, and nothing else is passed on. A pull request's own card stays the user's. With no answer in 15 minutes it's denied, never passed to the user: the agent is told nobody answered, to leave that step out, carry on and tell its coordinator. A denied agent carries on with the rest of its turn, so every denial reaches it with words. (permissions thread)
- From 29 Dec, still standing: "Dont lose what could be made perminant with the coordinator, it should note these for the next audit or maybe immediately if it keeps coming up." A shell or agent that names no session answers no permission at all, so nothing an agent's shell does shows as the user's. A session waiting on a permission wakes nobody a second time while its request is open. (coordinator, 31 Dec)
- Agents resume after restarts without fuss and re-read a changed role, skill or wiki entry. (interview) A turn an OpenCode restart cut off is nudged to carry on once, and problems (a failed nudge, a session stuck starting, running or waiting) go to the session's coordinator, not to him. (stuck-sessions work, 19 Dec)

## Models

- Research and investigation on a big thinking model; build workers on a smaller one with a full spec; review separate. (interview, report)
- No model picks another model. Choices come from research on real-world use; a check runs when things change, as an automation. (interview)
- The models review fills each role in one table before the build starts. (report)

## Tests

- Tests earn their place; size follows the change; suites split; smoke tests their own suite or runnable alone. (interview)
- Real-world tests (Tear) over mocked ones; the `testing` skill gets a slight update to say so. (interview)
- A throwaway check becomes a permanent test only after asking him. (interview)
- Big suites run occasionally from automations; test runs self-report to one place, so a recently run suite isn't run again. (interview)
- A full suite counts as recently run for 24 hours at the same inputs, a fast one for the session, and a CI pass on the same commit counts for the checks its workflow is listed as running. Failures are never skipped. (report)

## One system: dashboard, Inbox, Decisions

- Dashboard home, Inbox doorbell; Upkeep reports to the Inbox on a decision and report model, not a flood. (interview)
- Chat sessions are the coordinated sessions; review and watch work there, no menus. (interview)
- The Inbox holds conversations: what he started and decisions he made. Its thread is linked to the dashboard, not mirrored. Any reply there reaches the agent. (interview)
- Inbox gets only what he triggered, or urgent things that break others; non-urgent decisions stay in the dashboard until sent. A permission that blocks a running session is urgent: it pushes to his phone and reaches the Inbox as a question in its coordinator's one thread of permissions, answered from there or the dashboard, withdrawn when answered elsewhere. (interview)
- A reply of his that no agent has read is never lost: not after a restart, not when an agent posts after it. A reply an agent read first counts as delivered to that agent. A session Plannotator itself wakes is left its wake for three minutes before the door passes a still-unread reply on, so a reply wakes once. (the lost-reply fix)
- Every decision on the dashboard has "Send to Inbox": the message is made without an agent and sent only when he clicks. (interview)
- One Decisions section in the dashboard, not split across pages. (interview)
- The dashboard shows each held item with a data summary ("held because this job's failing, needs your say"). (interview)
- Separate pages become drawers or panels that link back to the coordinator or work; legacy areas are removed, replaced or moved in. (interview)
- Attention becomes a GitHub panel per coordinator, Core included; asks-you rows also in Decisions. (interview)
- Proposals, Assist, Change `--script`, Activity and the wiki log tab are removed; Assist's sandboxed-VM design is kept as a wiki note. (report, interview)
- The wiki tree browser goes; pages open in a sheet from links, search and each coordinator's knowledge list. (report)
- His custom terminal opener stays as one optional setting in the Herdr connector. (report)
- Old dashboard links 404 at the switch, with no exception. (report, interview)
- A live view of every piece of work: who is on it, CI, tests, tools, and why each worker is running and why it's still there. A summary view for him, a detail view for agents. (interview)
- Quiet items wait in the dashboard under the existing personal/work split: the default follows work time, All always there. (interview)
- A conversation he started or joined is active and can draw attention at any hour; otherwise nights and weekends are quiet. (interview)
- Plannotator: plan cards only, for spec sign-off; nothing else of its swarm features. (interview, report)

## The log

- One log for every coordinator, filtered per coordinator; needs-you is current state, not log rows. (interview)
- Notable entries kept for good, daily roll-ups 1 year, raw logs only for failed or needs-you runs, for 7 days. (interview, report)
- The log never goes in briefs; agents read it only when asked, recent first. (interview)

## The wiki

- The wiki is the knowledge store, used by every coordinator. (interview)
- Entries are verified against the real world; design decisions are marked as his. (interview)
- A change rewrites the entry to the current fact, never stacks history. (interview)
- What the user says or picks is written straight away; agents' own choices go in marked as theirs to see and change. The user is asked only when a change would overturn or remove a decision of theirs that they didn't ask for, or would change an automation page without their words. Wiki review stays out of their way, in the dashboard. (interview)
- Changes waiting for the user reach them per coordinator at 10 entries or 24 hours, urgent ones at once. (report)
- A Wiki check automation finds stale work and remarks and updates the wiki. (interview)
- The 225 decisions are sorted in three bulk ticks (57 confirmed as his, 99 demoted) plus about 45 unclear rows he sees one by one, after an agent has searched the Inbox for them. (report)
- `log.md` and the 46 source pages that only restate upstream docs are dropped; the 301 broad ones are trimmed to lines that touch his repos; the 5 duplicates fold into their repo pages. Git keeps everything. (report)

## Automations

- Jobs are automations: renamed and merged, logs brought forward, prefilled where needed, some started from scratch, a record kept. (interview)
- Each automation is a wiki file (`automations/<id>.md`), cached by the store; live state stays in the store; each run stamps the spec it ran. (report)
- Every automation runs a programmatic check first and starts an agent only when there's something to do. (interview)
- Automations get a full spec that changes over time, says what runs, and knows what ran recently. (interview)
- Drift and Home Assistant release tracking fold into automations. (interview)
- The sources jobs fold into Drift, each step parking on its own. (report)
- His ESPHome device configs repository is tracked, so Drift checks ESPHome releases against his device configs. (report)
- Heals fold into coordinators: a heal is a session under the repo's coordinator. (interview)
- Repeats don't pile up: a new held item from the same step and subject supersedes that subject's older open item, closing it as superseded and linking the new one. The Decision check carries a Repeats section grouping held failures and error log rows by automation and repository over the last seven days. (interview)
- The `heal` automation is the consumer of `automation.failed`: rules first (a lost lease or rate limit is retried once; a missing token, permission or tool parks the repo and holds a `failure` on its coordinator; a failure already open for the same automation, repo and cause is attached to), then an investigator under that coordinator for the rest, which fixes what's obvious within the repo's rollout and otherwise holds a `failure` with the cause and a recommended fix. A heal never triggers a heal. The Inbox only gets what the coordinator couldn't fix. (interview, `spec/automations.md`)
- Heal fixes in review-first repos are held for him after the reviewer passes them; push-first repos push. (report, interview)
- Bugbot becomes a by-hand review automation: any PR, branch or commit range on demand, findings in the coordinator's chat, nothing posted to GitHub without his say. (report)
- Of the 13 suggested automations, 4 land switched off (post-merge bug sweep, triage to fix proposal, Kestrel health if its own alerts don't reach him, docs drift), 6 fold into existing ones, release notes draft comes on ask, 2 are dropped. (report)
- Triage to fix proposal, as designed: it fires on a Triage issue becoming new or regressed (the hourly poll finds them; Triage sends nothing to Upkeep) rather than a weekday cron, with a daily sweep of ongoing issues of 50 or more events. It picks by Triage's own worth score (0.8 or more, the bar Triage's own suggestions use) as well as the hand `worth` label, never `noise` or muted, and an issue Triage hasn't scored waits for its score. Each issue goes to the coordinator `Coordinators.route` gives for the repository its unit is named after, else its host, else Machines through the host-issues topic, and has one open fix at a time. It stays switched off until he turns it on. (research, report)
- Imported Grok Build automations land disabled, in plain sight; he turns them on. No activeFrom or off-until dates. (interview)
- Shepherd never replies to people: "Never reply for me, i always control the narrative. only exception is bots, if they need to know something before they come back with the same comments". It still fixes, pushes and resolves threads; it just doesn't answer people. A reply goes only in a review thread a bot started where, read again just before posting, only bots and he have spoken; a plain comment or review gets none. There is no setting for it. What people raised is told to him in the Inbox. (chat, 29 Dec 2026)
- When he turns the imported HA Bridge monthly check on, it folds into Drift. (report)
- Run-volume cuts go into the rebuild's spec; today's Upkeep is left frozen, not patched. (interview)
- Nights and weekends lighter, no attention drawn; overnight only self-fixes that need no say. No snapshot or rollback machinery for runs. (interview)

## Summaries and catch-ups

- The small fixes and routine updates pushed since the last one go in one daily summary, by repository, with the code behind each line. It takes the place of the summary of the whole day. (29 December 2026)
- Work the user asked for, and anything that changes how something looks or works, isn't in it: that's shown as it lands, in its own thread. (29 December 2026)
- A reply is enough to disagree or change your mind. It's changed, or undone through Git. (29 December 2026)
- It reads as a short report: fixes by repository; dependency updates, other upkeep and each bump across many repositories folded. A merge of the base, or a rebase onto it, is never a fix. (29 December 2026)
- Visual, not a wall of text: pictures by default, videos only if he asks; not a copy of the OHF daily. (interview)
- A Decision check automation recaps decisions over a day or week and checks for regressions, changes and lost decisions. (interview)
- Daily summary at 07:00 every day, covering everything since the last one, up to 7 days back, and sent only when something was pushed; its time and its one switch are the automation's own. Decision check Mondays 08:00 and on demand, a setting. (report, 29 December 2026)
- Time-away handling stays fluid: settings, not hard-coded rules. (interview)
- Home Assistant catch-up is its own report, run by Coordinator: Home Assistant; it starts switched off. Reports link to and build on each other. (report, interview)
- The catch-up is grouped by area across codebases (Core, frontend, docs, bots and so on), covering every area he follows; frontend first. (interview)
- Time away comes from `dot work-time`, with a range version if the catch-up needs one. (interview)
- His interest areas move to one private wiki page, his answers marked as his, replacing the three config copies. (report)
- Anything assigned to him becomes an interest, with the area around it; when he dabbles in a new area, the agent asks "interested, or one-off?". (interview)
- `read:project` is added to the gh token when the catch-up is built, as a one-step action for him then. (report)

## Herdr spaces

- One space per coordinator, plus a command to open all, close all and restore missing ones; a second way to talk to the same session. Lower priority. (interview)
- A coordinator space he closes stays closed until he runs restore. (report)
- The command is `upkeep spaces open|close|restore|ls`. (report)

## Build

- Full refactor: wipe legacy code and start again; one system with shared interfaces (Effect services). (interview)
- Keep the tested pure logic (deps engine, release policy, restack, PR rules, release scanner), reshaped and reviewed like new code. Everything with I/O or policy is rewritten. (interview)
- Build alongside on its own branch against one spec; today's Upkeep frozen bar emergencies. (interview)
- Builders run in waves, one per milestone; no duplicated work. (interview)
- Upkeep's AGENTS.md rule "Upkeep changes; it doesn't add" goes into the rebuild's AGENTS.md and the coordinator brief. (interview)
- The Home Assistant app's server mode is dropped; the server lives beside OpenCode on the server machine. (report)

## Trial and switch

- Tests and a trial on one machine, then backup, sweep and switch every machine at once; old code deleted. (interview)
- The trial runs on the desktop for 3 work days, on its own port with every output held, and must pass all 12 proofs. (report, interview)
- Don't sweep in place: import into a new store and keep the old one as the rollback point. (interview)
- The cut runs as a runbook in a visible pane on the desktop, not inside Coordinator: Upkeep. (interview)
- Shepherd's watched PRs are paused for the cut and resumed after; OpenCode automations that call Upkeep's tools are paused. (interview)
- One tag name for the switch, `pre-switch`, on Upkeep's main and on the wiki. (interview)
- The old store, backups and caches stay 14 days after the switch; the pinned NAS snapshot and the deleted-data export stay until he unpins them. (report)
- The off-site backup fix is its own task, in parallel, plus a good copy on the NAS or desktop now. (interview)

## Who a commit names

Decided on 29 Dec 2026:

- An automatic commit has the user as its author, with the GitHub App's bot in
  `Co-authored-by`.
- One the user approved, a held fix or anything else held, names the user alone,
  a commit made before the approval included. An agent's own answer isn't the
  user's approval.
- A commit the user or anyone else wrote never gains the bot, and pushed commits
  are never rewritten for it.

## After a push

Decided on 29 Dec 2026, under the standard agreed that day: a separate agent
reviews every change and fixes what it finds, and only a real decision comes to
the user.

- A push-first change's review points go back to its builder once, which fixes
  them in new commits that are pushed on top.
- Only a decision that's the user's is held, with its own choices: how something
  looks, more than one sensible way to work, something the user uses changing or
  going away, who gets access, an unasked feature, a running cost, or anything
  that can't be undone.
- What's still open goes to the repository's coordinator, not to the user.
- A change that alters how something people use looks or works is shown in a
  thread of its own once it has landed, as a walkthrough, never only in the
  daily summary.

## After the switch

- Groundwork's "agents sign off their own CI checks" spec, timmo001/groundwork#154, could replace the `ci` automation; it's a step after the rebuild. (interview)

## Settled by this plan (spec-author calls, reversible)

These were left to the coordinator or spec author by the research. The plan picks one so Phase 0 can start; each can change before the contracts freeze.

- The work tree service is **Work** (projects, goals, work, stages); the one log is **Log** (table `log`), replacing the names `record` and `events`; the one queue is **Held** in code and **Decisions** in the UI. (research)
- Run history: the `runs` table holds only open work; a finished run becomes log rows. There are no `## Record` sections in wiki files. (research)
- Compaction and periodic fresh sessions are triggered by the server's Sessions service; the plugin only rebuilds the brief. (research)
- Work across several repositories is owned by the coordinator that started it, or whose remit holds the source of the change, never General by default; the others get an FYI. (research)
- Coordinators' standing notes move to each coordinator's wiki page; FYIs are log rows. The `notes` table goes. (interview, research)
- A handover can be declined once, with a reason; after that it goes to General, then to him. (research)
- Worker and server talk Effect RPC both ways over the one outbound WebSocket, proved by a one-day spike in Phase 0; if it fails, RPC worker to server and the framed channel back. (research)
- Remits are by repository, with one exception: a path entry for System Bridge's Core integration, ranked above owner patterns, so it routes to System Bridge. (interview, research)
- Two tags in Upkeep's repo: `pre-rebuild` at the branch point, which builders read as reference, and `pre-switch` at the cut. The wiki gets only `pre-switch`. (research, interview)
- The automated bump and deps pushes to Upkeep's main keep landing during the build; the branch owns its own `package.json`. (research)
