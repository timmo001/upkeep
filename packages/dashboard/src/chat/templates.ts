/**
 * Message starters for the chat box: picking one fills the box and never
 * sends. They live here with no menu yet, in the one shape Just ask's
 * starters can share, so both pages offer the same list.
 */
import type { Flow } from "@upkeep/api/work/Schema";

export interface Template {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly group: string;
  /** Which page or chat offers it. */
  readonly scope: "coordinator" | "project" | "simple-home" | "simple-user";
  /** What lands in the box; one ending in a space is carried on by typing. */
  readonly text: string;
  /** The work's flow it asks for, where it isn't the default. */
  readonly flow?: Partial<Flow>;
  /** Ids of the skills to attach with it. */
  readonly skills?: ReadonlyArray<string>;
  /** Choices to pick between, each with its own text. */
  readonly subitems?: ReadonlyArray<{
    readonly label: string;
    readonly text: string;
  }>;
}

export const templates: ReadonlyArray<Template> = [
  {
    id: "concepts",
    title: "Give me concepts",
    description: "A few designs to pick from before anything is built",
    group: "Plan",
    scope: "coordinator",
    text: "Give me 4 or 5 concepts for ",
  },
  {
    id: "research-first",
    title: "Research before we decide",
    description: "Look into it fully before planning or building",
    group: "Plan",
    scope: "coordinator",
    text: "Research this before we plan or build anything: ",
    flow: { research: "full" },
  },
  {
    id: "interview",
    title: "Interview me first",
    description: "Settle the design one question at a time",
    group: "Plan",
    scope: "coordinator",
    text: "Interview me one question at a time to settle the design before planning: ",
    skills: ["interview"],
  },
  {
    id: "quick-fix",
    title: "Quick fix",
    description: "Skip the research and make a small change directly",
    group: "Build",
    scope: "coordinator",
    text: "Small change, skip research and do it directly: ",
    flow: { research: "none", agents: "one", review: true },
  },
  {
    id: "investigate",
    title: "Fix a bug or failure",
    description: "Find why it broke, then fix it",
    group: "Build",
    scope: "coordinator",
    text: "Investigate why this broke and fix it: ",
  },
  {
    id: "commit-only",
    title: "Commit only, don't push",
    description: "Hold the push until you say",
    group: "Build",
    scope: "coordinator",
    text: "Build and review this, commit only and hold the push until I say: ",
    flow: { push: "commit-only" },
  },
  {
    id: "needs-me",
    title: "What needs me?",
    description: "Decisions, waiting work, open questions and pull requests",
    group: "Check",
    scope: "coordinator",
    text: "What needs me right now? Summarise open Decisions, todo work, open Inbox questions, and my PR queue.",
  },
  {
    id: "status",
    title: "What changed?",
    description: "What's running, what landed and what's stuck",
    group: "Check",
    scope: "coordinator",
    text: "Give me a quick update on what's running, what landed since yesterday, and anything stuck.",
  },
  {
    id: "automation",
    title: "Create an automation",
    description: "Something that runs on a schedule or an event",
    group: "Hand off",
    scope: "coordinator",
    text: "Create an automation that ",
  },
  {
    id: "hand-over",
    title: "Hand over",
    description: "Pass this to another coordinator",
    group: "Hand off",
    scope: "coordinator",
    text: "Hand this over to ",
  },
  {
    id: "project-bug",
    title: "Investigate and fix a bug",
    description: "Root cause and a proposed fix before any edit",
    group: "Build",
    scope: "project",
    text: "Investigate this bug, find the root cause in the code, and propose a fix before editing: ",
    skills: ["diagnose"],
  },
  {
    id: "implement",
    title: "Implement a change",
    description: "Build it, run the checks and say what was verified",
    group: "Build",
    scope: "project",
    text: "Implement the following change, run the relevant checks, and report what you verified: ",
  },
  {
    id: "simplify",
    title: "Simplify or clean up",
    description: "Less code, the same behaviour",
    group: "Build",
    scope: "project",
    text: "Simplify this code without changing behaviour: remove unnecessary variables, dead code, or overengineering: ",
    skills: ["cleanup-unnecessary-variables", "remove-single-use-functions"],
  },
  {
    id: "review-changes",
    title: "Review my changes",
    description: "Bugs, edge cases and conventions in what's uncommitted",
    group: "Check",
    scope: "project",
    text: "Review the uncommitted changes on this branch for bugs, edge cases, and convention issues.",
    skills: ["code-review"],
  },
  {
    id: "review-comments",
    title: "Address review comments",
    description: "Check each unresolved thread and fix the real ones",
    group: "Check",
    scope: "project",
    text: "Read the unresolved review threads on this branch's PR, validate each against the code, and fix the real ones.",
  },
  {
    id: "commit",
    title: "Check and commit",
    description: "Run the checks, then commit without pushing",
    group: "Check",
    scope: "project",
    text: "Run the affected checks and tests, then split the changes into coherent commits (don't push).",
  },
  {
    id: "trace",
    title: "Explain how this works",
    description: "A read-only walk through the code, with paths and lines",
    group: "Check",
    scope: "project",
    text: "Trace how this works in the codebase with exact file paths and line numbers: ",
  },
  {
    id: "release",
    title: "Prepare a release",
    description: "What changed since the last tag, and draft notes",
    group: "Hand off",
    scope: "project",
    text: "Check what changed since the last tag, draft release notes in Groundwork format, and flag any blockers.",
    skills: ["groundwork-release-notes"],
  },
];
