/**
 * The Settings sheet's sections and every setting in them, for the section
 * list and for finding one setting by its label or help text across all of
 * them. The labels and help are the ones the fields are drawn with, so what a
 * search matches is what the page says. Pure, and property-tested.
 */
import {
  phArchive,
  phBell,
  phBrain,
  phChatCircle,
  phClock,
  phCpu,
  phLink,
  phRobot,
  phCheck,
} from "../icons.ts";
import { roles } from "./form.ts";

export const sectionIds = [
  "times",
  "models",
  "chat",
  "coordinators",
  "answers",
  "access",
  "machines",
  "backups",
  "notifications",
] as const;

export type SectionId = (typeof sectionIds)[number];

export const isSection = (value: unknown): value is SectionId =>
  sectionIds.some((id) => id === value);

export interface Section {
  readonly title: string;
  /** What is in it, in a line, under its name in the list. */
  readonly hint: string;
  readonly icon: string;
}

export const sections: Readonly<Record<SectionId, Section>> = {
  times: {
    title: "Times and rules",
    hint: "Checks, work time, what Upkeep follows and requests from home",
    icon: phClock,
  },
  models: {
    title: "Models",
    hint: "Ordered models per role, and coordinator and repository overrides",
    icon: phBrain,
  },
  chat: {
    title: "Chat",
    hint: "Tool details and live replies on this device",
    icon: phChatCircle,
  },
  coordinators: {
    title: "Coordinators",
    hint: "Name, description and remit of each",
    icon: phRobot,
  },
  answers: {
    title: "Saved answers",
    hint: "Lasting answers to permission requests, with Remove",
    icon: phCheck,
  },
  access: {
    title: "Tokens and pairing",
    hint: "Issue or revoke a token, pair a device, person or Home Assistant",
    icon: phLink,
  },
  machines: {
    title: "Machines",
    hint: "Each machine's load and limits",
    icon: phCpu,
  },
  backups: {
    title: "Backups",
    hint: "Back up now, and the ones kept",
    icon: phArchive,
  },
  notifications: {
    title: "Notifications",
    hint: "Devices and computers, and which groups each gets",
    icon: phBell,
  },
};

/** One setting a person can look for: what it is called, what it does, and where it is. */
export interface Setting {
  /** What marks it on the page: the `data-find` of its field. */
  readonly id: string;
  readonly section: SectionId;
  readonly label: string;
  readonly help: string;
  /** A coordinator's own setting: the one to pick in Coordinators first. */
  readonly coordinator?: string;
}

