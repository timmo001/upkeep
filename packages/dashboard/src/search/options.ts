/**
 * The command menu's index, pure so a property test can build it without a
 * page: the dashboard's sheets, coordinators, the agents running under them,
 * open work, held decisions, wiki pages, automations and the Log rows a typed
 * query found, plus a few safe actions, each a command menu option weighted
 * by its kind and state, with a chip for each kind to narrow the list to it.
 * Groundwork's ranking does the rest. A pasted GitHub link gets the places it
 * has in Upkeep, pinned above everything.
 *
 * An option's value is `<kind>:<id>`; `parseCommand` reads it back, so the
 * element that feeds the menu and the menu's `pick` handler agree on one
 * spelling.
 */
import type { CommandChip } from "@timmo001/groundwork-ui/gw-command-menu.ts";
import type { OptionItem } from "@timmo001/groundwork-ui/gw-option-list.ts";
import {
  phArrowSquareOut,
  phBooks,
  phBriefcase,
  phChatCircle,
  phChatTeardropDots,
  phClockCounterClockwise,
  phFileText,
  phGearSix,
  phGitCommit,
  phGitPullRequest,
  phCpu,
  phHouse,
  phPalette,
  phPlay,
  phRobot,
  phSquaresFour,
  phTray,
  phUser,
} from "../icons.ts";
import { capitalised } from "../sessions/title.ts";
import { answering } from "@upkeep/api/held/order";
import { sheetName } from "@upkeep/api/pull-requests";
import { marksUrgent } from "../decisions/view.ts";
import { keyOf, shortRef } from "../commits/view.ts";
import { githubTargetOf, repoLinkOf } from "../shell/github-link.ts";
import { type Marks, markFor } from "../shell/marks.ts";

/** The kinds of thing it finds, each a group, in the order they show. */
type Kind =
  | "sheets"
  | "coordinators"
  | "agents"
  | "decisions"
  | "work"
  | "automations"
  | "wiki"
  | "log"
  | "actions";

const kinds: ReadonlyArray<Kind> = [
  "sheets",
  "coordinators",
  "agents",
  "decisions",
  "work",
  "automations",
  "wiki",
  "log",
  "actions",
];

const groups: Record<Kind, string> = {
  sheets: "Sheets",
  coordinators: "Coordinators",
  agents: "Agents",
  decisions: "Decisions",
  work: "Work",
  automations: "Automations",
  wiki: "Wiki",
  log: "Log",
  actions: "Actions",
};

const kindIcon: Record<Kind, string> = {
  sheets: phSquaresFour,
  coordinators: phChatCircle,
  agents: phRobot,
  decisions: phTray,
  work: phBriefcase,
  automations: phGearSix,
  wiki: phBooks,
  log: phClockCounterClockwise,
  actions: phPlay,
};

/** The menu's chips, one per kind in the order the groups show; the menu leaves out those with nothing in them. */
export const searchChips: ReadonlyArray<CommandChip> = kinds.map((kind) => ({
  value: kind,
  label: groups[kind],
  icon: kindIcon[kind],
}));

/** The group a pasted link's places show under. */
export const linkGroup = "This link";

const sheetIcon = new Map([
  ["just-ask", phChatTeardropDots],
  ["decisions", phTray],
  ["pull-requests", phGitPullRequest],
  ["commits", phGitCommit],
  ["work", phBriefcase],
  ["automations", phGearSix],
  ["settings", phGearSix],
  ["activity", phClockCounterClockwise],
]);

/** A sheet's icon, in the command menu and the left column's list of sheets alike. */
export const sheetIconOf = (id: string) => sheetIcon.get(id) ?? phSquaresFour;

/** What marks Decisions while anything needs the user: the count the header shows, in a warning chip, and nothing on the other sheets. */
export const needsChip = (id: string, needs: number) =>
  id === "decisions" && needs > 0
    ? {
        chip: String(needs),
        chipTone: "warning" as const,
        chipLabel: `${needs} need you`,
      }
    : {};

/** What a picked option asks for. */
export type CommandKind =
  | "sheet"
  | "machines"
  | "home"
  | "coordinator"
  | "session"
  | "held"
  | "work"
  | "automation"
  | "wiki"
  | "log"
  | "run"
  | "ask"
  | "theme"
  | "mode"
  | "link"
  | "item";

export interface Command {
  readonly kind: CommandKind;
  readonly id: string;
}

const commandKinds: ReadonlySet<string> = new Set<CommandKind>([
  "sheet",
  "machines",
  "home",
  "coordinator",
  "session",
  "held",
  "work",
  "automation",
  "wiki",
  "log",
  "run",
  "ask",
  "theme",
  "mode",
  "link",
  "item",
]);

const isCommandKind = (kind: string): kind is CommandKind =>
  commandKinds.has(kind);

