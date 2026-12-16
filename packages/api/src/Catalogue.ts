/**
 * Every job Upkeep knows, shared so the server schedules the same list the
 * workers can run and the CLI shows.
 */
import { Schema } from "effect";
import type { Job, WorkerMachine } from "./Domain";

export const releases: Job = {
  id: "releases",
  name: "Releases",
  description:
    "Check the latest release of each repository and queue the jobs that run on a new one",
  schedule: "10 */6 * * *",
  onRelease: false,
  lane: "quick",
  tracked: true,
};

export const unreleased: Job = {
  id: "unreleased",
  name: "Unreleased changes",
  description:
    "Compare each repository's branch with its last stable release, classify what changed and suggest the release it needs, for the Releases page",
  schedule: "*/15 * * * *",
  onRelease: false,
  lane: "checks",
  tracked: true,
};

export const labels: Job = {
  id: "labels",
  name: "Labels",
  description:
    "Bring each repository's labels in line with the groundwork conventions",
  schedule: "0 4 * * *",
  onRelease: false,
  lane: "quick",
  tracked: true,
};

export const bump: Job = {
  id: "bump",
  name: "Bump",
  description:
    "Roll a new release out to the repositories that pin or depend on it, checking and pushing each one",
  schedule: null,
  onRelease: true,
  lane: "repos",
  tracked: true,
};

export const heal: Job = {
  id: "heal",
  name: "Heal",
  description:
    "Fix a failed or lost run: retry it, hand it to an agent, park the job or ask",
  schedule: null,
  onRelease: false,
  lane: "heal",
  tracked: false,
};

export const notifications: Job = {
  id: "notifications",
  name: "Notifications",
  description:
    "Mark read the GitHub notifications of pull requests that merged, keeping them there and telling you in the Inbox, and dismiss those only bots, such as Copilot, have been on since you read them",
  schedule: "*/15 * * * *",
  onRelease: false,
  lane: "quick",
  tracked: true,
};

export const stalledUpdates: Job = {
  id: "stalled-updates",
  name: "Stalled updates",
  description:
    "Take over dependency update pull requests whose checks failed: push each update to the default branch and close the pull request",
  schedule: "0 * * * *",
  onRelease: false,
  lane: "repos",
  tracked: true,
};

export const drift: Job = {
  id: "drift",
  name: "Drift",
  description:
    "Check each repository's tooling.yml against the latest releases of its tools: push the pin moves that need no review, and fail with what to review for the rest",
  schedule: "0 */6 * * *",
  onRelease: false,
  lane: "repos",
  tracked: true,
};

export const driftReview: Job = {
  id: "drift-review",
  name: "Drift review",
  description:
    "On request, have an agent review each repository as a whole against the current release of every tool in its tooling.yml, for what it's still missing, not only what changed since the last review",
  schedule: null,
  onRelease: false,
  lane: "checks",
  tracked: false,
  trackedAs: drift.id,
};

export const sources: Job = {
  id: "sources",
  name: "Sources",
  description:
    "Check the sources each repository's tooling.yml follows, such as specs, design systems and docs, and queue a review of each repository with a changed one, a few a day",
  schedule: "20 */6 * * *",
  onRelease: false,
  lane: "quick",
  tracked: true,
};

export const sourceReview: Job = {
  id: "source-review",
  name: "Source review",
  description:
    "Have an agent read a repository's changed sources against it: send what it learned to the wiki, keep its source list current and propose what the repository should change",
  schedule: null,
  onRelease: false,
  lane: "agent",
  tracked: false,
  trackedAs: sources.id,
};

export const sourcesReview: Job = {
  id: "sources-review",
  name: "Sources review",
  description:
    "Once a month, have every repository reviewed against everything its sources say, not only what changed, a few a day",
  schedule: "0 3 1 * *",
  onRelease: false,
  lane: "quick",
  tracked: false,
  trackedAs: sources.id,
};

export const proposal: Job = {
  id: "proposal",
  name: "Proposal",
  description:
    "Build an approved proposal from a source review and push it, land its held patch, or rewrite it with your comment",
  schedule: null,
  onRelease: false,
  lane: "agent",
  tracked: false,
};

