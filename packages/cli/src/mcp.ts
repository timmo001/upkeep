/**
 * The MCP server: the CLI's operations as tools on stdio, built from the same
 * `Jobs` service and server client so an agent sees what a person does.
 */
import { BunStdio } from "@effect/platform-bun";
import { Api, Client, Domain, Reports } from "@upkeep/api";
import { version } from "@upkeep/server";
import { Remote, Workers } from "@upkeep/worker";
import { Config, Duration, Effect, Layer, Option, Schema } from "effect";
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai";
import { adminClientFromEnv } from "./clients";
import { Job, Jobs, JobsError } from "./jobs/Jobs";
import * as Shepherd from "./shepherd";

/** Why a tool that talks to the server failed. */
export class UpkeepError extends Schema.TaggedError<UpkeepError>()(
  "UpkeepError",
  { message: Schema.String },
) {}

/** The worker and session a run's agent worked in, to change its schedules there. */
export const runSession = Effect.fn("runSession")(function* (run: string) {
  const client = yield* Client;
  const found = yield* client.runs.schedules({ params: { id: run } });

  if (found.worker === null || found.session === null) {
    return yield* Effect.fail(
      new UpkeepError({
        message: `Run ${run} had no agent session, so it has no schedules`,
      }),
    );
  }

  return { worker: found.worker, session: found.session };
});