export const commandValue = (command: Command) =>
  `${command.kind}:${command.id}`;

/** What an option's value asks for, or nothing for a value this index didn't make. */
export const parseCommand = (value: string): Command | undefined => {
  const at = value.indexOf(":");
  const kind = value.slice(0, at);
  const id = value.slice(at + 1);

  return at > 0 && id !== "" && isCommandKind(kind) ? { kind, id } : undefined;
};

const optionOf = (
  command: Command,
  kind: Kind,
  option: Omit<OptionItem, "value" | "group" | "weight">,
  weight: number,
) => ({
  kind,
  option: {
    ...option,
    value: commandValue(command),
    group: groups[kind],
    weight,
  },
});

type Tone = OptionItem["chipTone"];

/** The fields of each record the index reads, as plain strings so a test builds them without the API's brands. */
export interface SearchData {
  readonly sheets: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
  }>;
  /** Each coordinator's mark, beside its name; letters for one with none yet. */
  readonly marks?: Marks | undefined;
  /** The sheet open, or the coordinator selected, to rank first. */
  readonly here: {
    readonly sheet?: string | undefined;
    readonly coordinator?: string | undefined;
  };
  readonly coordinators: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly remit: { readonly repos: ReadonlyArray<string> };
  }>;
  readonly sessions: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly role: string;
    readonly state: string;
    readonly owner: { readonly coordinator: string };
  }>;
  /** How many things need him, the one count the header shows (`needCount`): open held items and unread handovers. */
  readonly needs: number;
  readonly held: ReadonlyArray<{
    readonly id: string;
    readonly kind: string;
    readonly coordinator: string;
    readonly title: string;
    readonly summary: string;
    readonly urgent: boolean;
    readonly withCoordinator?: unknown;
    readonly about: {
      readonly repo?: string | undefined;
      readonly number?: number | undefined;
    };
  }>;
  readonly work: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly kind: string;
    readonly state: string;
    readonly repos: ReadonlyArray<string>;
    readonly links: ReadonlyArray<{
      readonly _tag: string;
      readonly url?: string | undefined;
    }>;
  }>;
  readonly wiki: ReadonlyArray<{
    readonly path: string;
    readonly title: string;
    readonly kind: string;
    readonly summary: string;
  }>;
  readonly automations: ReadonlyArray<{
    readonly enabled: boolean;
    readonly definition: {
      readonly id: string;
      readonly title: string;
      readonly description: string;
      readonly steps: ReadonlyArray<{ readonly _tag: string }>;
    };
  }>;
  /** The Log rows the typed query found. */
  readonly log: ReadonlyArray<{
    readonly id: string;
    readonly kind: string;
    readonly text: string;
    readonly level: string;
  }>;
  readonly themes: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
  }>;
}

export const noData: SearchData = {
  sheets: [],
  here: {},
  coordinators: [],
  sessions: [],
  needs: 0,
  held: [],
  work: [],
  wiki: [],
  automations: [],
  log: [],
  themes: [],
};

/** Steps whose input a run by hand has to be told, so it asks in the Automations sheet instead of queueing blind. */
const bound: ReadonlySet<string> = new Set([
  "labels",
  "ci",
  "bump",
  "sync",
  "review",
]);

/** Whether a run by hand needs a repository, pull request or range to be given first. */
export const asksFirst = (steps: ReadonlyArray<{ readonly _tag: string }>) =>
  steps.some((step) => bound.has(step._tag));

const sessionTone = new Map<string, Tone>([
  ["starting", "info"],
  ["running", "success"],
  ["waiting", "warning"],
  ["compacting", "info"],
  ["idle", "neutral"],
]);