export const branchDrift: Job = {
  id: "branch-drift",
  name: "Branch drift",
  description:
    "Keep the branches that follow another, through a .dot-branch.yml, in step with it: an agent rebases each one that's behind, parents first, and the worker pushes it with a lease",
  schedule: "0 5 * * *",
  onRelease: false,
  lane: "agent",
  tracked: true,
};

export const sync: Job = {
  id: "sync",
  name: "Sync",
  description:
    "Keep the copies apps take from groundwork current: carry an app's QML edits back, copy groundwork's changes out, then check and push each one",
  schedule: "15 */3 * * *",
  onRelease: false,
  lane: "repos",
  tracked: true,
};

export const deps: Job = {
  id: "deps",
  name: "Dependencies",
  description:
    "Read each repository's dependency updater config and plan the groups of updates it would open, with who owns each, then apply, check and push them in the repositories set to apply",
  schedule: "0 */6 * * *",
  onRelease: false,
  lane: "repos",
  tracked: true,
  fanOut: true,
};

export const ci: Job = {
  id: "ci",
  name: "CI",
  description:
    "Read the latest CI on each repository's default branch: run the checks of a red one here and fail with both, so a heal fixes it forward",
  schedule: "30 */3 * * *",
  onRelease: false,
  lane: "checks",
  tracked: true,
};

export const watch: Job = {
  id: "watch",
  name: "Watch",
  description:
    "Read what landed on each tracked repository's default branch, by anyone, for the inbox: your commits, merged updates and anything else outside Upkeep's own runs",
  schedule: "45 * * * *",
  onRelease: false,
  lane: "quick",
  tracked: false,
};

export const timeline: Job = {
  id: "timeline",
  name: "Activity",
  description:
    "Read what happened on GitHub for the Activity page: everyone's issues, pull requests, reviews, comments and releases in the tracked repositories, yours anywhere, and others' on your issues and pull requests",
  schedule: "*/15 * * * *",
  onRelease: false,
  lane: "quick",
  tracked: false,
};

export const skillConsumers: Job = {
  id: "skill-consumers",
  name: "Skill consumers",
  description:
    "Sync the shared skills into the repositories listed in the skills repository's consumers.yml",
  schedule: "25 */3 * * *",
  onRelease: false,
  lane: "repos",
  tracked: false,
};

export const skillUpdates: Job = {
  id: "skill-updates",
  name: "Skill updates",
  description:
    "Check the shared skills against their upstreams and tools, pushing the updates that need no review and giving the rest to an agent to hold for your approval",
  schedule: "40 * * * *",
  onRelease: false,
  lane: "repos",
  tracked: false,
};

export const skillChange: Job = {
  id: "skill-change",
  name: "Skill change",
  description:
    "Have an agent change a skill and hold its patch for your approval, or land, revise or start again on a held change",
  schedule: null,
  onRelease: false,
  lane: "agent",
  tracked: false,
};

export const wiki: Job = {
  id: "wiki",
  name: "Wiki",
  description:
    "File what agents and you sent into the wiki, keeping its pages, index and log in step",
  // Sending an entry queues a run; this catches one whose run was lost
  schedule: "*/30 * * * *",
  onRelease: false,
  // Its own lane, which doesn't free while the agent works, so one run files
  // at a time and none waits behind a heal, a review or a survey
  lane: "wiki",
  tracked: false,
};

export const wikiSurvey: Job = {
  id: "wiki-survey",
  name: "Wiki survey",
  description:
    "On request, have an agent read a repository whole, its code, docs, commits and pull requests, and write its pages in the wiki and the pages of the sources it uses, marking what it couldn't find as gaps to fill",
  // Only when it's needed: an agent asks for one after a change that
  // reshapes a repository, or you do, as a survey costs a long agent session.
  // Run without a repository, it surveys each one tracked for it
  schedule: null,
  onRelease: false,
  // A lane of its own, so filing never waits behind an hour-long survey, and
  // surveys of different repositories run side by side. Each lands its pages
  // by rebasing onto what the others pushed meanwhile.
  lane: "survey",
  tracked: true,
  fanOut: true,
};