interface Named {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

const entry = (
  id: string,
  label: string,
  help: string,
  section: SectionId = "times",
): Setting => ({ id, section, label, help });

/** What each group of pushes is for, beside its switch. */
export const categoryHelp = {
  permissions: "An agent is waiting for you to allow something.",
  decisions: "Something needs your answer.",
  failures: "A run or a check failed.",
  live: "Live updates while work runs.",
  reports: "The daily summary and landing reports.",
} as const;

/** The first line of a description, for a result's help. */
const firstLine = (text: string) => text.split("\n", 1)[0]?.trim() ?? "";

/** Every setting there is, for the coordinators and the kind of device it is drawn on. */
export const settingsOf = (
  coordinators: ReadonlyArray<Named>,
  app: boolean,
): ReadonlyArray<Setting> => [
  entry(
    "check-on",
    "Decision check",
    "Check what is waiting on you on the schedule below.",
  ),
  entry(
    "check-cron",
    "Check schedule (cron)",
    "When the decision check runs, as a cron expression.",
  ),
  entry(
    "batch-entries",
    "Wiki batch: entries",
    "Wiki decision changes reach a coordinator at this many entries.",
  ),
  entry(
    "batch-hours",
    "Wiki batch: hours",
    "Or after this many hours, whichever comes first.",
  ),
  entry(
    "follows",
    "The personal and work split follows work time",
    "The split's default is work time, as set under Work days.",
  ),
  entry(
    "day-mon",
    "Work days",
    "The days of the week that count as work time.",
  ),
  entry(
    "start",
    "Work starts",
    "When your working day starts, in the server's time.",
  ),
  entry(
    "end",
    "Work ends",
    "When your working day ends, in the server's time.",
  ),
  entry(
    "coordinator-machine",
    "Coordinators run on",
    "Every coordinator's session starts on this machine. A fresh session moves there, and its workers stay where they are.",
  ),
  entry(
    "opener",
    "Terminal opener (optional)",
    "The command the Herdr connector opens a terminal with.",
  ),
  entry(
    "fresh",
    "Fresh session after (days)",
    "A coordinator gets a fresh session once it is this many days old.",
  ),
  entry(
    "kept",
    "Backups kept",
    "How many local backups stay; the oldest beyond this are deleted.",
  ),
  entry(
    "repos",
    "Repositories Upkeep follows",
    "owner/repo, one per line. Every repository it follows; those in no remit show as unclaimed.",
  ),
  entry(
    "push-first",
    "Push first, review after",
    "owner/repo, one per line. Their agent changes push first and are reviewed after.",
  ),
  entry(
    "interests",
    "Catch-up interests",
    "One per line. What catch-up reads for you beyond your repositories.",
  ),
  entry("owner", "Your name", "Your messages on Just ask are known by it."),
  entry(
    "home-coordinator",
    "Answered by",
    "The coordinator that answers your messages on Just ask, light users and speakers.",
  ),
  entry(
    "owner-person",
    "Your Home Assistant person",
    "Optional. Says whether you're home when you write on Just ask.",
  ),
  entry(
    "speakers",
    "Speakers for replies",
    "Replies to a light user who is home are announced on these, from 08:00 to 21:00. None, and nothing is announced.",
  ),
  ...coordinators.map((found) =>
    entry(
      `space-${found.id}`,
      `${found.name}'s Herdr space`,
      "The Herdr workspace its visible sessions open in.",
    ),
  ),
  ...roles.map((role) =>
    entry(
      `role-${role}`,
      `Models for ${role}`,
      `The models every ${role} may run on, in order: the first that can take the job runs. Nothing here picks one for you.`,
      "models",
    ),
  ),
  ...coordinators.map((found) =>
    entry(
      `override-${found.id}`,
      `${found.name} model overrides (optional)`,
      "Lists for this coordinator and its workers in place of a role's global list. Rarely used.",
      "models",
    ),
  ),
  entry(
    "repo-overrides",
    "Repository model overrides (optional)",
    "Lists for one repository, in place of its coordinator's and the global ones.",
    "models",
  ),
  entry(
    "recommended-models",
    "Recommended models",
    "How each role's models and the best few others score on public rankings. Read-only; a role's Recommended button adds one to its list and you Save it.",
    "models",
  ),
  entry(
    "chat-display",
    "Thinking and tools",
    "How much of an assistant's work the chat shows: hidden, collapsed or expanded.",
    "chat",
  ),
  entry(
    "chat-stream",
    "Stream replies live",
    "Show a reply as it is written, instead of once it is complete.",
    "chat",
  ),
  ...coordinators.map((found): Setting => ({
    id: `coordinator-${found.id}`,
    section: "coordinators",
    label: found.name,
    help: firstLine(found.description),
    coordinator: found.id,
  })),
  entry(
    "name",
    "Coordinator name",
    "What a coordinator is called.",
    "coordinators",
  ),
  entry(
    "description",
    "Coordinator description",
    "What a coordinator is for.",
    "coordinators",
  ),
  entry(
    "worker-machines",
    "Workers' machines",
    "Where a coordinator's workers go, first on the list first. A worker started on a named machine goes there.",
    "coordinators",
  ),
  entry(
    "remit-repos",
    "Coordinator remit",
    "The repositories, owner globs, paths, machines and topics a coordinator handles.",
    "coordinators",
  ),
  entry(
    "saved-answers",
    "Remove a saved answer",
    "A lasting answer that lets an agent's permission request through.",
    "answers",
  ),
  entry(
    "token-name",
    "Issue a token",
    "A new token for the CLI, a plugin, a worker or the dashboard.",
    "access",
  ),
  entry("tokens", "Revoke a token", "Stop a token from working.", "access"),
  entry(
    "pair-scope",
    "Pair a phone, machine, light user or Home Assistant",
    "Start pairing: a code and a QR code to scan or type on the other device.",
    "access",
  ),
  entry(
    "machines",
    "Machines",
    "Each connected machine's load and what it's running, with the server's and dashboard's versions.",
    "machines",
  ),
  entry(
    "busy-memory",
    "Busy above memory %",
    "A machine using more memory than this takes nothing new.",
    "machines",
  ),
  entry(
    "busy-swap",
    "Busy above swap %",
    "A machine using more swap than this takes nothing new.",
    "machines",
  ),
  entry(
    "stressed-memory",
    "Stressed above memory %",
    "With swap also over its limit for a minute, the machine is flagged in red.",
    "machines",
  ),
  entry(
    "stressed-swap",
    "Stressed above swap %",
    "With memory also over its limit for a minute, the machine is flagged in red.",
    "machines",
  ),
  entry(
    "processor-waiting",
    "Busy above processor waiting %",
    "Busy once programs have waited for the processor this share of the time for 30 seconds.",
    "machines",
  ),
  entry(
    "opencode-answer",
    "Busy above OpenCode answer time (seconds)",
    "Busy once OpenCode has taken this long to answer for 30 seconds.",
    "machines",
  ),
  entry(
    "in-use-memory",
    "In use: busy above memory %",
    "Lower memory limit while you're actively using a desktop or laptop.",
    "machines",
  ),
  entry(
    "in-use-processor-waiting",
    "In use: busy above processor waiting %",
    "Lower waiting limit while you're actively using a desktop or laptop.",
    "machines",
  ),
  entry(
    "min-free-disk",
    "Minimum free disk (GB)",
    "A machine with less free space than this takes nothing new.",
    "machines",
  ),
  entry(
    "backup-now",
    "Back up now",
    "Make a backup of the server's store.",
    "backups",
  ),
  entry(
    "backups",
    "Backups",
    "The backups kept, and whether each passed its integrity check.",
    "backups",
  ),
  ...(app
    ? [
        entry(
          "app-address",
          "Server address",
          "The server this app opens. Change address switches it.",
          "notifications",
        ),
        entry(
          "phone-push",
          "Notifications on this phone",
          "Get notifications on this phone while Upkeep isn't open.",
          "notifications",
        ),
      ]
    : [
        entry(
          "device-name",
          "This device's name",
          "Shown in the list of devices. Defaults to This browser.",
          "notifications",
        ),
        entry(
          "subscribe-here",
          "Subscribe this device",
          "Get notifications in this browser while Upkeep isn't open.",
          "notifications",
        ),
      ]),
  entry(
    "subscriptions",
    "Devices and computers",
    "What gets notifications, and unsubscribing a device.",
    "notifications",
  ),
  entry(
    "desktop-popups",
    "Desktop pop-ups",
    "Turn them off for a laptop or other computer, or pick groups.",
    "notifications",
  ),
  ...Object.entries(categoryHelp).map(([category, help]) =>
    entry(
      `category-${category}`,
      `${category.charAt(0).toUpperCase()}${category.slice(1)} notifications`,
      help,
      "notifications",
    ),
  ),
];

const words = (query: string) =>
  query.toLowerCase().split(/\s+/).filter(Boolean);

/**
 * The settings a search finds: those whose label and help text hold every word
 * of it, the ones with the whole search at the start of their label first, then
 * those with every word in their label, then the rest, each in the order given.
 */
export const find = (
  query: string,
  settings: ReadonlyArray<Setting>,
): ReadonlyArray<Setting> => {
  const wanted = words(query);

  if (wanted.length === 0) return [];

  const whole = wanted.join(" ");

  const rank = (setting: Setting) => {
    const label = setting.label.toLowerCase();

    if (label.startsWith(whole)) return 0;

    if (wanted.every((word) => label.includes(word))) return 1;

    const text = `${label} ${setting.help.toLowerCase()}`;

    return wanted.every((word) => text.includes(word)) ? 2 : undefined;
  };

  return settings
    .flatMap((setting) => {
      const found = rank(setting);

      return found === undefined ? [] : [{ setting, found }];
    })
    .toSorted((a, b) => a.found - b.found)
    .map(({ setting }) => setting);
};