const modes = [
  { id: "auto", label: "Auto" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
  { id: "darker", label: "Darker" },
] as const;

const aboutWeight = 1.6;
const needsYouWeight = 1.3;

// Low enough that a live agent whose name holds the words always comes first
const endedWeight = 0.7;

/**
 * The menu's options: every group in a fixed order, Sheets first, with what
 * the page is on first in each group, as the list shows before anything is
 * typed. Ended agents come after the live ones, and finished work isn't
 * offered.
 */
export const searchOptions = (data: SearchData): ReadonlyArray<OptionItem> => {
  const names = new Map(
    data.coordinators.map((found) => [found.id, found.name]),
  );

  const nameOf = (id: string) => names.get(id) ?? id;

  // Where a row names a coordinator, its mark stands in for the kind's icon
  const markOf = (id: string) => markFor(data.marks, id, nameOf(id));

  const entries = [
    ...data.sheets.map((sheet) =>
      optionOf(
        { kind: "sheet", id: sheet.id },
        "sheets",
        {
          label: sheet.title,
          icon: sheetIconOf(sheet.id),
          ...needsChip(sheet.id, data.needs),
          keywords: [sheet.id, "sheet, open, go to"],
        },
        1.3 * (sheet.id === data.here.sheet ? aboutWeight : 1),
      ),
    ),

    // The one section of Settings looked up as often as a sheet
    ...(data.sheets.some((sheet) => sheet.id === "settings")
      ? [
          optionOf(
            { kind: "machines", id: "machines" },
            "sheets",
            {
              label: "Machines",
              icon: phCpu,
              description: "Settings, Machines",
              keywords: ["settings, load, memory, busy, stressed"],
            },
            data.here.sheet === "settings" ? aboutWeight : 1,
          ),
        ]
      : []),

    ...(data.coordinators.some((found) => found.id === "general")
      ? [
          optionOf(
            { kind: "home", id: "general" },
            "coordinators",
            {
              label: "Home",
              icon: phHouse,
              description: "General, where Upkeep starts",
            },
            1.25,
          ),
        ]
      : []),

    ...data.coordinators.map((found) =>
      optionOf(
        { kind: "coordinator", id: found.id },
        "coordinators",
        {
          label: found.name,
          icon: phChatCircle,
          mark: markOf(found.id),
          description: found.description,
          keywords: [found.id, "coordinator, chat", ...found.remit.repos],
        },
        1.2 * (found.id === data.here.coordinator ? aboutWeight : 1),
      ),
    ),

    ...data.sessions.map((session) => {
      const ended = session.state === "ended";

      return optionOf(
        { kind: "session", id: session.id },
        "agents",
        {
          label: capitalised(session.title),
          icon: phRobot,
          mark: markOf(session.owner.coordinator),
          description: `${session.role} · ${nameOf(session.owner.coordinator)}`,
          chip: session.state,
          chipTone: sessionTone.get(session.state) ?? "neutral",
          keywords: [session.id, session.role, "agent, session, worker"],
        },
        ended
          ? endedWeight
          : 1.1 *
              (session.owner.coordinator === data.here.coordinator
                ? aboutWeight
                : 1),
      );
    }),

    ...data.held
      .filter((item) => !answering(item))
      .map((item) =>
        optionOf(
          { kind: "held", id: item.id },
          "decisions",
          {
            label: item.title,
            icon: phTray,
            mark: markOf(item.coordinator),
            description: `${item.kind} · ${nameOf(item.coordinator)}`,
            ...(marksUrgent(item) && {
              chip: "urgent",
              chipTone: "danger" as const,
            }),
            keywords: [item.summary, "held, waiting on you, decide"],
          },
          1.2 * (marksUrgent(item) ? needsYouWeight : 1),
        ),
      ),

    ...data.work
      .filter((item) => item.state !== "done")
      .map((item) =>
        optionOf(
          { kind: "work", id: item.id },
          "work",
          {
            label: item.title,
            icon: phBriefcase,
            description: `${item.kind}, ${item.state}`,
            ...(item.state === "todo" && {
              chip: "needs you",
              chipTone: "warning" as const,
            }),
            keywords: [item.id, ...item.repos],
          },
          item.state === "todo" ? needsYouWeight : 1,
        ),
      ),

    ...data.automations.map((item) =>
      optionOf(
        { kind: "automation", id: item.definition.id },
        "automations",
        {
          label: item.definition.title,
          icon: phGearSix,
          description: item.definition.description,
          ...(!item.enabled && { chip: "off" }),
          keywords: [item.definition.id, "automation, schedule, trigger"],
        },
        0.9,
      ),
    ),

    ...data.wiki.map((page) =>
      optionOf(
        { kind: "wiki", id: page.path },
        "wiki",
        {
          label: page.title,
          icon: phBooks,
          description: `${page.kind} · ${page.path}`,
          keywords: [page.path, page.summary, "wiki page, what's known"],
        },
        0.9,
      ),
    ),

    ...data.log.map((entry) =>
      optionOf(
        { kind: "log", id: entry.id },
        "log",
        {
          label: entry.text,
          icon: phClockCounterClockwise,
          description: entry.kind,
          ...(entry.level !== "info" && {
            chip: entry.level,
            chipTone:
              entry.level === "error"
                ? ("danger" as const)
                : ("warning" as const),
          }),
        },
        0.7,
      ),
    ),

    ...data.automations
      .filter((item) => item.enabled)
      .map((item) =>
        optionOf(
          {
            kind: asksFirst(item.definition.steps) ? "ask" : "run",
            id: item.definition.id,
          },
          "actions",
          {
            label: `Run ${item.definition.title} by hand`,
            icon: phPlay,
            ...(asksFirst(item.definition.steps) && {
              description: "Asks what to run it on first",
            }),
            keywords: [item.definition.id, "start, trigger, queue a run"],
          },
          0.8,
        ),
      ),

    ...data.themes.map((theme) =>
      optionOf(
        { kind: "theme", id: theme.id },
        "actions",
        {
          label: `Theme: ${theme.label}`,
          icon: phPalette,
          keywords: ["change theme, colors, look, appearance"],
        },
        0.8,
      ),
    ),

    ...modes.map((mode) =>
      optionOf(
        { kind: "mode", id: mode.id },
        "actions",
        {
          label: `Mode: ${mode.label}`,
          icon: phPalette,
          keywords: ["light or dark mode, appearance, look"],
        },
        0.8,
      ),
    ),
  ];

  const rank = new Map(kinds.map((kind, index) => [kind, index]));

  return entries
    .map((built, index) => ({ ...built, index }))
    .toSorted(
      (a, b) =>
        (rank.get(a.kind) ?? 0) - (rank.get(b.kind) ?? 0) ||
        (b.option.weight ?? 1) - (a.option.weight ?? 1) ||
        a.index - b.index,
    )
    .map(({ option }) => option);
};

/**
 * For a pasted GitHub link, the places it has in Upkeep, pinned above
 * everything: the held items about it, the work that links to it (or, for a
 * repository, the work on it), its wiki page, the coordinator whose remit
 * holds the repository, and GitHub itself last. Anything else gives none.
 */
export const linkOptions = (
  query: string,
  data: SearchData,
): ReadonlyArray<OptionItem> => {
  const link = query.trim();
  const found = repoLinkOf(link);

  if (found === undefined) return [];

  const { owner, name } = found;
  const target = githubTargetOf(link);

  const page =
    target?.area === "pull-requests" ? target.params.item : undefined;

  const number = page?.slice(page.lastIndexOf("/") + 1);
  const repo = `${owner}/${name}`.toLowerCase();
  const wanted = link.toLowerCase().replace(/\/+$/, "");

  const pinned = (
    command: Command,
    option: Omit<OptionItem, "value" | "group" | "pinned">,
  ): OptionItem => ({
    ...option,
    value: commandValue(command),
    group: linkGroup,
    pinned: true,
  });

  return [
    ...(page === undefined
      ? []
      : [
          // `/issues/N` is a pull request's address too, so the sheet is what's named
          pinned(
            { kind: "item", id: page },
            {
              label: `Open in ${sheetName}`,
              icon: phGitPullRequest,
              description: `${owner}/${name}#${number}`,
            },
          ),
        ]),

    ...(target?.area === "commits"
      ? [
          pinned(
            { kind: "item", id: link },
            {
              label: "Open in Commits",
              icon: phGitCommit,
              description: keyOf(
                "commit" in target.params
                  ? {
                      ...target.params.commit,
                      sha: shortRef(target.params.commit.sha),
                    }
                  : target.params.range,
              ),
            },
          ),
        ]
      : []),

    ...data.held
      .filter(
        (item) =>
          !answering(item) &&
          item.about.repo?.toLowerCase() === repo &&
          (number === undefined || item.about.number === Number(number)),
      )
      .map((item) =>
        pinned(
          { kind: "held", id: item.id },
          { label: "Open in Decisions", icon: phTray, description: item.title },
        ),
      ),

    ...data.work
      .filter((item) =>
        number === undefined
          ? item.repos.some((entry) => entry.toLowerCase() === repo)
          : item.links.some(
              (each) => each.url?.toLowerCase().replace(/\/+$/, "") === wanted,
            ),
      )
      .map((item) =>
        pinned(
          { kind: "work", id: item.id },
          {
            label: "Open the work",
            icon: phBriefcase,
            description: item.title,
          },
        ),
      ),

    ...data.wiki
      .filter((page) => page.path.toLowerCase().endsWith(`/${repo}`))
      .map((page) =>
        pinned(
          { kind: "wiki", id: page.path },
          {
            label: "Open its wiki page",
            icon: phFileText,
            description: page.title,
          },
        ),
      ),

    ...data.coordinators
      .filter((found) =>
        found.remit.repos.some((entry) => entry.toLowerCase() === repo),
      )
      .map((found) =>
        pinned(
          { kind: "coordinator", id: found.id },
          {
            label: `Chat with ${found.name}`,
            icon: phUser,
            mark: markFor(data.marks, found.id, found.name),
            description: "Its remit holds this repository",
          },
        ),
      ),

    pinned(
      { kind: "link", id: link },
      {
        label: "Open on GitHub",
        icon: phArrowSquareOut,
        description: link.replace(/^https?:\/\/(?:www\.)?github\.com\//i, ""),
      },
    ),
  ];
};

/** The icon the jump button shows for where you are: a sheet's, or the chat's. */
export const hereIcon = (sheet: string | undefined) =>
  sheet === undefined ? phChatCircle : sheetIconOf(sheet);