export const change: Job = {
  id: "change",
  name: "Change",
  description:
    "On request, have one agent make the same change across several repositories in one session, checking and pushing each",
  schedule: null,
  onRelease: false,
  lane: "agent",
  tracked: false,
};

export const assist: Job = {
  id: "assist",
  name: "Assist",
  description:
    "On request, have an agent in a VM of its own draft a comment for an issue or pull request, held for your approval before timmo001-bot posts it",
  schedule: null,
  onRelease: false,
  lane: "agent",
  tracked: false,
};

export const catchUp: Job = {
  id: "catch-up",
  name: "Catch up",
  description:
    "Sort what changed since you last caught up into areas for the Catch up page, shortly after each read of activity",
  schedule: "5,20,35,50 * * * *",
  onRelease: false,
  lane: "quick",
  tracked: false,
};

export const report: Job = {
  id: "report",
  name: "Report",
  description:
    "Run a configured report (structured code/GitHub scanners or an agent investigation), save its entry to the Reports dashboard and post a summary to the Inbox",
  schedule: null,
  onRelease: false,
  lane: "checks",
  tracked: false,
};

export const attention: Job = {
  id: "attention",
  name: "Attention",
  description:
    "Read the pull requests, issues and notifications that involve you, and the open ones on tracked repositories, for the Attention page",
  schedule: "*/15 * * * *",
  onRelease: false,
  lane: "quick",
  tracked: false,
};

export const attentionContext: Job = {
  id: "attention-context",
  name: "Attention context",
  description:
    "Ask an agent for a note on each Attention item that changed, and what to do about your comments",
  schedule: "0 */3 * * *",
  onRelease: false,
  lane: "quick",
  tracked: false,
};

export const attentionReview: Job = {
  id: "attention-review",
  name: "Attention review",
  description:
    "Ask an agent for a write-up of each pull request in the review queue that has a new commit: what you'd be signing off, what its description leaves out, and whether a maintainer's call comes first",
  schedule: "30 * * * *",
  onRelease: false,
  lane: "quick",
  tracked: false,
};

export const shepherd: Job = {
  id: "shepherd",
  name: "Shepherd",
  description:
    "Read what happened on the pull requests Shepherd looks after, from your notifications and the App's events: failed checks, reviews, comments and conflicts, and which merged, closed or opened",
  schedule: "*/5 * * * *",
  onRelease: false,
  lane: "quick",
  tracked: false,
};

export const shepherdFix: Job = {
  id: "shepherd-fix",
  name: "Shepherd fix",
  description:
    "Fix what came in on one of Shepherd's pull requests, in its own worktree from a copy of the session it was pushed from: code alone where no agent is needed, then an agent that picks the fix's row, pushing what the pull request's setting lets it",
  schedule: null,
  onRelease: false,
  lane: "agent",
  tracked: false,
};

export const command: Job = {
  id: "command",
  name: "Command",
  description:
    "Do one thing the dashboard asks, such as mark a notification read or start an agent",
  schedule: null,
  onRelease: false,
  lane: "command",
  tracked: false,
};

/**
 * The `dot up` stages the machine jobs run, which a worker's settings list
 * to say which it runs.
 */
export const Stage = Schema.Literals([
  "dotfiles",
  "skills",
  "repos",
  "tools",
  "plugins",
  "first-party",
  "containers",
  "gh",
  "packages",
  "system",
  "clean",
]);

export type Stage = typeof Stage.Type;

/**
 * A machine job: one `dot up` stage, run headless on each live worker that
 * runs it so each machine keeps itself current without `dot up`. Its ID is
 * the stage and its name the command it runs. An opt-in stage only runs on
 * the workers that list it.
 */
const machine = (
  stage: Stage,
  description: string,
  schedule: string,
  options: { readonly optIn?: boolean } = {},
): Job => ({
  id: stage,
  name: `dot up ${stage}`,
  description: `${description}, on each worker that runs it, through \`dot up ${stage}\``,
  schedule,
  onRelease: false,
  lane: "machine",
  tracked: false,
  machine: true,
  stage,
  ...(options.optIn === true && { optIn: true }),
});

