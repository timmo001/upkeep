/**
 * Message starters for the chat box, picked from its + menu: one fills the box
 * and never sends. They're in the one shape Just ask's starters can share, so
 * both pages offer the same list.
 */
import type { Flow } from "@upkeep/api/work/Schema";
import {
  phCalendarBlank,
  phCamera,
  phDotsThree,
  phHardDrives,
  phHouse,
  phLightbulb,
  phNotePencil,
  phPackage,
  phQuestion,
  phSun,
  phTelevisionSimple,
  phThermometerSimple,
  phTray,
  phWifiHigh,
  phWrench,
} from "../icons.ts";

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
  /** The path of its icon, where its list draws one of its own. */
  readonly icon?: string;
  /** Choices to pick between, each with its own text. */
  readonly subitems?: ReadonlyArray<Choice>;
}

interface Choice {
  readonly label: string;
  readonly text: string;
  readonly icon?: string;
  readonly description?: string;
}

/** A Just ask starter whose last choice is its own text, to carry on from. */
const withOther = (
  starter: Omit<Template, "group" | "subitems">,
  choices: ReadonlyArray<Choice>,
): Template => ({
  ...starter,
  group: "More ideas",
  subitems: [
    ...choices,
    { label: "Something else", icon: phDotsThree, text: starter.text },
  ],
});

const cameras: Choice = {
  label: "Cameras",
  icon: phCamera,
  text: "The cameras aren't working. ",
};

const homeAssistant: Choice = {
  label: "Home Assistant",
  icon: phHouse,
  text: "Home Assistant isn't working. ",
};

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
  // Just ask's starters. A light user reads the home ones, so they never name
  // what answers or what runs it
  withOther(
    {
      id: "home-broken",
      title: "Something isn't working",
      description: "Cameras, Wi-Fi, TV",
      icon: phWrench,
      scope: "simple-home",
      text: "Something isn't working: ",
    },
    [
      cameras,
      homeAssistant,
      {
        label: "Internet or Wi-Fi",
        icon: phWifiHigh,
        text: "The Wi-Fi isn't working. ",
      },
      {
        label: "TV",
        icon: phTelevisionSimple,
        text: "The TV isn't working. ",
      },
    ],
  ),
  withOther(
    {
      id: "home-ask",
      title: "Ask about…",
      description: "The door, a delivery, today",
      icon: phQuestion,
      scope: "simple-home",
      text: "I'd like to know ",
    },
    [
      {
        label: "What happened today",
        icon: phHouse,
        text: "What happened at home today?",
      },
      {
        label: "Who's been at the door",
        icon: phCamera,
        text: "Who's been at the door ",
      },
      { label: "A delivery", icon: phPackage, text: "Did a delivery come " },
      {
        label: "Heating",
        icon: phThermometerSimple,
        text: "Why is the heating ",
      },
    ],
  ),
  withOther(
    {
      id: "user-broken",
      title: "Something isn't working",
      description: "Cameras, network, server",
      icon: phWrench,
      scope: "simple-user",
      text: "Something isn't working: ",
    },
    [
      { ...cameras, description: "Kestrel" },
      homeAssistant,
      {
        label: "Network",
        icon: phWifiHigh,
        text: "The network isn't working. ",
      },
      {
        label: "Server",
        icon: phHardDrives,
        text: "The server isn't working. ",
      },
    ],
  ),
  withOther(
    {
      id: "user-ask",
      title: "Ask about…",
      description: "What needs you, what changed",
      icon: phQuestion,
      scope: "simple-user",
      text: "I'd like to know ",
    },
    [
      { label: "What needs me", icon: phTray, text: "What needs me today?" },
      {
        label: "What changed",
        icon: phSun,
        text: "What changed since yesterday?",
      },
      {
        label: "The house",
        icon: phHouse,
        text: "What happened at home today?",
      },
    ],
  ),
  {
    id: "user-note",
    title: "Note this…",
    description: "An idea, a to-do, a bug",
    icon: phNotePencil,
    group: "More ideas",
    scope: "simple-user",
    text: "Note this: ",
    subitems: [
      { label: "Idea", icon: phLightbulb, text: "Idea: " },
      { label: "To-do", icon: phCalendarBlank, text: "To do: " },
      { label: "Bug", icon: phWrench, text: "I found a bug: " },
    ],
  },
];