// Failures go back to the client as the tool's result, so an agent can read
// them and carry on.
const Status = Tool.make("status", {
  description:
    "Upkeep's one status from the server in $UPKEEP_SERVER: its health, what needs you with the dashboard page for each, the parked jobs and the live workers",
  success: Domain.Status,
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const JobsTool = Tool.make("jobs", {
  description: "List the jobs upkeep runs",
  success: Schema.Struct({ jobs: Schema.Array(Job) }),
  failure: JobsError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const Runs = Tool.make("runs", {
  description:
    "List runs on the server in $UPKEEP_SERVER, newest first, optionally of one job or in one state, or with open only the failures nothing has settled yet",
  parameters: Schema.Struct({
    job: Schema.optionalKey(Domain.JobId),
    state: Schema.optionalKey(Domain.RunState),
    open: Schema.optionalKey(Schema.Boolean),
    limit: Schema.optionalKey(Schema.Int),
  }),
  success: Schema.Struct({ runs: Schema.Array(Domain.Run) }),
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const Log = Tool.make("log", {
  description: `A run's log, from after line \`after\` when it's given, up to ${Api.maxLogLines} lines at a time`,
  parameters: Schema.Struct({
    run: Schema.String,
    after: Schema.optionalKey(Schema.Int),
  }),
  success: Schema.Struct({
    run: Domain.Run,
    lines: Schema.Array(Domain.LogLine),
  }),
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const Run = Tool.make("run", {
  description:
    'Queue a run of a job on the server. A run of the same job and release that\'s still waiting is returned instead of a second one. Give repo to work on only that tracked repository; a waiting run for it or for every repository is returned instead. For `assist`, give url (an issue or pull request) and ask (what to find out or write), and optionally agent (one of the worker\'s assist.agents by name, what it\'s for or its model) and evidence, in which case ask may be left out: for a pull request "screenshots" for before and after screenshots of what it changes and "tests" to run its checks, for an issue "details" to find its duplicates and ask only for what it\'s missing, "reproduce" to try its steps in a VM and "triage" to bring in what triage has seen of the same failure, with machine names hidden. hold: true makes it wait for approval even on the person\'s own issues and pull requests, where the bot may post straight away: an agent in a VM of its own drafts a comment, held for the person\'s approval in the Inbox before timmo001-bot posts it, and an assist already queued or running for the URL is returned instead. For `wiki-survey`, give repo and optionally instructions, a head start such as what changed or where to begin; the survey still reads the whole repository around it.',
  parameters: Schema.Struct({
    job: Domain.JobId,
    release: Schema.optionalKey(Domain.Release),
    repo: Schema.optionalKey(Domain.RepoName),
    url: Schema.optionalKey(Schema.String),
    ask: Schema.optionalKey(Schema.String),
    evidence: Schema.optionalKey(Schema.Array(Domain.AssistEvidence)),
    hold: Schema.optionalKey(Schema.Boolean),
    agent: Schema.optionalKey(Schema.String),
    instructions: Schema.optionalKey(Schema.String),
  }),
  success: Domain.Run,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const Cancel = Tool.make("cancel", {
  description:
    "Cancel a run on the server. A queued run is dropped; a running one is marked cancelled and its worker stops it shortly.",
  parameters: Schema.Struct({ run: Schema.String }),
  success: Api.Cancelled,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false);

const Retry = Tool.make("retry", {
  description:
    "Run a finished run again: its job for the same release, or for a heal, the same heal, even when the job is parked. The old run is dismissed. Returns the new run.",
  parameters: Schema.Struct({ run: Schema.String }),
  success: Domain.Run,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const Dismiss = Tool.make("dismiss", {
  description:
    "Clear what a run left for a person: it stops needing attention and its Needs you item is settled",
  parameters: Schema.Struct({ run: Schema.String }),
  success: Domain.Run,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const Unpark = Tool.make("unpark", {
  description:
    "Let a parked job be queued again by its schedule, releases and heals",
  parameters: Schema.Struct({ job: Domain.JobId }),
  success: Schema.Struct({ job: Domain.JobId }),
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const Pause = Tool.make("pause", {
  description:
    "Turn a job off without stopping the server or worker: nothing queues it by schedule, release or heal until it's resumed, though it can still be run by hand. Give reason, why it's paused, which shows on the job in the dashboard. Pause heal to stop every heal.",
  parameters: Schema.Struct({
    job: Domain.JobId,
    reason: Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
  }),
  success: Schema.Struct({ job: Domain.JobId }),
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const Resume = Tool.make("resume", {
  description: "Turn a paused job back on",
  parameters: Schema.Struct({ job: Domain.JobId }),
  success: Schema.Struct({ job: Domain.JobId }),
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const Repos = Tool.make("repos", {
  description:
    "List the repositories the server tracks and the jobs each is opted into. A job that works on repositories leaves every other one alone.",
  success: Schema.Struct({ repos: Schema.Array(Domain.TrackedRepo) }),
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const Track = Tool.make("track", {
  description:
    "Track a repository, or change the jobs it's opted into. Without jobs it's opted into every job that works on repositories.",
  parameters: Schema.Struct({
    repo: Domain.RepoName,
    jobs: Schema.optionalKey(Schema.Array(Domain.JobId)),
  }),
  success: Domain.TrackedRepo,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const Rename = Tool.make("rename", {
  description:
    "Set the name a repository shows by in the dashboard, over its README title and any name a worker gives it. Leave name out to clear it.",
  parameters: Schema.Struct({
    repo: Domain.RepoName,
    name: Schema.optionalKey(Schema.String),
  }),
  success: Domain.TrackedRepo,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const Untrack = Tool.make("untrack", {
  description: "Stop tracking a repository, so no job works on it",
  parameters: Schema.Struct({ repo: Domain.RepoName }),
  success: Schema.Struct({ repo: Domain.RepoName }),
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false);

const Activity = Tool.make("activity", {
  description:
    "What happened lately on the server: how runs ended, the commits they pushed, newest first, and the runs that need a person. `hours` defaults to 24.",
  parameters: Schema.Struct({ hours: Schema.optionalKey(Schema.Finite) }),
  success: Domain.Activity,
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const Schedules = Tool.make("schedules", {
  description:
    "The OpenCode schedules on the agent's session a run worked in, such as a heal's, and the worker that session is on. Both are null when the run had no agent.",
  parameters: Schema.Struct({ run: Schema.String }),
  success: Domain.RunSchedules,
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const Schedule = Tool.make("schedule", {
  description:
    "Pause, resume or delete a schedule on the agent's session a run worked in. It's done on the session's worker by a command run, which is returned.",
  parameters: Schema.Struct({
    run: Schema.String,
    schedule: Schema.String,
    action: Schema.Literals(["pause", "resume", "delete"]),
  }),
  success: Domain.Run,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true);

const ScheduleAdd = Tool.make("schedule_add", {
  description:
    'Schedule a prompt in the agent\'s session a run worked in, on the session\'s worker by a command run, which is returned. `when` is as OpenCode takes it: `{ "in": "2 hours" }`, `{ "at": "2026-11-16T09:00" }`, `{ "every": "30 minutes" }` or `{ "cron": "0 9 * * *" }`. With `condition`, a shell command, it only wakes once that passes.',
  parameters: Schema.Struct({
    run: Schema.String,
    when: Domain.ScheduleWhen,
    prompt: Schema.String,
    name: Schema.optionalKey(Schema.String),
    condition: Schema.optionalKey(Schema.String),
  }),
  success: Domain.Run,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const Notes = Tool.make("notes", {
  description:
    "The standing notes agents read, each scoped to a repository (owner/name), `upkeep` for Upkeep itself, `attention` for the attention agent or `coordinator` for the coordinator agent's own records. `run` is the agent run that wrote it, or null for the person; `stale` is an agent saying it may be out of date, which asks the person to keep or drop it. One past `expiresAt` is kept but no agent reads it. `scope` narrows the list to one.",
  parameters: Schema.Struct({ scope: Schema.optionalKey(Schema.String) }),
  success: Schema.Struct({ notes: Schema.Array(Domain.Note) }),
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const NoteAdd = Tool.make("note_add", {
  description:
    "Keep a note for the agents working on a repository (scope owner/name), on Upkeep (upkeep), the attention agent (attention) or the coordinator agent's own records (coordinator), such as what its checks need first. `expiresAt`, in milliseconds, is when agents stop reading it.",
  parameters: Schema.Struct({
    scope: Domain.NoteScope,
    text: Schema.String,
    expiresAt: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  }),
  success: Domain.Note,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const NoteEdit = Tool.make("note_edit", {
  description:
    "Change a note's text or expiry (null for never), which also clears an out-of-date flag",
  parameters: Schema.Struct({
    note: Schema.String,
    text: Schema.optionalKey(Schema.String),
    expiresAt: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  }),
  success: Domain.Note,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const NoteDelete = Tool.make("note_delete", {
  description: "Delete a note, so no agent reads it",
  parameters: Schema.Struct({ note: Schema.String }),
  success: Schema.Struct({ note: Schema.String }),
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false);

const NoteStale = Tool.make("note_stale", {
  description:
    "Flag a note as out of date, and why, which asks the person whether to drop it. Agents keep reading it, with why, until they do.",
  parameters: Schema.Struct({ note: Schema.String, reason: Schema.String }),
  success: Domain.Note,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const NoteKeep = Tool.make("note_keep", {
  description: "Keep a note flagged as out of date, clearing the flag",
  parameters: Schema.Struct({ note: Schema.String }),
  success: Domain.Note,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const taskLinks =
  "Each link has a `kind` and a `ref`: `thread` a Plannotator Inbox thread id, `session` an OpenCode session id, `pane` an hc terminal's address such as `t7`, `issue` or `pull` an issue or pull request as owner/repo#123 or its URL, and `run` an Upkeep run id. `machine` is the machine a session or pane is on, as hc's machines name it ignoring case, left out for this machine.";

const Tasks = Tool.make("tasks", {
  description: `The coordinator's tasks: each piece of work handed to the coordinator agent, its \`state\` (working, needs-you, done or failed), a one-line \`summary\` of where it stands and its \`links\` to what belongs to it. Only the open ones, newest updated first, unless \`all\`. ${taskLinks}`,
  parameters: Schema.Struct({ all: Schema.optionalKey(Schema.Boolean) }),
  success: Schema.Struct({ tasks: Schema.Array(Domain.Task) }),
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const TaskTool = Tool.make("task", {
  description: "One of the coordinator's tasks by its id, with its links",
  parameters: Schema.Struct({ task: Schema.String }),
  success: Domain.Task,
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const TaskAdd = Tool.make("task_add", {
  description: `Start a task for a piece of work handed to the coordinator, so the person can follow it: a short \`title\`, its \`state\` (working unless given), an optional one-line \`summary\` and any \`links\` it already has. ${taskLinks}`,
  parameters: Api.TaskAdd,
  success: Domain.Task,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const TaskEdit = Tool.make("task_edit", {
  description:
    "Change a task's title, state or one-line summary as the work moves: `needs-you` when it waits on the person, `done` or `failed` when it ends, which marks when it ended, and back to `working` when it starts again. A null summary clears it.",
  parameters: Schema.Struct({ task: Schema.String, ...Api.TaskEdit.fields }),
  success: Domain.Task,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const TaskLink = Tool.make("task_link", {
  description: `Link something that belongs to a task, such as the Inbox thread it's discussed in, the session or pane working on it, or the pull request it opened. Linking the same kind and ref again only changes its machine. To make a session or pane you didn't start your worker, use \`worker_take\`, not this, which only records the link. ${taskLinks}`,
  parameters: Schema.Struct({
    task: Schema.String,
    ...Api.TaskLinkInput.fields,
  }),
  success: Domain.Task,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const TaskUnlink = Tool.make("task_unlink", {
  description:
    "Take a link off a task by its kind and ref, such as a pane that's closed",
  parameters: Schema.Struct({
    task: Schema.String,
    kind: Domain.TaskLinkKind,
    ref: Schema.String,
  }),
  success: Domain.Task,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const TaskDelete = Tool.make("task_delete", {
  description:
    "Delete a task and its links. A finished task is kept as done or failed instead; delete only one started by mistake.",
  parameters: Schema.Struct({ task: Schema.String }),
  success: Schema.Struct({ task: Schema.String }),
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false);

const workerAbout =
  "A worker is an agent session the coordinator starts for part of a task, or takes on with `worker_take`: headless on an OpenCode service, which only OpenCode can do, on this machine or another machine running Upkeep, or in an hc terminal, as opencode, pi, claude or codex, on this machine or one of the machines hc has added. A worker is found by `session`, a headless one's OpenCode session id, or by `pane`, its terminal's address (such as `t7`) or name, with `machine` for one on another machine: the machine its start or take named. A headless one whose machine isn't connected is `unreachable`, not gone.";

const targetFields = {
  session: Schema.optionalKey(Schema.String),
  pane: Schema.optionalKey(Schema.String),
  machine: Schema.optionalKey(Schema.String),
};

const WorkerStart = Tool.make("worker_start", {
  description: `Start a worker on part of a task and send it its prompt, returning once the prompt is queued or typed, not when the worker finishes. Give exactly one of \`repo\`, owner/name, to work in a new worktree of the machine's own checkout on \`branch\` (upkeep/worker-<id> by default) from the default branch, or \`directory\`, an absolute path on that machine to work in as it is. Headless unless \`pane\` is true; only \`kind\` opencode runs headless, where \`model\` (provider/model) and \`variant\` pick its model. A worker starts on the first machine in your session's machine order that's online (set when the session was made), or on \`machine\` when you give it; when none of them is online nothing starts and the call says so. A pane worker goes to the first of them whose Upkeep can make its worktree, skipping any that can't, and opens in an hc terminal there; one given \`machine\` opens in an hc terminal on that machine as asked, where it needs \`directory\`, a checkout's path there, unless that machine runs Upkeep to make the worktree. The result's \`machine\` says where it landed, null for this machine. \`args\` go to a pane agent's command, \`title\` names its session. Always give \`task\`, the id of the task it works on: once it starts, its session (or its pane) with its machine and your own session are linked to that task, so it shows under you on the dashboard and its updates and the task's Inbox replies wake you, not another coordinator. When your session isn't known, only the worker is linked and \`note\` says so; when linking fails, the worker still runs and \`note\` says why. ${workerAbout}`,
  parameters: Schema.Struct({
    ...Workers.StartInput.fields,
    task: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({
    ...Workers.Worker.fields,
    note: Schema.optionalKey(Schema.String),
  }),
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const WorkersTool = Tool.make("workers", {
  description: `The workers Upkeep started and those taken on, those sessions and panes linked to an open task, with each one's \`state\`: working, blocked on a question or permission, idle or done waiting for a prompt, unknown, unreachable while its machine isn't connected, or gone. Headless ones and those in panes on this machine, and the headless ones and those in panes on each of \`machines\` and on every machine an open task links a session on; a machine that couldn't be asked either way is in \`unreachable\` with why. ${workerAbout}`,
  parameters: Schema.Struct({
    machines: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  success: Schema.Struct({
    workers: Schema.Array(Workers.Worker),
    unreachable: Schema.Array(
      Schema.Struct({
        machine: Schema.NullOr(Schema.String),
        reason: Schema.String,
      }),
    ),
  }),
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const WorkerTool = Tool.make("worker", {
  description: `One worker and its state: working, blocked on a question or permission, idle or done waiting for a prompt, unknown, or gone once it's stopped or closed. ${workerAbout}`,
  parameters: Schema.Struct(targetFields),
  success: Workers.Worker,
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const WorkerRead = Tool.make("worker_read", {
  description: `What a worker said: a headless one's last reply, or the last \`lines\` lines of a pane (40 by default), with its state. ${workerAbout}`,
  parameters: Schema.Struct({
    ...targetFields,
    lines: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  }),
  success: Schema.Struct({ worker: Workers.Worker, text: Schema.String }),
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const WorkerSend = Tool.make("worker_send", {
  description: `Send a worker another prompt, returning once it's queued or typed. A headless worker takes it after its current turn; a pane worker blocked on a question refuses it until that's answered. ${workerAbout}`,
  parameters: Schema.Struct({
    ...targetFields,
    text: Schema.String.check(Schema.isMinLength(1)),
  }),
  success: Workers.Worker,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const WorkerTake = Tool.make("worker_take", {
  description: `Take on a session you didn't start, so it becomes your worker under a task: an OpenCode session by \`session\`, or a Claude Code, Pi, Codex or OpenCode agent in an hc terminal by \`pane\`, each with \`machine\` when it's not on the server's machine. It returns a \`catchUp\` of its history in compact form: what it is, the person's latest requests, what it last said and did, and what it waits on. Read that instead of the whole session, then \`worker_read\` for more. From then on \`workers\`, \`worker\`, \`worker_read\`, \`worker_send\` and \`worker_stop\` treat it as one of your workers, and its updates wake you. Your own session is linked to \`task\`, which must be open, as the newest link, so you own the worker's updates. When another coordinator already followed it, it moves over to you, and that coordinator is told which one has it now; \`movedFrom\` lists the tasks it left. A coordinator's own session is refused, since a coordinator is never a worker. To let go of one, \`task_unlink\` it from its task. A pane agent can be shown, read, typed into and taken on, but not moved between machines. ${workerAbout}`,
  parameters: Schema.Struct({ task: Schema.String, ...targetFields }),
  success: Schema.Struct({
    ...Api.TaskTaken.fields,
    note: Schema.optionalKey(Schema.String),
  }),
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const WorkerFocus = Tool.make("worker_focus", {
  description: `Bring a worker to the front in the Herdr window: a pane worker's terminal is shown with \`herdr-app do agent.focus --terminal <t7>\` (\`<machine>/t7\` when remote), and a headless worker is shown where a terminal already runs its session, or gets a new Herdr space running \`opencode --session <id>\` on its own machine through hc, as the dashboard opens a session there. ${workerAbout}`,
  parameters: Schema.Struct(targetFields),
  success: Workers.Worker,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const WorkerStop = Tool.make("worker_stop", {
  description: `Stop a worker: a headless one is interrupted and archived, a pane one has its pane and workspace closed. Only workers Upkeep started or took on can be stopped; a taken-on pane agent's workspace is closed like any other. With \`removeWorktree\`, the worktree it was started in goes too, unless it has changes that aren't committed or commits that aren't pushed: then it's kept and \`note\` says why. ${workerAbout}`,
  parameters: Schema.Struct({
    ...targetFields,
    removeWorktree: Schema.optionalKey(Schema.Boolean),
  }),
  success: Workers.StopResult,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true);

const OpencodeRestart = Tool.make("opencode_restart", {
  description:
    "Restart this machine's OpenCode service safely. A restart stops every running session's tools, so this waits until no session but yours is running a turn (checked every `pollSeconds`, 5 by default), up to `timeoutSeconds` (600 by default, at most 3600), then schedules the restart a few seconds after returning, so your own turn ends first. On timeout nothing restarts: `restarted` is false and `stillRunning` lists the sessions, so say so in the task's thread and try again later. Use it only when `opencode reload` isn't enough. Afterwards the worker nudges the sessions it cut off; check every open task's workers.",
  parameters: Schema.Struct({
    timeoutSeconds: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3600 })),
    ),
    pollSeconds: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 60 })),
    ),
  }),
  success: Workers.RestartResult,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false);

const swarmAbout =
  "A swarm is the workers started for a task together, found by the session and pane links on the task that work in a worktree Upkeep made for a worker. It runs several workers, never agents talking to each other: you compare or merge what they did.";

const SwarmStart = Tool.make("swarm_start", {
  description: `Start several workers for a task at once, each in a worktree of its own, and link them and your own session to it, so their updates and the task's Inbox replies wake you, not another coordinator. Each part follows your session's machine order as worker_start's do: headless ones on the first machine that's online, pane ones on the first that can make their worktree; when none is online, nothing starts. Either split it: \`parts\`, two or more independent pieces, each with its \`title\`, \`prompt\`, \`repo\` and optionally \`model\`, \`variant\`, \`kind\` and \`pane\`. Or run the same task to compare: \`prompt\` and \`repo\` run \`runs\` times (2 to 5; "x3" is 3), each on its entry of \`models\` (provider/model and optional variant) when given, otherwise on the default model. Compare runs are told not to push or merge, so you can read them with \`swarm\` and choose. A part that fails to start is in \`failed\`; the others still run. ${swarmAbout}`,
  parameters: Schema.Struct({
    task: Schema.String,
    ...Workers.SwarmInput.fields,
  }),
  success: Schema.Struct({
    workers: Schema.Array(Workers.Worker),
    failed: Schema.Array(
      Schema.Struct({ title: Schema.String, message: Schema.String }),
    ),
  }),
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const SwarmTool = Tool.make("swarm", {
  description: `Compare a task's swarm: for each worker its state, last reply, branch, uncommitted changes, unpushed commits and diff stat. ${swarmAbout}`,
  parameters: Schema.Struct({ task: Schema.String }),
  success: Schema.Struct({ workers: Schema.Array(Workers.Inspection) }),
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const SwarmStop = Tool.make("swarm_stop", {
  description: `Clean up a task's swarm: stop every worker in it except those in \`keep\` (their \`session\` or \`pane\`, such as the winner of a compare), and remove their worktrees, unless one has changes that aren't committed or commits that aren't pushed: then it's kept and its \`note\` says why. Compare runs commit without pushing, so once you've chosen, \`discard\` removes the losers' worktrees with that work in them. ${swarmAbout}`,
  parameters: Schema.Struct({
    task: Schema.String,
    keep: Schema.optionalKey(Schema.Array(Schema.String)),
    discard: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({
    stopped: Schema.Array(Workers.StopResult),
    kept: Schema.Array(Workers.Worker),
  }),
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true);

const WikiAdd = Tool.make("wiki_add", {
  description:
    "Send what lasting you learned about a repository's code or an outside source, such as a library, platform, spec, design system, tool or device, a change in one, a quirk, the answer to a page's [!TODO] gap, or a decision made on one, for Upkeep's wiki job to file into the wiki. Send everything from one piece of work in one call, one finding per entry: entries sent together are filed together by one run, which sees them side by side. Each entry is in plain words, with the links you learned it from and the repositories (owner/name) it touches. `about` names the source, such as `WCAG 2.2`, or the repository, such as `timmo001/upkeep`. `instructions` optionally gives the filing agent a head start, such as where in the code to look; it still gathers the related details around it. The filing agent reads the code of the tracked repositories they name. Facts and decisions only: never how agents should work, which belongs in skills and AGENTS.md.",
  parameters: Schema.Struct({
    entries: Schema.Array(
      Schema.Struct({
        about: Schema.String,
        text: Schema.String,
        links: Schema.optionalKey(Schema.Array(Schema.String)),
        repos: Schema.optionalKey(Schema.Array(Schema.String)),
        instructions: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
  success: Schema.Struct({ entries: Schema.Array(Domain.WikiEntry) }),
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const WikiEntries = Tool.make("wiki_entries", {
  description:
    "The latest entries sent for the wiki, newest first: `queued` until a wiki run takes it, `filing`, then `filed` with the commit it landed in (null when the wiki already said it), or `failed` with why in `note`.",
  success: Schema.Struct({ entries: Schema.Array(Domain.WikiEntry) }),
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const WikiSearch = Tool.make("wiki_search", {
  description:
    "Search the wiki of what's known about each repository (its layout, architecture, conventions, tooling and quirks) and the outside sources it uses (libraries, platforms, specs, design systems, tools, devices), and the decisions on them: by words, the pages matching every word, or with `meaning`, the pages closest to what the query means, through QMD, for a question in plain words. Best first, with the words around each match. Read one in full with wiki_page. Search here before researching a repository or an outside source yourself.",
  parameters: Schema.Struct({
    query: Schema.String,
    meaning: Schema.optionalKey(Schema.Boolean),
  }),
  success: Schema.Struct({ pages: Schema.Array(Domain.WikiHit) }),
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const WikiPageTool = Tool.make("wiki_page", {
  description:
    "Read one wiki page in full by its path, such as `sources/wcag-2-2`, `repos/owner/name`, a topic page under one such as `repos/owner/name/architecture`, or `index`.",
  parameters: Schema.Struct({ path: Schema.String }),
  success: Domain.WikiPage,
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const ReportsTool = Tool.make("reports", {
  description:
    "List every report configured in Upkeep (structured scanners and agent reports) with its schedule, latest headline, run count and any active run",
  success: Schema.Struct({
    reports: Schema.Array(Reports.ReportOverview),
  }),
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const ReportGet = Tool.make("report_get", {
  description:
    "Read one configured report's definition, its latest saved entry (or a specific past `entry` by ID), and its run history",
  parameters: Schema.Struct({
    id: Reports.ReportId,
    entry: Schema.optionalKey(Schema.String),
  }),
  success: Reports.ReportDetail,
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const ReportAdd = Tool.make("report_add", {
  description:
    "Create a new report configured directly in Upkeep: either an `agent` report (`prompt`, optional `repos` and `model`) or a `structured` scanner report (`sections` of type `code`, `dependencies`, `github` or `checks`, optional `summary`). Set `schedule` to a 5-field cron expression or null for manual runs. Inbox posting is on by default so finished runs appear on `/reports/<id>` and link from the Inbox.",
  parameters: Reports.ReportCreate,
  success: Reports.ReportDefinition,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const ReportEdit = Tool.make("report_edit", {
  description:
    "Update an existing Upkeep report's title, description, kind, schedule (5-field cron or null), enabled flag, Inbox target, agent prompt/repos/model or structured sections",
  parameters: Schema.Struct({
    id: Reports.ReportId,
    ...Reports.ReportUpdate.fields,
  }),
  success: Reports.ReportDefinition,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ReportDelete = Tool.make("report_delete", {
  description:
    "Delete a configured report from Upkeep along with its saved run history",
  parameters: Schema.Struct({ id: Reports.ReportId }),
  success: Schema.Struct({ deleted: Schema.Boolean }),
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true);

const ReportExport = Tool.make("report_export", {
  description:
    "Export one Upkeep report entry (the latest, or a past `entry` by ID) as a standalone Groundwork HTML page (`html`, the default) or Markdown, returning its download `name` (`<id>-<date>.html` or `.md`) and `content`",
  parameters: Schema.Struct({
    id: Reports.ReportId,
    entry: Schema.optionalKey(Schema.String),
    format: Schema.optionalKey(Schema.Literals(["html", "markdown"])),
  }),
  success: Schema.Struct({ name: Schema.String, content: Schema.String }),
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const ReportRun = Tool.make("report_run", {
  description:
    "Queue a manual run of a configured Upkeep report right now, returning the queued worker run",
  parameters: Schema.Struct({ id: Reports.ReportId }),
  success: Domain.Run,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

const Proposals = Tool.make("proposals", {
  description:
    "What source reviews proposed each repository should change: those `waiting` for the person's answer or put off (`later`, until `until`), then the latest decided. Each is a decision write-up (`why`, `how`, `tradeOffs`), with a `patch` when it's held as one.",
  success: Schema.Struct({ proposals: Schema.Array(Domain.Proposal) }),
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const ProposalAnswer = Tool.make("proposal_answer", {
  description:
    "Answer a waiting proposal for the person, only when they've said what to do: `approve` starts it in Upkeep, which builds it or lands its patch; `local` keeps it approved for them to build themselves; `revise` has an agent rewrite it with `note`; `drop` ends it for good; `later` puts it off for `days` (90 by default). Every answer but revise goes into the wiki's decisions with `note` as why.",
  parameters: Schema.Struct({
    proposal: Schema.String,
    answer: Api.ProposalAnswer.fields.answer,
    note: Schema.optionalKey(Schema.String),
    days: Schema.optionalKey(Schema.Int),
  }),
  success: Domain.Proposal,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

/** A Shepherd pull request named as the CLI takes it. */
const shepherdPrParameter = Schema.String.annotate({
  description:
    "A pull request Shepherd looks after: its URL, owner/name#123, owner/name:branch for a pushed branch with no pull request yet, or its Shepherd ID",
});

const ShepherdTool = Tool.make("shepherd", {
  description:
    "Every pull request Shepherd looks after, with its setting, state, place in its GitHub stack and what waits on it; the fixes held for the person's answer, a stack's as one row per pull request with the same run; the repositories' settings; and whether all of Shepherd is paused",
  success: Domain.Shepherd,
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const ShepherdEvents = Tool.make("shepherd_events", {
  description:
    "What Shepherd noticed on one of its pull requests, newest first, each with the fix run that took it up or null while it waits, and the fixes made on it, newest first",
  parameters: Schema.Struct({ pr: shepherdPrParameter }),
  success: Schema.Struct({
    pr: Domain.ShepherdPr,
    events: Schema.Array(Domain.ShepherdEvent),
    fixes: Schema.Array(Domain.ShepherdFix),
  }),
  failure: UpkeepError,
  failureMode: "return",
}).annotate(Tool.Readonly, true);

const ShepherdStop = Tool.make("shepherd_stop", {
  description:
    "Stop Shepherd fixing a pull request until it's resumed, keeping it in the list. Give reason, which shows with it.",
  parameters: Schema.Struct({
    pr: shepherdPrParameter,
    reason: Schema.optionalKey(Schema.String),
  }),
  success: Domain.ShepherdPr,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ShepherdResume = Tool.make("shepherd_resume", {
  description:
    "Have Shepherd fix a stopped pull request again, such as one stopped after three failed fixes in a row",
  parameters: Schema.Struct({ pr: shepherdPrParameter }),
  success: Domain.ShepherdPr,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ShepherdHold = Tool.make("shepherd_hold", {
  description:
    "Before working on a stacked pull request (rebasing, editing or pushing any layer), stop Shepherd on every layer of its stack for this session, so the two don't work on top of each other. It waits up to `wait` minutes (30 by default) for a fix Shepherd is already running to end, and returns the commits it pushed meanwhile, to fetch before changing anything; `running` is true when one was still going. A push through dot git commit, or shepherd_release, lets go. session defaults to $OPENCODE_SESSION_ID.",
  parameters: Schema.Struct({
    pr: shepherdPrParameter,
    session: Schema.optionalKey(Schema.String),
    wait: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  }),
  success: Schema.Struct({
    layers: Schema.Array(Domain.ShepherdPr),
    pushed: Schema.Array(
      Schema.Struct({ pr: Schema.String, commit: Schema.String }),
    ),
    running: Schema.Boolean,
  }),
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ShepherdRelease = Tool.make("shepherd_release", {
  description:
    "Let Shepherd carry on with every pull request this session holds, and nothing else, such as after pushing a stack with gh stack push and no commit. dot git commit --push does it by itself. session defaults to $OPENCODE_SESSION_ID.",
  parameters: Schema.Struct({ session: Schema.optionalKey(Schema.String) }),
  success: Schema.Array(Domain.ShepherdPr),
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ShepherdPause = Tool.make("shepherd_pause", {
  description:
    "Pause all of Shepherd with paused: true, so nothing is read or fixed, or carry on with paused: false. Answers to held fixes still go through while it's paused.",
  parameters: Schema.Struct({ paused: Schema.Boolean }),
  success: Schema.Struct({ paused: Schema.Boolean }),
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

const ShepherdAnswer = Tool.make("shepherd_answer", {
  description:
    "Answer a fix Shepherd holds, by its run as `shepherd` or `shepherd_events` gives it, only when the person has said what to do: `approve` has its worker push it (a stack's every layer at once), or agrees with one that changed nothing; `revise` sends it back to the next fix with `note`; `drop` lets it go.",
  parameters: Schema.Struct({
    run: Schema.String,
    answer: Domain.ShepherdDecision,
    note: Schema.optionalKey(Schema.String),
  }),
  success: Domain.ShepherdFix,
  failure: UpkeepError,
  failureMode: "return",
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false);

/** Every operation an agent can call, shared by MCP and Code Mode. */
export const Tools = Toolkit.make(
  Status,
  JobsTool,
  Runs,
  Activity,
  Log,
  Run,
  Cancel,
  Retry,
  Dismiss,
  Unpark,
  Pause,
  Resume,
  Schedules,
  Schedule,
  ScheduleAdd,
  Repos,
  Track,
  Rename,
  Untrack,
  Notes,
  NoteAdd,
  NoteEdit,
  NoteDelete,
  NoteStale,
  NoteKeep,
  Tasks,
  TaskTool,
  TaskAdd,
  TaskEdit,
  TaskLink,
  TaskUnlink,
  TaskDelete,
  WorkerStart,
  WorkersTool,
  WorkerTool,
  WorkerRead,
  WorkerSend,
  WorkerFocus,
  WorkerTake,
  WorkerStop,
  OpencodeRestart,
  SwarmStart,
  SwarmTool,
  SwarmStop,
  WikiAdd,
  WikiEntries,
  WikiSearch,
  WikiPageTool,
  ReportsTool,
  ReportGet,
  ReportAdd,
  ReportEdit,
  ReportDelete,
  ReportExport,
  ReportRun,
  Proposals,
  ProposalAnswer,
  ShepherdTool,
  ShepherdEvents,
  ShepherdStop,
  ShepherdResume,
  ShepherdHold,
  ShepherdRelease,
  ShepherdPause,
  ShepherdAnswer,
);

/** The session a hold is for: the one given, else this process's own. */
const sessionFor = Effect.fnUntraced(function* (given: string | undefined) {
  const session =
    given ??
    (yield* Config.String("OPENCODE_SESSION_ID").pipe(Config.withDefault("")));

  return session === ""
    ? yield* Effect.fail({
        message: "Give session: there's no $OPENCODE_SESSION_ID here",
      })
    : session;
});

/** The Shepherd pull request a name gives, from the server's list. */
const shepherdPrOf = Effect.fnUntraced(function* (text: string) {
  const client = yield* Client;
  const { prs } = yield* client.shepherd.get();

  return yield* Option.match(Shepherd.find(prs, Shepherd.targetOf(text)), {
    onNone: () =>
      Effect.fail({
        message: `Shepherd isn't looking after ${text}; shepherd lists the ones it is`,
      }),
    onSome: Effect.succeed,
  });
});

/** A repository's path parameters from `owner/name`. */
const repoParams = (repo: string) => {
  const [owner = "", name = ""] = repo.split("/");

  return { owner, name };
};

/** Call the server as the admin in the environment, failing with a readable error. */
const onServer = <A, E extends { readonly message: string }>(
  effect: Effect.Effect<A, E, Client>,
) =>
  effect.pipe(
    Effect.provide(adminClientFromEnv),
    Effect.mapError((error) => new UpkeepError({ message: error.message })),
  );

/** Work on this machine's workers, failing with a readable error. */
const locally = <A>(effect: Effect.Effect<A, Workers.WorkerFailed>) =>
  effect.pipe(
    Effect.mapError((error) => new UpkeepError({ message: error.message })),
  );

/** The worker a tool's input names, by session, or pane and machine. */
interface WorkerTargetInput {
  readonly session?: string | undefined;
  readonly pane?: string | undefined;
  readonly machine?: string | undefined;
}

const workerTarget = (input: WorkerTargetInput) => {
  const target = Workers.targetOf(input);

  return target instanceof Workers.WorkerFailed
    ? Effect.fail(target)
    : Effect.succeed(target);
};

/** The handlers behind `Tools`. */
export const toolsLayer = Tools.toLayer(
  Effect.gen(function* () {
    const jobs = yield* Jobs;
    const workers = yield* Workers.Workers;

    /** The calling session, from $OPENCODE_SESSION_ID, which the OpenCode plugin sets on each call. */
    const callerSession = Config.String("OPENCODE_SESSION_ID").pipe(
      Config.withDefault(""),
      Effect.orElseSucceed(() => ""),
      Effect.map((session) => (session === "" ? null : session)),
    );

    /** Headless workers on other machines, asked through the server. */
    const remote = Remote.remote((machine, op, body) =>
      Client.use((client) =>
        client.machines.workers({
          params: { machine, op },
          payload: { body },
        }),
      ).pipe(
        Effect.map((answer) => answer.body),
        Effect.provide(adminClientFromEnv),
        Effect.mapError((error) => ({
          message: error.message,
          offline: error instanceof Api.MachineUnavailable && error.offline,
        })),
      ),
    );

    /**
     * Where the caller's next worker may start: `explicit`, else the online
     * machines in its session's order, else here.
     */
    const candidates = Effect.fnUntraced(function* (
      explicit: string | undefined,
    ) {
      const caller = yield* callerSession;

      const placement =
        caller === null
          ? null
          : yield* workers
              .placement(caller)
              .pipe(Effect.orElseSucceed(() => null));

      const online = Remote.needsOnline({ explicit, placement })
        ? yield* Client.use((client) => client.machines.online()).pipe(
            Effect.provide(adminClientFromEnv),
            Effect.map((found) => found.online),
            Effect.mapError(
              (error) =>
                new Workers.WorkerFailed({
                  message: `Couldn't ask the server which machines are online, so nothing was started: ${error.message}`,
                }),
            ),
          )
        : [];

      return Remote.candidatesOf({ explicit, placement, online });
    });

    /** A pane given `machine` and `directory`, which opens in an hc terminal there as asked, on a machine that may not run Upkeep. */
    const asAsked = (input: Workers.StartInput) =>
      input.pane === true &&
      input.machine !== undefined &&
      input.repo === undefined;

    /**
     * Start one worker on the first of `found` that takes it: a headless one
     * on the first, a pane one on the first that can make its worktree.
     */
    const startAt = Effect.fnUntraced(function* (
      input: Workers.StartInput,
      found: Remote.Candidates,
    ) {
      if (asAsked(input)) return yield* workers.start(input);

      if (input.pane === true)
        return yield* Remote.startPane(input, found, {
          here: workers.start,
          checkout: remote.checkout,
          there: workers.start,
        });

      const { machine: _asked, ...rest } = input;

      if (found.kind === "none")
        return yield* new Workers.WorkerFailed({ message: found.message });

      const first = found.places[0] ?? { kind: "here" as const };

      return first.kind === "here"
        ? yield* workers.start(rest)
        : yield* remote.start(first.machine, rest);
    });

    /** Start one worker, finding its machine for itself. */
    const start = Effect.fnUntraced(function* (input: Workers.StartInput) {
      return yield* startAt(
        input,
        asAsked(input)
          ? { kind: "candidates", places: [] }
          : yield* candidates(input.machine),
      );
    });

    /** A headless worker's machine when it's on another, else null. */
    const remoteOf = (target: Workers.Target) =>
      "session" in target && target.machine != null ? target.machine : null;

    const get = (target: Workers.Target) => {
      const machine = remoteOf(target);

      return machine === null || !("session" in target)
        ? workers.get(target)
        : remote.get(machine, target.session);
    };

    const read = (
      target: Workers.Target,
      lines: number | undefined,
    ): Effect.Effect<
      { readonly worker: Workers.Worker; readonly text: string },
      Workers.WorkerFailed
    > => {
      const machine = remoteOf(target);

      return machine === null || !("session" in target)
        ? workers.read(target, { lines })
        : remote.read(machine, target.session, lines);
    };

    const send = (target: Workers.Target, text: string) => {
      const machine = remoteOf(target);

      return machine === null || !("session" in target)
        ? workers.send(target, text)
        : remote.send(machine, target.session, text);
    };

    /**
     * Stop a worker. A pane one on another machine whose worktree that
     * machine's Upkeep made has it removed there, with the same keep rules.
     */
    const stop = Effect.fnUntraced(function* (
      target: Workers.Target,
      options: {
        readonly removeWorktree?: boolean | undefined;
        readonly discard?: boolean | undefined;
        readonly taken?: boolean | undefined;
      },
    ) {
      const machine = remoteOf(target);

      if (machine !== null && "session" in target)
        return yield* remote.stop(machine, target.session, options);

      if (
        "session" in target ||
        target.machine == null ||
        options.removeWorktree !== true
      )
        return yield* workers.stop(target, options);

      const worker = yield* workers.get(target);
      const directory = worker.directory;

      const stopped = yield* workers.stop(target, {
        ...options,
        removeWorktree: false,
      });

      if (
        worker.state === "gone" ||
        directory === null ||
        !directory.includes("/upkeep-agent-worker-")
      )
        return stopped;

      const removed = yield* remote
        .removeWorktree(target.machine, directory, options.discard)
        .pipe(
          Effect.catch((error) =>
            Effect.succeed({
              worktree: "kept" as const,
              note: `Kept ${directory} on ${target.machine}: ${error.message}`,
            }),
          ),
        );

      return {
        worker: stopped.worker,
        worktree: removed.worktree,
        note: removed.note,
      };
    });

    const inspect = (target: Workers.Target) => {
      const machine = remoteOf(target);

      return machine === null || !("session" in target)
        ? workers.inspect(target)
        : remote.inspect(machine, target.session);
    };

    /**
     * Bring a worker to the front here. A headless one on another machine
     * opens as the dashboard opens a session there, in a pane here running
     * its OpenCode over SSH, in the directory that machine's Upkeep has for it.
     */
    const focus = (target: Workers.Target) => {
      const machine = remoteOf(target);

      return machine === null || !("session" in target)
        ? workers.focus(target)
        : Remote.focusThere(machine, target.session, {
            get: remote.get,
            focus: workers.focus,
          });
    };

    /**
     * Whether a worker was taken on rather than started by Upkeep, so it's
     * Upkeep's to stop all the same: an open task links it, by its session on
     * its machine, or as this machine's own worker.
     */
    const takenFor = Effect.fnUntraced(function* (
      target: Workers.Target,
      tasks: ReadonlyArray<Domain.Task>,
    ) {
      const machine = remoteOf(target);

      if (machine !== null && "session" in target)
        return Remote.linkedOn(tasks, machine).includes(target.session);

      return Workers.isTaken(
        Workers.takenOf(tasks),
        yield* workers.get(target),
      );
    });

    /**
     * The workers here, on `machines` and on every machine an open task links
     * a session on: their panes through hc and their headless ones,
     * started or taken on, through their own Upkeep. A machine is
     * unreachable only when neither could be read.
     */
    const list = Effect.fnUntraced(function* (
      machines: ReadonlyArray<string> | undefined,
      tasks: ReadonlyArray<Domain.Task>,
    ) {
      const asked = [...new Set(machines ?? [])];

      const headlessOn = [
        ...new Set([...asked, ...Remote.linkedMachines(tasks)]),
      ];

      const [found, headless] = yield* Effect.all(
        [
          workers.list({ machines: asked, taken: Workers.takenOf(tasks) }),
          Effect.forEach(
            headlessOn,
            (machine) =>
              remote.observe(machine, Remote.linkedOn(tasks, machine)).pipe(
                Effect.map((observed) => ({
                  machine,
                  workers: observed.map((each): Workers.Worker => ({
                    mode: "headless",
                    kind: "opencode",
                    session: each.session,
                    pane: null,
                    name: null,
                    machine,
                    directory: each.directory,
                    title: each.title,
                    state: each.state === "failed" ? "done" : each.state,
                  })),
                  reason: null,
                })),
                Effect.catch((error) =>
                  Effect.succeed({
                    machine,
                    // Its linked workers are still there, only out of reach
                    workers:
                      error instanceof Remote.MachineOffline
                        ? Remote.linkedOn(tasks, machine).map(
                            (session): Workers.Worker => ({
                              mode: "headless",
                              kind: "opencode",
                              session,
                              pane: null,
                              name: null,
                              machine,
                              directory: null,
                              title: null,
                              state: "unreachable",
                            }),
                          )
                        : [],
                    reason: error.message,
                  }),
                ),
              ),
            { concurrency: "unbounded" },
          ),
        ],
        { concurrency: 2 },
      );

      const panesFailed = new Map(
        found.unreachable.map((each) => [each.machine, each.reason] as const),
      );

      return {
        workers: [
          ...found.workers,
          ...headless.flatMap((each) => each.workers),
        ],
        unreachable: [
          ...found.unreachable.filter((each) => each.machine === null),
          // A machine asked for both is unreachable only when neither answered
          ...headless.flatMap(({ machine, reason }) => {
            if (reason === null) return [];

            if (!asked.includes(machine)) return [{ machine, reason }];

            const panes = panesFailed.get(machine);

            return panes === undefined
              ? []
              : [{ machine, reason: `${panes}; ${reason}` }];
          }),
        ],
      };
    });

    /**
     * Link started workers to a task, with the calling session, so the
     * dashboard nests them under it. Whether the caller was known.
     */
    const linkToTask = Effect.fnUntraced(function* (
      task: string,
      started: ReadonlyArray<Workers.Worker>,
    ) {
      const caller = yield* callerSession;

      yield* Effect.forEach(
        Workers.taskLinksOf(started, caller),
        (payload) =>
          Client.use((client) =>
            client.tasks.link({ params: { id: task }, payload }),
          ),
        { discard: true },
      );

      return caller !== null;
    });

    /** A task's swarm: its linked workers that work in a worktree Upkeep made for one. */
    const swarmOf = Effect.fnUntraced(function* (task: string) {
      const found = yield* Client.use((client) =>
        client.tasks.get({ params: { id: task } }),
      );

      const targets = found.links.flatMap(
        (link): ReadonlyArray<Workers.Target> => {
          if (link.kind === "session")
            return [{ session: link.ref, machine: link.machine }];

          if (link.kind === "pane")
            return [{ pane: link.ref, machine: link.machine }];

          return [];
        },
      );

      const inspected = yield* Effect.forEach(targets, (target) =>
        inspect(target).pipe(
          Effect.map((inspection) => ({ target, inspection })),
          // A link to a worker that's gone from OpenCode or hc isn't in the swarm
          Effect.catch(() => Effect.succeed(null)),
        ),
      );

      return inspected.flatMap((one) =>
        one !== null && one.inspection.ours ? [one] : [],
      );
    });

    return {
      status: () => onServer(Client.use((client) => client.status.get())),
      jobs: () => Effect.map(jobs.list(), (list) => ({ jobs: list })),
      runs: (query: {
        readonly job?: string | undefined;
        readonly state?: Domain.RunState | undefined;
        readonly open?: boolean | undefined;
        readonly limit?: number | undefined;
      }) =>
        onServer(
          Client.use((client) =>
            client.runs
              .list({
                query: {
                  job: query.job,
                  state: query.state,
                  open: query.open === undefined ? undefined : `${query.open}`,
                  limit: query.limit,
                },
              })
              .pipe(Effect.map((runs) => ({ runs }))),
          ),
        ),
      activity: (input: { readonly hours?: number | undefined }) =>
        onServer(
          Client.use((client) =>
            client.activity.get({ query: { hours: input.hours } }),
          ),
        ),
      log: (input: {
        readonly run: string;
        readonly after?: number | undefined;
      }) =>
        onServer(
          Effect.gen(function* () {
            const client = yield* Client;
            const params = { id: input.run };

            return {
              run: yield* client.runs.get({ params }),
              lines: yield* client.runs.log({
                params,
                query: { after: input.after },
              }),
            };
          }),
        ),
      run: (input: {
        readonly job: string;
        readonly release?: Domain.Release | undefined;
        readonly repo?: string | undefined;
        readonly url?: string | undefined;
        readonly ask?: string | undefined;
        readonly evidence?: ReadonlyArray<Domain.AssistEvidence> | undefined;
        readonly hold?: boolean | undefined;
        readonly agent?: string | undefined;
        readonly instructions?: string | undefined;
      }) =>
        input.job === "wiki-survey" && (input.instructions ?? "").trim() !== ""
          ? onServer(
              Effect.gen(function* () {
                if (input.repo === undefined)
                  return yield* new UpkeepError({
                    message:
                      "A wiki survey with instructions needs repo, the owner/name to survey",
                  });

                const client = yield* Client;

                return yield* client.attention.command({
                  payload: {
                    kind: "wiki-survey",
                    repo: input.repo,
                    instructions: (input.instructions ?? "").trim(),
                  },
                });
              }),
            )
          : input.job === "assist"
            ? onServer(
                Effect.gen(function* () {
                  const url = Domain.assistUrlOf(input.url ?? "");
                  const evidence = input.evidence ?? [];

                  const ask = input.ask?.trim()
                    ? input.ask
                    : Domain.evidenceAsk(evidence);

                  if (!Schema.is(Domain.AssistUrl)(url) || ask === "")
                    return yield* new UpkeepError({
                      message:
                        "An assist needs url, an issue or pull request's GitHub URL, and ask or evidence",
                    });

                  const mismatch = Domain.evidenceMismatch(url, evidence);

                  if (mismatch !== undefined)
                    return yield* new UpkeepError({ message: mismatch });

                  const client = yield* Client;

                  return yield* client.attention.command({
                    payload: {
                      kind: "assist",
                      url,
                      ask,
                      ...(evidence.length > 0 && { evidence }),
                      ...(input.hold === true && { hold: true }),
                      ...(input.agent !== undefined && { agent: input.agent }),
                    },
                  });
                }),
              )
            : onServer(
                Client.use((client) =>
                  client.jobs.run({
                    params: { id: input.job },
                    payload: {
                      ...(input.release !== undefined && {
                        release: input.release,
                      }),
                      ...(input.repo !== undefined && { repo: input.repo }),
                    },
                  }),
                ),
              ),
      cancel: (input: { readonly run: string }) =>
        onServer(
          Client.use((client) =>
            client.runs.cancel({ params: { id: input.run } }),
          ),
        ),
      retry: (input: { readonly run: string }) =>
        onServer(
          Client.use((client) =>
            client.runs.retry({ params: { id: input.run } }),
          ),
        ),
      dismiss: (input: { readonly run: string }) =>
        onServer(
          Client.use((client) =>
            client.runs.dismiss({ params: { id: input.run } }),
          ),
        ),
      unpark: (input: { readonly job: string }) =>
        onServer(
          Client.use((client) =>
            client.jobs
              .unpark({ params: { id: input.job } })
              .pipe(Effect.as({ job: input.job })),
          ),
        ),
      pause: (input: { readonly job: string; readonly reason: string }) =>
        onServer(
          Client.use((client) =>
            client.jobs
              .pause({
                params: { id: input.job },
                payload: { reason: input.reason },
              })
              .pipe(Effect.as({ job: input.job })),
          ),
        ),
      resume: (input: { readonly job: string }) =>
        onServer(
          Client.use((client) =>
            client.jobs
              .resume({ params: { id: input.job } })
              .pipe(Effect.as({ job: input.job })),
          ),
        ),
      repos: () =>
        onServer(
          Client.use((client) =>
            client.repos.list().pipe(Effect.map((repos) => ({ repos }))),
          ),
        ),
      schedules: (input: { readonly run: string }) =>
        onServer(
          Client.use((client) =>
            client.runs.schedules({ params: { id: input.run } }),
          ),
        ),
      schedule: (input: {
        readonly run: string;
        readonly schedule: string;
        readonly action: "pause" | "resume" | "delete";
      }) =>
        onServer(
          Effect.gen(function* () {
            const client = yield* Client;
            const target = yield* runSession(input.run);

            return yield* client.attention.command({
              payload: {
                kind: `schedule-${input.action}`,
                ...target,
                schedule: input.schedule,
              },
            });
          }),
        ),
      schedule_add: (input: {
        readonly run: string;
        readonly when: Domain.ScheduleWhen;
        readonly prompt: string;
        readonly name?: string | undefined;
        readonly condition?: string | undefined;
      }) =>
        onServer(
          Effect.gen(function* () {
            const client = yield* Client;
            const target = yield* runSession(input.run);

            return yield* client.attention.command({
              payload: {
                kind: "schedule-add",
                ...target,
                when: input.when,
                prompt: input.prompt,
                ...(input.name !== undefined && { name: input.name }),
                ...(input.condition !== undefined && {
                  condition: input.condition,
                }),
              },
            });
          }),
        ),
      track: (input: {
        readonly repo: string;
        readonly jobs?: ReadonlyArray<string> | undefined;
      }) =>
        onServer(
          Client.use((client) =>
            client.repos.track({
              params: repoParams(input.repo),
              payload: input.jobs === undefined ? {} : { jobs: input.jobs },
            }),
          ),
        ),
      rename: (input: {
        readonly repo: string;
        readonly name?: string | undefined;
      }) => {
        const typed = input.name?.trim() ?? "";

        return onServer(
          Client.use((client) =>
            client.repos.rename({
              params: repoParams(input.repo),
              payload: { name: typed === "" ? null : typed },
            }),
          ),
        );
      },
      untrack: (input: { readonly repo: string }) =>
        onServer(
          Client.use((client) =>
            client.repos
              .untrack({ params: repoParams(input.repo) })
              .pipe(Effect.as({ repo: input.repo })),
          ),
        ),
      notes: (input: { readonly scope?: string | undefined }) =>
        onServer(
          Client.use((client) =>
            client.notes.list().pipe(
              Effect.map((all) => ({
                notes: all.filter(
                  (note) =>
                    input.scope === undefined ||
                    note.scope.toLowerCase() === input.scope.toLowerCase(),
                ),
              })),
            ),
          ),
        ),
      note_add: (payload: {
        readonly scope: string;
        readonly text: string;
        readonly expiresAt?: number | null;
      }) => onServer(Client.use((client) => client.notes.add({ payload }))),
      note_edit: ({
        note,
        ...payload
      }: {
        readonly note: string;
        readonly text?: string;
        readonly expiresAt?: number | null;
      }) =>
        onServer(
          Client.use((client) =>
            client.notes.edit({ params: { id: note }, payload }),
          ),
        ),
      note_delete: (input: { readonly note: string }) =>
        onServer(
          Client.use((client) =>
            client.notes
              .remove({ params: { id: input.note } })
              .pipe(Effect.as(input)),
          ),
        ),
      note_stale: (input: { readonly note: string; readonly reason: string }) =>
        onServer(
          Client.use((client) =>
            client.notes.stale({
              params: { id: input.note },
              payload: { reason: input.reason },
            }),
          ),
        ),
      note_keep: (input: { readonly note: string }) =>
        onServer(
          Client.use((client) =>
            client.notes.keep({ params: { id: input.note } }),
          ),
        ),
      tasks: (input: { readonly all?: boolean | undefined }) =>
        onServer(
          Client.use((client) =>
            client.tasks
              .list({ query: { all: input.all === true ? "true" : undefined } })
              .pipe(Effect.map((tasks) => ({ tasks }))),
          ),
        ),
      task: (input: { readonly task: string }) =>
        onServer(
          Client.use((client) =>
            client.tasks.get({ params: { id: input.task } }),
          ),
        ),
      task_add: (payload: Api.TaskAdd) =>
        onServer(Client.use((client) => client.tasks.add({ payload }))),
      task_edit: ({
        task,
        ...payload
      }: Api.TaskEdit & { readonly task: string }) =>
        onServer(
          Client.use((client) =>
            client.tasks.edit({ params: { id: task }, payload }),
          ),
        ),
      task_link: ({
        task,
        ...payload
      }: Api.TaskLinkInput & { readonly task: string }) =>
        onServer(
          Client.use((client) =>
            client.tasks.link({ params: { id: task }, payload }),
          ),
        ),
      task_unlink: ({
        task,
        ...payload
      }: {
        readonly task: string;
        readonly kind: Domain.TaskLinkKind;
        readonly ref: string;
      }) =>
        onServer(
          Client.use((client) =>
            client.tasks.unlink({ params: { id: task }, payload }),
          ),
        ),
      task_delete: (input: { readonly task: string }) =>
        onServer(
          Client.use((client) =>
            client.tasks
              .remove({ params: { id: input.task } })
              .pipe(Effect.as(input)),
          ),
        ),
      worker_start: ({
        task,
        ...input
      }: Workers.StartInput & { readonly task?: string | undefined }) =>
        task === undefined
          ? locally(start(input))
          : onServer(
              Effect.gen(function* () {
                // A task that isn't there fails before anything starts
                yield* Client.use((client) =>
                  client.tasks.get({ params: { id: task } }),
                );

                const worker = yield* start(input);

                const note = yield* linkToTask(task, [worker]).pipe(
                  Effect.map((callerKnown) =>
                    callerKnown
                      ? undefined
                      : `Linked the worker to task ${task}, but not your session: there's no $OPENCODE_SESSION_ID here, so it won't show under you on the dashboard, and its updates go to the newest coordinator`,
                  ),
                  Effect.catch((error) =>
                    Effect.succeed(
                      `The worker started, but linking it to task ${task} failed: ${error.message}`,
                    ),
                  ),
                );

                if (note === undefined) return worker;

                return {
                  mode: worker.mode,
                  kind: worker.kind,
                  session: worker.session,
                  pane: worker.pane,
                  name: worker.name,
                  machine: worker.machine,
                  directory: worker.directory,
                  title: worker.title,
                  state: worker.state,
                  note,
                };
              }),
            ),
      workers: (input: {
        readonly machines?: ReadonlyArray<string> | undefined;
      }) =>
        onServer(
          Effect.gen(function* () {
            const tasks = yield* Client.use((client) =>
              client.tasks.list({ query: {} }),
            );

            return yield* list(input.machines, tasks);
          }),
        ),
      worker: (input: WorkerTargetInput) =>
        locally(Effect.flatMap(workerTarget(input), get)),
      worker_take: ({
        task,
        ...input
      }: WorkerTargetInput & { readonly task: string }) =>
        onServer(
          Effect.gen(function* () {
            if ((input.session === undefined) === (input.pane === undefined))
              return yield* new Workers.WorkerFailed({
                message:
                  "Give one of session, an OpenCode session id, or pane, an hc terminal's address such as t7, with machine for one on another machine",
              });

            const caller = (yield* callerSession) ?? "";

            const taken = yield* Client.use((client) =>
              client.tasks.take({
                params: { id: task },
                payload: {
                  kind: input.session === undefined ? "pane" : "session",
                  ref: input.session ?? input.pane ?? "",
                  ...(input.machine !== undefined && {
                    machine: input.machine,
                  }),
                  ...(caller !== "" && { coordinator: caller }),
                },
              }),
            );

            return caller !== ""
              ? taken
              : {
                  ...taken,
                  note: "There's no $OPENCODE_SESSION_ID here, so your own session isn't linked to the task: its updates go to the newest coordinator",
                };
          }),
        ),
      worker_read: ({
        lines,
        ...input
      }: WorkerTargetInput & { readonly lines?: number | undefined }) =>
        locally(
          Effect.flatMap(workerTarget(input), (target) => read(target, lines)),
        ),
      worker_send: ({
        text,
        ...input
      }: WorkerTargetInput & { readonly text: string }) =>
        locally(
          Effect.flatMap(workerTarget(input), (target) => send(target, text)),
        ),
      worker_focus: (input: WorkerTargetInput) =>
        locally(Effect.flatMap(workerTarget(input), focus)),
      worker_stop: ({
        removeWorktree,
        ...input
      }: WorkerTargetInput & {
        readonly removeWorktree?: boolean | undefined;
      }) =>
        onServer(
          Effect.gen(function* () {
            const target = yield* workerTarget(input);

            const tasks = yield* Client.use((client) =>
              client.tasks.list({ query: {} }),
            );

            return yield* stop(target, {
              removeWorktree,
              taken: yield* takenFor(target, tasks),
            });
          }),
        ),
      opencode_restart: (input: {
        readonly timeoutSeconds?: number | undefined;
        readonly pollSeconds?: number | undefined;
      }) =>
        locally(
          Effect.gen(function* () {
            return yield* workers.restart({
              session: yield* callerSession,
              timeoutSeconds: input.timeoutSeconds ?? 600,
              pollSeconds: input.pollSeconds ?? 5,
            });
          }),
        ),
      swarm_start: ({
        task,
        ...input
      }: Workers.SwarmInput & { readonly task: string }) =>
        onServer(
          Effect.gen(function* () {
            yield* Client.use((client) =>
              client.tasks.get({ params: { id: task } }),
            );

            const starts = Workers.swarmStarts(input);

            if (starts instanceof Workers.WorkerFailed) return yield* starts;

            // Every part follows the session's order: headless ones to the
            // first online machine, pane ones to the first that can make their
            // worktree; none online starts nothing
            const found = yield* candidates(undefined);

            if (found.kind === "none")
              return yield* new Workers.WorkerFailed({
                message: found.message,
              });

            // One at a time: each makes a worktree in the same checkout
            const results = yield* Effect.forEach(starts, (each) =>
              startAt(each, found).pipe(
                Effect.map((worker) => ({ worker, failed: null })),
                Effect.catch((error) =>
                  Effect.succeed({
                    worker: null,
                    failed: {
                      title: each.title ?? "",
                      message: error.message,
                    },
                  }),
                ),
              ),
            );

            const started = results.flatMap(({ worker }) =>
              worker === null ? [] : [worker],
            );

            yield* linkToTask(task, started);

            return {
              workers: started,
              failed: results.flatMap(({ failed }) =>
                failed === null ? [] : [failed],
              ),
            };
          }),
        ),
      swarm: (input: { readonly task: string }) =>
        onServer(
          Effect.map(swarmOf(input.task), (found) => ({
            workers: found.map(({ inspection }) => inspection),
          })),
        ),
      swarm_stop: ({
        task,
        keep,
        discard,
      }: {
        readonly task: string;
        readonly keep?: ReadonlyArray<string> | undefined;
        readonly discard?: boolean | undefined;
      }) =>
        onServer(
          Effect.gen(function* () {
            const found = yield* swarmOf(task);
            const refs = new Set(keep ?? []);

            const [kept, rest] = [
              found.filter(({ target }) =>
                refs.has("session" in target ? target.session : target.pane),
              ),
              found.filter(
                ({ target }) =>
                  !refs.has("session" in target ? target.session : target.pane),
              ),
            ];

            const stopped = yield* Effect.forEach(rest, ({ target }) =>
              stop(target, { removeWorktree: true, discard }),
            );

            return {
              stopped,
              kept: kept.map(({ inspection }) => inspection.worker),
            };
          }),
        ),
      wiki_add: (input: {
        readonly entries: ReadonlyArray<{
          readonly about: string;
          readonly text: string;
          readonly links?: ReadonlyArray<string>;
          readonly repos?: ReadonlyArray<string>;
          readonly instructions?: string;
        }>;
      }) =>
        onServer(
          Effect.gen(function* () {
            if (input.entries.length === 0)
              return yield* Effect.fail({ message: "Send at least one entry" });

            if (input.entries.length > Api.maxWikiEntries)
              return yield* Effect.fail({
                message: `Send at most ${Api.maxWikiEntries} entries in one call`,
              });

            // The session that sent them, so the wiki's log can point back
            const session = yield* Config.String("OPENCODE_SESSION_ID").pipe(
              Config.withDefault(""),
            );

            const payload = yield* Effect.forEach(
              input.entries,
              Effect.fnUntraced(function* (entry) {
                const repos = yield* Schema.decodeUnknownEffect(
                  Schema.Array(Domain.RepoName),
                )(entry.repos ?? []).pipe(
                  Effect.mapError(() => ({
                    message: `Each of repos must be owner/name: ${(entry.repos ?? []).join(", ")}`,
                  })),
                );

                return {
                  about: entry.about,
                  text: entry.text,
                  links: entry.links ?? [],
                  repos,
                  ...(entry.instructions !== undefined &&
                    entry.instructions.trim() !== "" && {
                      instructions: entry.instructions,
                    }),
                  session: session === "" ? null : session,
                };
              }),
            );

            return yield* Client.use((client) =>
              client.wiki.addMany({ payload }),
            ).pipe(Effect.map((entries) => ({ entries })));
          }),
        ),
      wiki_search: (input: {
        readonly query: string;
        readonly meaning?: boolean;
      }) =>
        onServer(
          Client.use((client) =>
            client.wiki
              .search({
                query: {
                  q: input.query,
                  ...(input.meaning === true && { meaning: "true" as const }),
                },
              })
              .pipe(Effect.map((pages) => ({ pages }))),
          ),
        ),
      wiki_page: (input: { readonly path: string }) =>
        onServer(
          Client.use((client) =>
            client.wiki.pages().pipe(
              Effect.flatMap((pages) => {
                const wanted = input.path
                  .replace(/^wiki\//, "")
                  .replace(/\.md$/, "");

                const found = pages.find((page) => page.path === wanted);

                return found === undefined
                  ? Effect.fail({
                      message: `No wiki page ${wanted}; wiki_search finds them`,
                    })
                  : Effect.succeed(found);
              }),
            ),
          ),
        ),
      reports: () =>
        onServer(
          Client.use((client) =>
            client.reports.list().pipe(Effect.map((reports) => ({ reports }))),
          ),
        ),
      report_get: ({
        id,
        entry,
      }: {
        readonly id: Reports.ReportId;
        readonly entry?: string | undefined;
      }) =>
        onServer(
          Client.use((client) =>
            client.reports.get({
              params: { id },
              query: entry === undefined ? {} : { entry },
            }),
          ),
        ),
      report_add: (payload: Reports.ReportCreate) =>
        onServer(Client.use((client) => client.reports.create({ payload }))),
      report_edit: ({
        id,
        ...payload
      }: { readonly id: Reports.ReportId } & Reports.ReportUpdate) =>
        onServer(
          Client.use((client) =>
            client.reports.update({ params: { id }, payload }),
          ),
        ),
      report_delete: ({ id }: { readonly id: Reports.ReportId }) =>
        onServer(
          Client.use((client) =>
            client.reports
              .remove({ params: { id } })
              .pipe(Effect.as({ deleted: true })),
          ),
        ),
      report_export: ({
        id,
        entry,
        format,
      }: {
        readonly id: Reports.ReportId;
        readonly entry?: string | undefined;
        readonly format?: "html" | "markdown" | undefined;
      }) =>
        onServer(
          Client.use((client) => {
            const params = { id };
            const query = entry === undefined ? {} : { entry };

            return (
              format === "markdown"
                ? client.reports.exportMarkdown({ params, query })
                : client.reports.exportHtml({ params, query })
            ).pipe(
              Effect.map((file) => ({
                name:
                  /filename="([^"]+)"/.exec(
                    file.headers["content-disposition"],
                  )?.[1] ?? id,
                content: file.body,
              })),
            );
          }),
        ),
      report_run: ({ id }: { readonly id: Reports.ReportId }) =>
        onServer(
          Client.use((client) => client.reports.run({ params: { id } })),
        ),
      proposals: () =>
        onServer(
          Client.use((client) =>
            client.proposals
              .list()
              .pipe(Effect.map((proposals) => ({ proposals }))),
          ),
        ),
      proposal_answer: ({
        proposal,
        ...payload
      }: {
        readonly proposal: string;
        readonly answer: Api.ProposalAnswer["answer"];
        readonly note?: string;
        readonly days?: number;
      }) =>
        onServer(
          Client.use((client) =>
            client.proposals.answer({ params: { id: proposal }, payload }),
          ),
        ),
      wiki_entries: () =>
        onServer(
          Client.use((client) =>
            client.wiki.entries().pipe(Effect.map((entries) => ({ entries }))),
          ),
        ),
      shepherd: () => onServer(Client.use((client) => client.shepherd.get())),
      shepherd_events: (input: { readonly pr: string }) =>
        onServer(
          Effect.gen(function* () {
            const client = yield* Client;
            const pr = yield* shepherdPrOf(input.pr);
            const params = { id: pr.id };

            const [events, fixes] = yield* Effect.all([
              client.shepherd.events({ params }),
              client.shepherd.fixes({ params }),
            ]);

            return { pr, events, fixes };
          }),
        ),
      shepherd_stop: (input: {
        readonly pr: string;
        readonly reason?: string | undefined;
      }) =>
        onServer(
          Effect.gen(function* () {
            const pr = yield* shepherdPrOf(input.pr);

            return yield* (yield* Client).shepherd.stop({
              params: { id: pr.id },
              payload:
                input.reason === undefined ? {} : { reason: input.reason },
            });
          }),
        ),
      shepherd_resume: (input: { readonly pr: string }) =>
        onServer(
          Effect.gen(function* () {
            const pr = yield* shepherdPrOf(input.pr);

            return yield* (yield* Client).shepherd.resume({
              params: { id: pr.id },
            });
          }),
        ),
      shepherd_hold: (input: {
        readonly pr: string;
        readonly session?: string;
        readonly wait?: number;
      }) =>
        onServer(
          Effect.gen(function* () {
            const session = yield* sessionFor(input.session);
            const pr = yield* shepherdPrOf(input.pr);

            return yield* Shepherd.hold(pr, session, {
              wait: Duration.minutes(input.wait ?? 30),
              interval: Duration.seconds(15),
            });
          }),
        ),
      shepherd_release: (input: { readonly session?: string }) =>
        onServer(
          Effect.gen(function* () {
            const session = yield* sessionFor(input.session);

            return yield* (yield* Client).shepherd.release({
              payload: { session },
            });
          }),
        ),
      shepherd_pause: (input: { readonly paused: boolean }) =>
        onServer(
          Client.use((client) =>
            client.shepherd.pause({ payload: { paused: input.paused } }),
          ),
        ),
      shepherd_answer: ({
        run,
        ...payload
      }: {
        readonly run: string;
        readonly answer: Domain.ShepherdDecision;
        readonly note?: string;
      }) =>
        onServer(
          Client.use((client) =>
            client.shepherd.answer({ params: { run }, payload }),
          ),
        ),
    };
  }),
);

/** Serve the operations over MCP on stdio until the client disconnects. */
export const serveMcp = () =>
  McpServer.toolkit(Tools).pipe(
    Layer.provide(toolsLayer),
    Layer.provide(
      McpServer.layerStdio({
        name: "upkeep",
        version,
        protocols: [McpProtocol.v2026_07_28, McpProtocol.v2025_11_25],
      }),
    ),
    Layer.provide(BunStdio.layer),
    Layer.launch,
    Effect.withSpan("serveMcp"),
  );