export const upDotfiles = machine(
  "dotfiles",
  "Pull the dotfiles, rebuild dot and stow what changed",
  "5 * * * *",
);

export const upSkills = machine(
  "skills",
  "Move the shared skills to the latest main and relink them, reloading agents when they changed",
  "50 * * * *",
);

export const upRepos = machine(
  "repos",
  "Pull the tracked repositories that are behind and have no work in progress",
  "20,50 * * * *",
);

export const upTools = machine(
  "tools",
  "Install and upgrade mise tools",
  "10 5 * * *",
);

export const upPlugins = machine(
  "plugins",
  "Update the Pi, Plannotator and OpenCode plugins, reloading agents when they changed",
  "20 5 * * *",
);

export const upFirstParty = machine(
  "first-party",
  "Upgrade the packages from the signed first-party Arch repository without a password, and restart the services still running an old binary",
  "35 * * * *",
);

// Not opt-in: on a machine without containers the stage has nothing to do
export const upContainers = machine(
  "containers",
  "Update containers to their newest images and prune old ones",
  "0 2 * * *",
);

// Opt-in, since only some machines' dot has the stage, a server's for now.
// The rule reads the stage name as a gh command; nothing is spawned here.
// oxlint-disable-next-line timmo-effect/no-raw-gh
export const upGh = machine(
  "gh",
  "Install missing gh extensions and upgrade the rest",
  "5 2 * * *",
  { optIn: true },
);

export const upPackages = machine(
  "packages",
  "Install the listed packages that aren't installed",
  "10 2 * * *",
  { optIn: true },
);

export const upSystem = machine(
  "system",
  "Upgrade system packages and remove what's no longer needed",
  "15 2 * * *",
  { optIn: true },
);

export const upClean = machine(
  "clean",
  "Remove old caches and logs",
  "50 2 * * *",
  { optIn: true },
);

/** The machine jobs, in the order a worker catching up runs them. */
export const machineJobs: ReadonlyArray<Job> = [
  upDotfiles,
  upSkills,
  upRepos,
  upTools,
  upPlugins,
  upFirstParty,
  upContainers,
  upGh,
  upPackages,
  upSystem,
  upClean,
];

/**
 * Whether a worker runs a job, by what it told the server: a job that isn't a
 * machine job unless it only keeps its machine current or leaves the job out
 * of the jobs it takes, a machine job whose stage it lists, or, for an older
 * worker that doesn't say, every machine job but the opt-in ones.
 */
export const runsOn = (job: Job, machine: WorkerMachine | undefined) => {
  if (job.stage === undefined)
    return (
      machine?.only !== true &&
      (machine?.jobs === undefined || machine.jobs.includes(job.id))
    );

  if (machine === undefined) return job.optIn !== true;

  return machine.stages.includes(job.stage);
};

/**
 * Whether a run of a job can be narrowed to one repository: the jobs that
 * work on the repositories tracked for them, and watch, which reads every
 * tracked repository.
 */
export const scopable = (job: Job) =>
  job.tracked || job.trackedAs !== undefined || job.id === watch.id;

/**
 * The job a repository has to be tracked for to be worked on by this one: the
 * job itself, the one it borrows (`trackedAs`), or none, for a job that
 * works on every tracked repository or none.
 */
export const trackingJob = (job: Job) =>
  job.trackedAs ?? (job.tracked ? job.id : null);

export const jobs: ReadonlyArray<Job> = [
  releases,
  unreleased,
  watch,
  timeline,
  attention,
  labels,
  bump,
  heal,
  notifications,
  stalledUpdates,
  drift,
  driftReview,
  sources,
  sourceReview,
  sourcesReview,
  proposal,
  branchDrift,
  sync,
  deps,
  ci,
  skillConsumers,
  skillUpdates,
  skillChange,
  wiki,
  wikiSurvey,
  change,
  assist,
  catchUp,
  report,
  attentionContext,
  attentionReview,
  shepherd,
  shepherdFix,
  command,
  ...machineJobs,
];

/**
 * Whether a job only runs for a release, so a run of it without one, queued
 * or run again, fails at once.
 */
export const needsRelease = (id: string) =>
  jobs.some((job) => job.id === id && job.onRelease);
