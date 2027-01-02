---
title: The dashboard
description: The one page around the chat with a coordinator, the sheets that open over it, Decisions and Send to Inbox, and the personal and work split.
---

The dashboard is one page at the server's address. It has no other routes:
everything sits around the chat with a coordinator, and nothing unmounts the
chat. A sheet opens over it with `?sheet=<id>`, and `?coordinator=<id>` picks
which coordinator's chat shows. It's an installable web app, and a link or text
shared to it, from the browser's share sheet or the [Android app](/android), is
[put in a chat's box](#sharing-to-the-dashboard), unsent.

It calls the server over the same operations as the CLI. The page reads a
`dashboard` token from the browser's local storage under `upkeep.token`, so set
that once for the server's address (see [Running it](/running#tokens-and-pairing)).
The [Android app](/android) signs in with the token it paired with. A `light`
token gets only [Just ask](#just-ask) instead of this page.

## The page

| Place        | Area         | Shows                                                                                                                                                                                                                                                           |
| ------------ | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Left column  | Coordinators | General and the coordinator Settings picks for Just ask and the speakers, a divider, then the rest by name, each with the state of its session and its unread messages. The agents each started nest under it on dotted tree lines, with a chip for their state |
| Main         | Chat         | The selected coordinator's current session. Pick an agent in the left column and its transcript shows. The composer writes to the chat on show ([the composer](#the-composer))                                                                                  |
| Right column | Needs you    | Everything waiting on you: permission prompts at the top with their answers on them, then held items and handovers                                                                                                                                              |
| Sheet        | Activity     | Runs and checks, GitHub and the Log, as tabs                                                                                                                                                                                                                    |

While the computer a chat runs on is away, a chat already open keeps its
messages. One opened or reloaded then says they can't be loaded, and they show
by themselves once it's back.

Both columns stay docked beside the chat down to 55rem (about 880px), narrower
at the low end (the left about 15rem, the right about 20rem) with names and rows
wrapping, and each can be collapsed and resized. A sidebar button at the start of
the header (above the left column) and its mirror at the end (above the right
one) collapse and expand them; neither moves as its column opens or closes.
Below 55rem Needs you is a drawer instead, opened by that same button at the end
of the header, and the left column stays docked until a phone (under 600px),
where it is a drawer too and the bar above the composer has **Needs you** (with
how many are asking a permission) and **Agents** buttons instead.

A panel in Needs you that is cut short ends in **Show all**, which opens its
sheet (Decisions or Work) for that coordinator; one that shows everything has no
button. The Commits fold names each commit's repository when the coordinator has
more than one, and ends in **All commits**, which opens the **Commits** sheet: a
table of commits with their repository (when there's more than one to show),
short sha, message, author, time and whether they are live, filtered by
coordinator and repository, with older ones loading as you scroll.

Both the **Issues and PRs** and **Commits** sheets can open on one repository:
`?sheet=pull-requests&repo=<owner/name>` and `?sheet=commits&repo=<owner/name>`.
The repository filter is set to it, and the address follows the filter as you
change or clear it, with Back and Forward bringing the filter back to the
address's repository. Issues and PRs shows that repository whatever the Personal
and Work scope, in its Shepherd view as well (where the repository filter stays),
and says "No open issues or PRs in `<owner/name>`" when it has none; Commits
reads that repository across every coordinator unless `?coordinator=<id>` picks
one.

GitHub pull request and issue links in Decisions, Work and on a pull request's
page (what it closes) open on the **Issues and PRs** sheet, as does a link pasted
into Search. **Ctrl or Cmd+click** on one of those links opens GitHub instead.
A pull request or issue the sheet doesn't keep, such as a merged one, can be
read but not acted on, and has **Open in GitHub**.

**Ask coordinator** on a pull request or issue sends the coordinator you pick
what you type (or, with nothing typed, asks what it would do next), the link,
and only what Upkeep itself says or counts: the kind, repository, author,
section and signals, whether it has conflicts, and how many checks are failing
and review threads are open. The message goes in with your authority, so its
title, labels, branches, check names and anything else other people wrote stay
out: the coordinator reads those on GitHub.

Open permissions are never out of sight: when the Needs you column is collapsed,
or is a drawer, every one is pinned at the top of the chat, as its card with its
command and answers.

## The composer

The card under the chat writes to the chat on show: the coordinator, or, with an
agent open, that agent. The hint, **Send**, **Stop**, the queue, commands,
skills, files and the model are then the agent's, and a message you send shows in
its chat. Its coordinator is told what you wrote without being woken for it:
your words go in front of the next message it's sent. When that's a message of
yours, your bubble shows what you typed, with **What you wrote to an agent** (or
**to 2 agents**) folded under it, each entry linking to the agent's chat. **Copy
message** gives only what you typed.

Some agents can't be written to: one that has ended or hasn't started yet, one
whose computer is away, an automation's own, and a subagent another agent
started. The card says so in a note above the box before anything is sent, and
**Send** then goes to the coordinator, with the agent's name in front of your
words. For one that has ended, the chat already says why at its top, so the note
only says where **Send** goes. A draft already in the box stays there, also when the agent ends while you
type. Nothing you sent is ever moved to someone else: one that didn't go stays as
a bubble in the chat you typed it in, and **Retry** sends it to the same place.

It is one line tall when empty, with **Send** beside it
(outlined while there is nothing to send, filled once there is text), and grows
with what you type and then scrolls. **Enter** sends and **Shift+Enter** writes a
new line, with a reminder on the card's bottom edge while the box has the focus;
on a touch screen Enter writes a line and **Ctrl or Cmd+Enter** (or the button)
sends. **ArrowUp** at the start of the box and **ArrowDown** at its end walk back
and forward through what you sent in that chat, and **Esc** clears the
box, then leaves it. Clearing never loses the draft: **Ctrl+Z** puts it back, and
**ArrowUp** finds it in the history. The draft and that history are kept per
chat, a coordinator's or an agent's, in the browser, so they outlast a reload and
a switch of chat. Archiving an agent you have open goes back to the coordinator;
what was in its box waits in its chat.

While there is text, a file or a chip, the bar has **Clear** (an ✕ alone on a
narrow screen), which empties all of them at once and sets the text aside in the
history. **Undo** takes its place for a few seconds and brings everything back,
and goes early once you type, attach or send something, or change chat. Every
chat box has it, the light page and [Just ask](#just-ask) included.

In the [Android app](/android), on a phone with a speech app, a microphone
button beside **Send** swaps the box for **Tap to speak**, which opens the
phone's own speech prompt, such as Google's on a Pixel. Switching to voice
opens it at once. What you say is added to the draft, shown above the button,
and nothing is sent until you press **Send**. The keyboard button swaps back to
typing, and the phone remembers which you used last. A browser, or an app built
before this, has no button.

Sending is never a wait: the message shows at once as a pending bubble in the
transcript, goes out in order behind any already waiting, and settles when the
transcript shows it. One waiting behind another has **Edit** (which puts it back
in the box) and **Cancel**. One that didn't go stays as a bubble with **Retry**
and **Edit**; taking it back lets the ones behind it carry on. What was still
pending when the page closed comes back as not sent, since the server can't say
whether it went. While the session you're writing to is at work, the card has
**Stop** beside **Send**. Right-click or hold **Send** then, with something to
send, to pick **Queue**, which sends it in turn after anything already waiting,
or **Steer**, which interrupts the turn and sends it now.

The card doesn't name who it writes to: the header does, and on a
phone the box's hint does while it's empty.

When the coordinator has no session, or the server says its session has ended or
isn't there, **Send** starts a new session with your message as its first. The
card says so beforehand, in a note above the box. An agent is never started a
session this way.

The foot of the left column lists the sheets: **Decisions**, with the count of
what's waiting, **Issues and PRs** and **Automations**, then **Show more**, which
holds **Activity**, **Commits**, **Work** and **Settings**. **Show more** starts
closed and stays as you left it on that device. Opening one of its sheets some
other way leaves it closed.

Activity also opens from the Activity card at the foot of the Needs you column
(inside the Needs you sheet on a phone). The header has
[Just ask](#just-ask)'s button and the command menu's jump button, which carries
a count of what's waiting and reaches every sheet (**Activity**, **Decisions**,
**Issues and PRs**, **Commits**, **Work**, **Automations**, **Settings**), the
agents, the wiki and a few themes. A sheet slides over the
page with a scrim, and its cards and buttons wrap to its width.
The Escape key closes a sheet or drawer.

### The + menu

The **+** at the start of the box takes a photo where there's a camera, picks
photos or files, and takes a screenshot on a desktop. In the full chat it also
opens a search of **Commands**, **Skills**, **Templates** and **From Upkeep**. On
a phone it's a sheet from the bottom.

- A command of Upkeep's own (**Compact**, **Start fresh**, **Rename**,
  **Export**) acts at once, asking first where the header would. One of
  OpenCode's or an MCP server's goes in the box as `/name`, and **Send** runs
  it.
- A skill is a chip that goes with your next message.
- A template fills the box and sends nothing, adding any skills it names.

**From Upkeep…** searches what's in Upkeep: work, issues, pull requests,
decisions, wiki pages, open runs and commits, with a filter for each. **Last
viewed** holds the sheet, or the item in it, that you had open before, until the
page is reloaded. Each pick is a chip, and the message ends with a line for each,
such as `- Work: Porch light shows on when it's off (work_…)`, so the agent can
open it. A chip alone can be sent, and a command carries the lines after its
arguments. An MCP server's prompt takes no chips.

Issues and pull requests have a heading for each repository and kind, such as
`acme/thing · Issues`, with the most pressing first: by their section on the
Issues and PRs sheet, then as that section sorts. Those of the coordinator whose
chat you're in come first, above **Work**, and so do its work, decisions, runs
and commits in their own groups. A worker's chat counts as its coordinator's.

A coordinator's repositories are those routing gives it. One with a path in
someone else's repository also has the items labelled for that component, such
as `integration: system_bridge`. The rest of that repository comes lower down,
under `Other issues` and `Other pull requests`. In its repositories in your own
account, everything open is listed, not only what involves you; an item the
sheet doesn't hold says who opened it. That's read as the menu opens and kept
for a minute. Items you've hidden, and notifications, are left out.

You can also type a command: a message starting with `/name` runs it.

### Attached files

Pick files from the **+** menu, paste or drop them on the card, or
[share them to Upkeep](#sharing-to-the-dashboard): any type, up to 20 files,
100 MiB each and 250 MiB a message, with words or without, to a running session
or as the first message of a new one. One past a limit is refused before it's
sent. Each goes to the server as it is, ahead of the message, and the pending
bubble says how far a large one has got.

The machine the session runs on fetches each file into
`~/.cache/upkeep/attachments/`, under an id of its own, and the message the
session reads lists every file's name, type, size and path there. Up to four
pictures (PNG, JPEG, WebP or GIF, 20 MiB each) are shown to the model as well.
Allow your agents to read that folder, or they ask before opening each file.

The other way, when a reply points at a picture or video on its machine, as
`![alt](/tmp/opencode/shot.png)` or a `file://` link, the machine sends a copy
to the server as the turn ends and it's kept on that message for the same 30
days, up to 12 files a message. Only a picture or video (by its contents) in
the session's folder, in `/tmp/opencode` or `~/.cache/agent-scratch` and newer
than the session, or one the session read or wrote with its file tools, is
copied. Nothing in a `.ssh`, `.gnupg`, `.config` or `.local` folder under home
ever is.

The chat shows the server's copy, so it's there with the machine asleep. A
picture written as `![...]()` is drawn in the reply, and one written as a link
keeps its words; pressing either opens it full size, stepping through that
reply's pictures. A video plays where it is, however it was written, under its
name and with **Save**. A file that wasn't kept is a quiet line saying why: not
copied, too big, not found or no longer kept.

The server keeps a file for 30 days, as each machine does its copy, sweeps away
one that no message took within an hour, and deletes a light token's files when
the token is revoked.

### The chat

The chat shows the coordinator's session, with the newest page read first and
new output following as the runner writes it: a reply still being written shows
its words before the tools after them finish, and arrives whole once it's done,
whenever the chat was opened. It's kept as you left it: picking
another coordinator, opening a sheet or resizing only changes what it shows.
A message that asked you something links to [Decisions](#decisions) rather
than drawing a card of its own, since there is one place for answers. The
**About** button in its header opens the coordinator's description, remit,
unread messages and knowledge list (the wiki pages in its remit, your decisions
and fresh verified facts only; a page opens in the wiki sheet), or for an agent
its state, role, machine, model, work and owner. Editing the description or
remit is in Settings.

The agents the session started have a card each in the transcript, where they
started, with three or more started in one place folded into one row. While any
of them hasn't ended, a line above the message box says how many run, the first
one's name and what it's doing, and **permission** when one waits on one.
Press it to open their cards upwards over the chat: those waiting on you first,
then the newest, and they hold their places while the pointer or focus is in
them. Press it again, press outside it or press Escape to close it. One agent is
just its card. An agent that ends leaves the line and its transcript card stays;
while it runs, only the line says what it's doing. On a phone with the keyboard
up, the line hides while a permission card shows. When there isn't room, the
permission cards at the foot of the chat scroll, so the message box stays whole.

An ended agent's chat says who ended it, when and why, such as "General ended
this agent at 18:45: its work is done", with the day too when it wasn't today.
While its computer is away it still says so, and its messages show once the
computer is back. You can open it again from its card in the chat, from
[the command menu](#the-command-menu) or with **Open the session** on a Log row
about it.

### Coordinators

The left column loads once, then each change touches one row. A session nothing
owned shows under General with a mark. A row's chip says what its agent is
doing and for how long; an agent waiting on a permission of yours says so in
red, and one waiting while a coordinator answers says it's waiting for that
coordinator.

An agent's row says its topic: the session's title without its prefix, with a
capital. Where the agent works in a repository, found from its folder (a
worktree counts) or the title's prefix, the row has the repository's name above
the topic, as `dot repo list` names it, unless that is the coordinator's own
name. The server asks `dot` for the list at most every 15 minutes, so a rename
shows within that with no restart, and without `dot` the rows are plain titles.
The agent's facts popover names the repository too, between what it is doing and
its role.

**Switch model**, in every session's menu (a coordinator's, a worker's or a
subagent's), opens the model picker for that session with its machine's models;
pick a model, and a reasoning level where it has them. It's the same switch as
the composer's model button: a session in a turn uses the new model from its
next step, without being stopped or sent anything, and an idle one the next time
it runs. It stays on that model; nothing moves it back up its list, and saving a
model list leaves it there. It's greyed out while the session's machine is
offline or a move holds it.

### Needs you

Every open permission prompt sits at the very top of the right column, with the
command and the answers on it: **Allow once**, **Always allow…** (a menu of the
lasting answers, when there are any) and **Deny**. One a coordinator has isn't
there, or in the count, until it comes to you, and it isn't marked **Urgent**
while the coordinator has it. Under them are the other held items, in groups, and unread
handovers between coordinators. The count shows on the header's jump button.

### Machines

The right column's **Machines** card has a line for each machine on every
coordinator: its memory and processor use, **Busy** when it takes nothing new,
what's short when it's stressed, **Off** when its worker isn't connected, and
**Connected** before it has a reading. One held back says why instead: **Full
screen**, **On battery**, **Low disk**, or **No reading** when its load stopped
arriving, which the popover and Settings say too, without the old meters.
Stressed machines come first, then busy and held ones, calm and off, each by
name. While agents wait for a machine, a line at the foot of the card says how
many. Press the card for each machine's reason, meters, load, agents and runs,
and its System Bridge; a calm machine someone is at is marked **In use**, as
its limits are lower.

A waiting agent shows in the left column as **waiting for a machine**. It isn't
counted as a worker, and names no machine until one is given to it. Then it
shows as **starting on** that machine while the machine makes it, and counts as
a worker. Its menu has
**Cancel start**, and so does its chat, which moves to the agent by itself once
it starts, under the coordinator that took it over when its own has retired.
When the machine hasn't answered after ten minutes, the agent says **no answer
after 10 minutes**, its coordinator is told once, and it no longer counts
toward that machine's limit. It's still waited for, no second one is started,
and **Cancel start** drops it.

While a machine is stressed and the right column isn't showing (on a phone, or
with the column closed), a red strip under the header names it, with a button
that opens the same popover. Nothing is pushed, toasted or put in Decisions.
[Running it](/running#machine-load) says when a machine counts as busy or
stressed.

### Activity

The **Activity** sheet has three tabs, and remembers the one you last looked at.

**Runs and checks** lists every running session, run and check, and why each is
there. Pick a coordinator to filter it, and a row to see the chain above it: what
started it and why it's still going. Checks show how fresh the last run of the
same check is. Outside work time the head of the list says runs are held for it.

The **GitHub** tab shows the selected coordinator's attention rows: what on
GitHub needs a look in its remit. The refresh button asks for a fresh read, and
nothing else does: there's no timer. Rows that ask you something are marked and
link to their item in Decisions; the tab never answers one itself. When GitHub
is unavailable it says so, with when to try again, and keeps the rows it had.

The **Log** tab is the one log, for the selected coordinator or every one, newest first. It opens
on notable rows only, and a switch shows every row. Older rows page in. A run's
row opens its raw log, which is kept for 7 days and only for runs that failed or
needed you. Coordinator talk shows who it was from and to. Opened from
Automations or a search result, the Log follows that run, automation or entry.

## The sheets

A row's own actions open as a menu on right-click, a press and hold on a touch
screen, or the ContextMenu key or Shift+F10 with the row in focus. Its **⋮**
opens the same menu; it shows on the row under the pointer or in focus, and
always on a touch screen. This covers pull request, issue and notification
rows, Shepherd's rows, Decisions' rows and cards, Work's rows and board cards,
automations, the agents' cards in a chat, the wiki changes of a review, the
rows of Runs and checks and the Log's rows. A cell in the per-machine grid opens the same menu as its
automation's row, without a **⋮**: its detail has the same actions.

An agent's card offers **Open**, **Open in new tab**, **Copy link** and what the
agent's row in the left column offers; one that has ended, only the first three
and **Copy session ID**. In a review of several wiki changes, a change that
isn't queued yet offers **Approve** and **Reject**. A row of Runs and checks
offers its detail's **Open the work** and **Open chat**, each only where it
applies, and one with neither has no menu. A Log row offers its
detail's **Open the automation**, **Open the work**, **Open the decision**,
**Open the session**, **Undo** and **Unpark**, each only where it applies.
**Undo** and **Unpark** pick the row, so how they went shows in its detail.

A pull request, issue or notification offers **Open on GitHub**, **Copy link**,
**Mark read**, **Show** or **Hide** and **Hide forever**, **Ask coordinator**
and **Add to Shepherd**, each only where it applies. A Shepherd row offers
**Review fix** when one is held, **Open on GitHub**, **Copy link**, its
**Setting** and **Hours** with the current one ticked, and **Stop**.

### Issues and PRs

The list is in one frame with its controls: a search, the **Repository** and
**Label** selects, then **Work**, **Personal** or **All** beside **PRs**,
**Issues** and **Notifications**, any number of which can be on at once. Each
scope and kind says how many items it would show, hidden ones apart, and **Clear
filters** drops the search and every choice, back to the scope the sheet opens
on. On a phone the two selects are behind **Filters**. The sheet's header has
**Refresh** with when the list was collected (left out on a phone), and
**Shepherd** with how many it looks after, which swaps the list for Shepherd's
view and back.

The list starts with what needs you across every repository: **Needs you**,
**Ready to approve** and **Needs a decision**. Everything else follows **By
repository**, each with its pull requests, issues and notifications together,
the repository with the most pressing item first. A row is its title, then one
line with what it needs, what it is, its author, age and labels, and its ⋮. A
repository's heading counts what's in it to review and has **Go through**. A
long repository shows its first rows with **Show more** under them.
Repositories with a single quiet item share one group, one where everything is
only watched starts folded unless a kind is chosen, and what Shepherd is on has
its own folded group below them, as do hidden items.

A pull request's row says what it **Closes** and an issue's what it's **Fixed
by**, and the open item has the same as a card. An issue listed with a pull
request that closes it shows under that row instead of on its own, unless the
issue needs more than the pull request does.

Opened over a coordinator's chat, its repositories come first, whole, under
**`<name>`'s repositories**, and the rest under **Everywhere else**. Whose an
item is goes by the same rule as the + menu's, an `integration:` label of a
path the coordinator holds included. General and Requests hold no repositories,
and opening the sheet any other way, or from a link, puts nothing first.

### Decisions

**Decisions** is everything waiting on you, in one list, in the server's order:
decisions, permission requests, reviews, failures, held outputs, wiki
changes, sessions nothing owned, questions from coordinators and landings.
Each item shows its summary and a recommendation. Press a choice to answer, or
write your own. The first answer stands, wherever it came from: the dashboard,
the Inbox, the CLI or a session. A second one shows the answer that already
stood. A newer item can supersede an older one, and a step that holds the same
kind of item each run supersedes the last one it held about the same subject,
so repeats don't pile up.

A permission request is asked of a coordinator first, whatever it asks: the
session's own; General for a coordinator's own; Machines for General's own;
and General for a session Upkeep doesn't know or a request it has no record
of. General is also asked when the owning coordinator can't be woken. A
coordinator allows it once when it's correct and safe, and denies it
otherwise, saying what to do instead. The words reach the agent, which carries
on with the rest of its turn. Until then it isn't yours: there's no card in
Decisions or a chat, no count, no "permission" label and no notification. The
chat it belongs to has one line, "General is answering a permission", which
shows the card, with who has it and until when, if you want to answer it now.
With no answer in 15 minutes it's denied, never passed to you: the agent is
told nobody answered, to leave that step out, carry on and tell its
coordinator. The server decides when, not the
clock of the device you're looking at.

Three kinds no coordinator can allow, however they're asked, and the server
refuses it: anything that plainly restarts, stops, updates or restores Home
Assistant, whether by a command, a tool or an MCP server; a reboot or power off
of a machine; and a comment, reply or review posted as you or the bot, a close
with a comment included, or opening or editing a pull request. Issues aren't
comments. The coordinator denies one of these, or passes it on, saying why,
when you asked for that very thing. Nothing else is passed on. The server
judges it from its own record of the request, not from the card, and a card
that disagrees with its record counts as one of the three. A pull request's
own card, with its words and diff, is your review of them and comes straight to
you.

Everything else is the coordinator's to answer: a request on your always-ask
list (one OpenCode marks as required), and one where the server only can't
tell, such as a command sent over SSH to a host held in a variable, or a
package or folder that just has Home Assistant's name in its own. No answer to
one of those lasts. A call that plainly names something harmless, such as
`light.turn_on`, is no different from any other.
So is a plain reload: one integration by its entry or entity, or one of
Home Assistant's own, such as `automation.reload`, asked by a tool or by the
bridge's command. In a shell it counts only when the whole line is one
`ha-bridge` reload, so a reload by `curl` is still one of the three. So do
restarting, `reload_all`, the Supervisor, reloading by device, area, floor or
label, and a line that does more than reload.

A request that's yours to answer says why on its card. It offers only
**Allow once** and **Deny**. From the dashboard, one of the three, one on your
list and one with no matching record take a sign-in you've said is yours, as
approving a pull request does. In the Inbox you answer it as usual. A push for
it has those two buttons only on a device whose sign-in can answer it; on any
other, tap it to open the card, which says why. A request Upkeep has no matching
record of (an older worker records none) is asked of General first, with only
**Allow once** and **Deny**.
Only a machine's worker holds a permission request, for a session on that
machine.

A coordinator's answer comes with a note for the weekly audit: whether a lasting
rule makes sense, which one and why. The third request of a kind in 7 days also
goes to the Machines coordinator, once a week for each kind.

Once it's yours, any other request offers **Allow once** and **Deny**,
and, where Upkeep can tell exactly what was asked, lasting answers, each saying
what it covers before you give it:

- **Always allow** that kind of command in this repository. A kind is the words,
  not what's behind them: `mise run check` means whatever the checkout's own
  `mise.toml` says, so anything that can change that file changes what it runs.
  Writing or moving a note has no kind, as its path can be any repository's
  notes. Changing a file never has a lasting answer, as the file's name isn't
  what gets written.
- **Always allow only** this exact command or call in this repository, from the
  same folder of it: nothing longer and nothing different.
- With no repository, such as in a scratch folder, **Always allow only** this
  exact command or call in this folder, on that machine. The folder is named
  under the label. A folder that's thrown away makes it worth little.
- **Always allow** the kind in every repository of the work, when it spans more
  than one.
- Below **Deny**, the kind in all of the owner's repositories, or everywhere.

Where every command in a line can be named, and for a tool or a folder, two
answers end by themselves:

- **Allow every** `cat` and `grep` **from this agent until it ends**. A fresh
  session of a coordinator is another agent.
- Below **Deny**, the same **on this work until it's done**, for any agent on it.

A command is named as:

- A program on a short list of ones that only read, print or render: `cat`,
  `head`, `tail`, `wc`, `ls`, `stat`, `du`, `df`, `cut`, `tr`, `grep` and `jq`
  with any options, and `file`, `diff`, `sort`, `uniq`, `rg`, `find`, `sed -n`
  and `ffprobe` only with options known to write, delete and run nothing. An
  option that isn't known, or a shortened long one, means the exact answer only.
  So does every other program, `ffmpeg` among them, and a program given by path.
- The everyday `git`, `bun` and `mise` commands a saved answer names, such as
  `git commit`, without needing a repository. Never one that forces or deletes.
  Each can run what its folder's files or settings say, so they count only in
  the agent's own folder or a repository Upkeep tracks or the work names. A push
  publishes, so `git push` and `dot git commit --push` count only in a tracked or
  work-named repository, or in the agent's own folder when `origin` is your own
  repository and no fork. Elsewhere it's the exact answer only, and the card says
  why.
- The commands of a program that only read or render: `termctrl markers`,
  `show`, `video` and `list`, never `start`, `send` or keys sent with `show`.
  `video` writes over the file it's told to, so only one named as a video.
- `--help` or `--version` on its own, for a program named above, and `which` and
  `command -v`. Every such answer covers these too.

`timeout`, `nice`, `ionice`, `nohup` and `time` are looked through to the command
inside.

A tool's answer covers only a few Code Mode tools, each placed by what it does,
and a new one is refused until it's placed: cloning, forking and creating a
private repository with `gh`, cancelling a workflow run in your own repository,
and local `git` that loses nothing (`pr_checkout`, `add`, `clone`, `fetch`,
`switch`, `worktree_add`, `stash_push`, `stash_apply` and `dot git_commit`).
`add`, `switch`, `stash_push`, `stash_apply` and `dot git_commit` count only in
the agent's own folder or a tracked or work-named repository. Never a call that
forces, deletes, amends, pushes or prunes, and never a tool that merges,
publishes, releases, touches secrets, access or visibility, archives, edits or
deletes a repository, restarts or stops anything, or clicks, types or runs
something in an app or browser.

Each later request is still read afresh: it asks again when any command in it
isn't covered, or when it's yours alone.

A card with no lasting answer, or a lasting one but no **Allow for**, says why in
one line.

On the card, **Allow once** and **Deny** share one row right under the command,
which stays at the foot while it would be out of view; the lasting answers
follow, the two widest last. A row in **Decisions** and the menus keep them in
**Always allow…**. A sign-in that isn't yours can't press a lasting answer, and
the card says why. **Settings**, then **Saved answers**, lists what you've
saved by what it covers (repositories, then an owner, then everywhere, and one
folder's under that folder; those that end with an agent or a piece of work say
when), with
what each label leaves out, the whole command or call of an exact answer, when
each was given and last used, and **Remove**.

Upkeep keeps these answers itself and allows a covered request at once, with no
card, on every machine except where an answer is for one folder's. The permission log records each time one did. It
never offers one for a request that's yours alone, one from a tool that says it
always asks (`git.discard`, `git.push_with_lease`), one that would bring down Home
Assistant, one reaching into a folder that holds sign-ins, a whole home folder,
`/`, `/etc`, `/proc` or `/run`, or a call it can't read whole, and if Upkeep
can't be reached the prompt asks. It reads a command, a task, a unit, a URL or a
tool's input as words, and offers none for a word for the machine's power, a
task or script named for stopping something (`mise run restart`, `bun run
deploy`, `make down`), or a word that stops something beside one for Home
Assistant, in the request, its folder or its repository. A repository or folder
is Home Assistant's when it's in the `home-assistant` organisation or is its
config or code, not for `ha` in a card's or a tool's name. A plain Git command,
a commit's message and a pull request's title and body aren't read for these,
and Home Assistant's own tools go by what they do: changing an entity's, area's
or label's settings is fine. That refuses some harmless ones too, which only
means being asked again. Nor for a push, unless
every address `origin` pushes to is the repository the answer names and Git's
config picks neither what's pushed nor another remote. A pull has a kind only
when it names `origin`. Only you can give one,
from the dashboard (a sign-in you've said is yours) or the Inbox: a
coordinator's answer is always for once. An **everywhere** answer also goes to
the Machines coordinator, to put in the global rules. `held.standing` lists the
saved answers, and `held.removeStanding`, from the dashboard only, takes one
back. A request that
blocks a running session is urgent, so it pushes to your phone and desktops. A
request answered in OpenCode's own terminal or app shows as answered there,
with that answer. After a **Deny**, an answer that comes too late saves and
allows nothing: the Inbox says it was already answered with Deny.

Every permission request is also kept for 90 days, including one of a session
Upkeep doesn't own, which gets no card: what was asked, which part of a shell
command triggered the guard and why when reported, who asked, how it ended and
who answered, with secrets hidden. `upkeep held records` reads them. On a
shell card, the parts that asked sit above the whole command, with plain-words
reasons and no raw rule patterns.

A subagent's request gets a card like any other, which says whose subagent
asked. It's asked of the coordinator of the session the subagent works for, or
of General's where that session is a coordinator, which waits for its subagent.

An item's menu, on its row in the list or on its card (over the chat and in the
right column too), has its answers, **Review**, its links, **Send to Inbox**
and **Dismiss**, each where the card offers it. A question you type the answer
to is answered on the card.

Once an urgent item is answered, withdrawn or superseded, wherever that
happened, its notification is taken back: from the phones it was pushed to, and
the pop-up from your desktops. A take-back a restart or an unreachable push
service held up goes out when the server next starts. A desktop only gets
notifications once its worker sees a display, so a server without one gets
none. A pop-up stays until you close it on a desktop that wasn't connected when
the item was answered.

Each computer that can show pop-ups is listed under
[**Settings > Notifications**](#settings), beside your phones and browsers, where
you turn its pop-ups off or pick their groups. A new computer starts on.

#### Pull requests

An agent can hand Upkeep a pull request to open, or an edit of one, before
anything is pushed. Its card shows the change, the text and everything
**Approve** does, and Upkeep then pushes that commit and opens or edits it. It's
only approved from that card, by a [sign-in that
counts](/running#sign-ins-that-can-approve), with the boxes as you ticked them:
never from the Inbox, a shell or another list. The work's thread, or one named
after the pull request, says a card is waiting and links to it, and later what
was done. The Log names each pull request and the sign-in that approved it.

Two pull requests that link to each other use named blanks. The text writes
`{{upkeep:name}}`, and the card says which branch's pull request goes there.
Upkeep writes its `owner/repo#number` once it has opened that one from an
approved card, and changes nothing else. Until then the place is empty. It stays
empty if the other is dropped or taken back, or if the text was edited on GitHub
in the meantime, and the thread says so. While one that didn't open is only
asked again, the other's thread stays quiet, as its blank can still be filled.

**Send to Inbox** shows the message the server made for an item, without an
agent, and sends it only when you press **Send**. Replies to it route back and
answer the item. Urgent items that break others may reach the Inbox on their
own, as do the items of an automation that keeps a standing thread for each
repository. Those go to that thread, push nothing to your phone, and a line there
says when the change lands.

#### The personal and work split

Each item in Decisions is either personal or work. Work is Home Assistant's by
default and personal is everything else, and an item can be set either way.
Decisions and the **Issues and PRs** sheet both have **Personal**, **Work** and
**All**, and share one default. With **Quiet follows work time** on, they open on
**Work** in work time, and on **Personal** outside it or while you're away. With
it off, they open on **All**. A scope you pick yourself wins over the default.
Issues and PRs takes its default when the list loads or refreshes.

### Work

**Work** is the queue: one table of every piece of work, grouped by where it
stands, from the same rules Upkeep uses everywhere. In order, the groups are
**Waiting on you**, **Working**, **Waiting**, **In progress, nobody on it**,
**Queued**, **Backlog** and **Done in the last day**. The last three start
folded; search, the coordinator filter and the group buttons above the table
open what they match. Search reads a row's title, coordinator, workers, kind,
repositories and id. Each row shows what Upkeep sees (an Inbox question, your
review, a running agent, a wait for a machine) as a chip and a few words, the
coordinator and who is on it, and how long it has been there. What the agent or
you last wrote about it sits under the title, faded after a day.

Pick a row and its detail opens beside the table, or as a page of its own on a
phone. It has everything about the piece: its stages, flow options, links and
branch claims, its title and body, **Mark done**, **Park**, **Pull request**,
**Open agent** and **Ask coordinator**, and steps to the previous and next
piece. Work with an Inbox thread has **Inbox thread** too, which opens it where
you answer, once the server knows that Inbox's address. Work under **Done in the
last day** has **Put back**, which returns it to **To do** and the queue. **New
work** is at the top of the sheet. Starting work is the coordinator's, never the
dashboard's.

A row's menu (⋮, a right-click or a long press) has **Open Inbox thread**,
**Move up**, **Move to the top**, **Park (to the backlog)**, **Mark done**,
**Next stage**, **Move to stage**, **State**, **Open in Activity** and **Copy
ID**, and **Put back** on done work. Moves show at once and are put back, with a
word, if they fail. Only work still **To do** can be moved.

The right column shows one line for the coordinator, such as "2 waiting,
5 working, 19 queued", which opens the sheet filtered to it. A server too old to
have the queue says so instead of showing an empty sheet.

### Automations

**Automations** lists every automation grouped by coordinator, with its
triggers in words, `when`, coalescing, live state, last and next run, and its
source when it was imported. Imports land switched off.

- The switch turns one on or off.
- **Run by hand** queues a run through [the gate](/automations#the-gate), so an
  off automation is refused here too and the sheet shows the gate's own answer.
  One whose steps need a repository, pull request, branch or range asks for it
  first.
- **Try it** runs it with every output held, then shows what it held, the step
  that decided and whether an agent started.
- The definition view loads the wiki file, parses it in the page and shows its
  issues inline. The server confirms on save.

A row's menu has **Turn on** or **Turn off**, **Run now**, **Try it** (which
opens the detail to show what it held), **History** and **Edit**. With the
detail not showing, how **Run now** went, or why something didn't happen, shows
in a toast.

### Settings

**Settings** is every time and rule as a setting, with these sections:

- **Times and rules**, the settings in [Running it](/running#settings).
- **Models**, the model for each role.
- **Saved answers**: the lasting answers to permission requests, each with
  **Remove**.
- **Tokens and pairing**: issue a token (its secret shows once), and **Start
  pairing** a phone or machine.
- **Machines**, a card for each machine: its load, the agents and runs on it,
  free disk, power, what it takes, its version, a pending restart, its System
  Bridge and **Rename**. An off machine says when it was last seen. Below the
  cards are the limits for busy and stressed, the lower ones while a machine is
  in use and the least free disk, with **Use defaults**.
- **Backups**, and **Notifications**: the phones and browsers that subscribed,
  and each computer that can show pop-ups, with their groups. **Unsubscribe**
  removes a device. A computer's **Pop-ups** switch turns them all off, and it
  says when the computer isn't connected; the choice counts when it's back.
  Live updates only go to phones and browsers.
- **Coordinators**: each one's description, remit and the machines its workers
  use, in order. A remit change shows where a sample routes now and after, and
  warns of a clash before saving.

### The command menu

The jump button's menu asks the wiki, the work, the sessions and the log at
once, each group showing as its answer arrives, and matches coordinators by
name. A result opens where it lives: a wiki page in its own sheet, work in
Work, a session in the chat, a log row in the Log. Ended agents show once you've
typed two characters, marked **ended** and below the live ones. Pages also open
from links and the knowledge lists. **Machines** opens its section of Settings.

### Sharing to the dashboard

What's shared from another app opens a picker of the coordinators, with General
picked. It shows the text, or the files' names and sizes. One press on a row puts
what was shared in that coordinator's box, after anything already there, and opens
its chat, closing whatever sheet was open. Nothing is sent until you press
**Send**. Cancel drops it.

The [Android app](/android) takes links, text, pictures and files, one or
several at once, within the limits on [Attached files](#attached-files). A file
that goes past one, or can't be read, is named above the box, and the rest still
arrive. An installed dashboard in a browser takes only links and text.

The Android app also lists each coordinator in the share sheet's own row, in the
same order, once the dashboard has been opened. Picking one there skips the
picker.

## Just ask

Just ask is the simple page: a thread, and a box to ask for something in your
own words, with **+** for photos and files and **Send**, which takes speech in
the app as
[the composer](#the-composer) does. Everyone who signs in has it.

For someone who only needs to ask for something, such as others at home, a
`light` token makes it the only page: the same address, and the same
[Android app](/android), draws their name, **Start from scratch**, the theme and
sign out, their own thread and the box. It has no columns, sheets, model picker,
Stop or Steer, the server refuses the token anything else, and their phone
doesn't download the dashboard. Nothing on it says Upkeep: a reply is just
**Reply**, on the page and in its push. In the Android app, a long press on the
icon has one shortcut, **Just ask**, though the app's own name and icon are the
same for everyone.

With any other token it sits beside the dashboard. **Just ask** in the header,
or in the command menu, opens it in a sheet over the page, with
**Start from scratch** in the sheet's header. A long press on the app's icon has
a **Just ask** shortcut too, which opens `?view=simple`: on a phone a page of
its own, with **Dashboard** to go back, and on a wider screen the same sheet.
What's shared from another app while the page of its own shows goes into its
box, unless it was shared to a coordinator, which opens that chat.

A message on its way shows in the thread with a dashed outline, and they go one
at a time, in the order written; one still waiting can be edited or cancelled.
One that fails stays there with what went wrong, **Retry** and **Edit**, which
puts it back in the box. It's still there after closing the page, though its
files aren't. Scrolled up, **Jump to latest** goes back to the newest message.
**Sign out** forgets whatever either chat had kept on the device: drafts,
history and messages that hadn't gone.

Photos and files go with a request, as [Attached files](#attached-files) says.
They go to the coordinator with the request. The thread shows pictures (PNG, JPEG, WebP
and GIF) you send as thumbnails, videos (MP4, WebM and QuickTime) as players,
and anything else as its name and size, which saves it.

A reply can carry files too. `upkeep_requests_reply`, and `upkeep requests
reply`, take `files`: paths on the machine the coordinator runs on, each a
regular file that can be read, within the same sizes, and nothing that may hold
secrets: a `.env`, key or certificate, a file that starts with a private key, a
password file such as `.netrc` or `auth.json`, or anything in `.ssh`, `.gnupg`,
`.aws`, `.kube`, `.password-store` or Upkeep's own config and state folders.
They're uploaded and sent with the reply or not at all, and `text` may then be
empty. Pictures in a reply show large under its words, whole and never cropped.
Pressing a picture, yours or a reply's, opens it full size, where you can zoom,
step through that message's pictures and save one.

A video, yours or a reply's, plays where it is, in the chat and in **Just ask**.
Nothing of it is fetched until you press play, and **Save** saves it without
playing it. Both go through an address made for that one file, which runs out
after 15 minutes; a video that's still playing asks for another and carries on.
One your browser can't play, H.265 in many, says so and can still be saved.

A reply's words are Markdown, and can hold a colored box (`:::success`,
`:::warning`, `:::danger` or `:::info`, with a title if it needs one, closed by
`:::`) and a fold (`<details>` with a `<summary>`, closed by `</details>` on a
line of its own).

A file's type comes from its first bytes, never from what an upload claimed.
Pictures and videos (MP4, WebM and QuickTime) are served as what they are, and
everything else, SVG and HTML included, only downloads. A file is served in
byte ranges, so a video plays and skips without being fetched whole.

`<video>` sends no token, so a page asks for a signed address first:
`POST /api/requests/files/<id>/link`, with its token, answers
`{ "url", "download", "expiresAt" }`. `url` is a path on the server that opens that one
file without a token until `expiresAt`, 15 minutes on, and `download` is one
that saves it instead of showing it. Each use checks again
that the token still exists and may still open the file. An address that has run
out, or that a restart of the server ended, is refused with a 401: ask for a new
one, and to carry on mid-play set it as the `src`, restore `currentTime` once
the metadata is loaded and play again.

A file on a message opens for whoever asked and for your own full tokens (your
pages, coordinators and the workers that fetch it for a session). Anyone else
gets the same "not found" as for a file that doesn't exist, and so does a light
token for the files of messages it cleared with **Start from scratch**.

For a light user, what's shared to it (links, text, pictures and files) goes into
the box, unsent, with no picker, and the share sheet lists only the app itself.

While the box is empty, **Ideas** stands where **Send** was. It opens one sheet:
up to four next replies offered with the latest answer, when nothing has
been said since, then a few starters such as **Something isn't working**, each
with choices of its own. A pick puts its words in the box to send or change, and
never sends them. While those replies haven't been looked at, the button reads
how many there are, such as **3 suggestions**. A light user's starters are about
the house; yours add notes and the server.

**Start from scratch**, once confirmed, takes the earlier messages off every
page of that thread. They stay stored. The next request starts a new
conversation: the coordinator is told nothing asked before counts, still knows the
system, and asks what's meant when a request is vague. It clears Just ask only,
never a coordinator's chat.

A request is kept in its thread and wakes a coordinator with it, along with the last
10 messages since the latest start from scratch, quoted. The answer comes back
in the thread and as a push to the phones of whoever asked.

Every request, yours included, goes to the coordinator **Settings** picks,
General when none is. With one other than General picked, nobody waits behind
General's other work.

A light user has a thread of their own. For their requests, and the speakers',
the coordinator looks, does everyday fixes, holds any change to code, config or
a Home Assistant automation for you, and tells you only what needs you in the
Inbox thread "Requests from home". They hear that a request is sent, being
worked on and ready, never that you check or approve it. Their answer is also
announced on the speakers **Settings** names, when their Home Assistant person is
home between 08:00 and 21:00. A light phone never gets your own notifications.

Speakers and phone notifications get a reply in plain words: no Markdown
symbols, addresses, tables, code or folded detail, a link as its label, and a
reply that's only a picture or a video says so. The coordinator can give
`spoken`, a short version to use instead, which is cleaned the same way. A
speaker's announcement gets longer to be said the longer it is, up to two
minutes, and one still going then counts as announced.

Yours is one thread, shared by every device you sign in on with a full token.
What you write there is from you, and the coordinator treats it as it would in
its chat, holds nothing on its account and posts nothing to "Requests from
home". It answers in normal technical detail, not simplified. Its reply is never
announced, and its push opens Just ask.

**Settings**, then **Times and rules**, holds **Requests from home**: who
answers them, your name, your Home Assistant person and the speakers. Your
messages on Just ask are known by your name. With your person set, the
coordinator can also tell whether you're home. To set a light
user up, see [Tokens and pairing](/running#tokens-and-pairing). **Give full
access** beside a light token in **Tokens and pairing** turns it into a
`dashboard` token, and **Make light** turns it back; the page follows on its
next load.

### Home speakers

Home Assistant's speakers ask the same way, over
[two plain HTTP routes](/running#what-it-serves) with one light token of their
own, paired like a phone, with no person. Each request says which speaker it
was spoken to, the room and the Assist conversation. The coordinator is told the room
and who's home, is given only that conversation, and treats whoever spoke as a
light user, since a speaker can't say who it was. The speaker that asked says
the answer itself. An answer that comes more than 10 minutes after the request
is announced on that speaker, from 08:00 to 21:00, and on no other.
