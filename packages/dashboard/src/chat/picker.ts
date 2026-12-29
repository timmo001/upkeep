/**
 * The picker the chat box's + menu opens, `<upkeep-add-picker>`: a command
 * menu of commands, skills, templates or things in Upkeep. It only says what
 * was picked (`add-pick`), and the composer does it. The rows are plain
 * functions of what was read, so a list under the box can offer the same ones.
 */
import "@timmo001/groundwork-ui/define/gw-command-menu.ts";
import type {
  CommandChip,
  GwCommandMenu,
} from "@timmo001/groundwork-ui/gw-command-menu.ts";
import type { OptionItem } from "@timmo001/groundwork-ui/gw-option-list.ts";
import { UpkeepAction, type Catalog } from "@upkeep/api/sessions/Schema";
import { Schema } from "effect";
import { sectionLabel } from "@upkeep/api/pull-requests";
import { css, html, LitElement } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { capitalised } from "../sessions/title.ts";
import {
  phArrowClockwise,
  phArrowsInLineVertical,
  phBooks,
  phBriefcase,
  phDownloadSimple,
  phFileText,
  phGitCommit,
  phPencilSimple,
  phPlay,
  phPuzzlePiece,
  phSquaresFour,
  phTerminal,
  phTray,
} from "../icons.ts";
import {
  menuIcon,
  octIssueOpened,
  octPullRequest,
  octPullRequestDraft,
} from "../pull-requests/octicons.ts";
import {
  noData,
  parseCommand,
  searchOptions,
  sheetIconOf,
  type CommandKind,
} from "../search/options.ts";
import { byRepository, holdersOf, type Heading } from "./by-repository.ts";
import {
  commitPlace,
  pullPlace,
  type UpkeepData,
  type UpkeepListing,
} from "./from-upkeep.ts";
import type { PendingItem } from "./outbox.ts";
import { templates, type Template } from "./templates.ts";

export type Mode = "commands" | "skills" | "templates" | "upkeep";

export type Picked =
  | { readonly kind: "upkeep"; readonly action: UpkeepAction }
  | { readonly kind: "command"; readonly name: string }
  | { readonly kind: "skill"; readonly id: string; readonly name: string }
  | { readonly kind: "template"; readonly template: Template }
  | { readonly kind: "item"; readonly item: PendingItem };

export const itemIcons: Readonly<Record<PendingItem["kind"], string>> = {
  work: phBriefcase,
  pull: menuIcon(octPullRequest),
  issue: menuIcon(octIssueOpened),
  decision: phTray,
  wiki: phBooks,
  run: phPlay,
  commit: phGitCommit,
  view: phSquaresFour,
};

const draftIcon = menuIcon(octPullRequestDraft);

const kindLabel = { pull: "Pull requests", issue: "Issues" } as const;

const restLabel = {
  pull: "Other pull requests",
  issue: "Other issues",
} as const;

export interface Row extends OptionItem {
  readonly picks: Picked;
}

const own: Record<
  UpkeepAction,
  Pick<OptionItem, "label" | "description" | "icon">
> = {
  compact: {
    label: "Compact",
    description: "Summarise the chat so far to free up room",
    icon: phArrowsInLineVertical,
  },
  fresh: {
    label: "Start fresh",
    description: "Leave this session behind and start a new one",
    icon: phArrowClockwise,
  },
  rename: {
    label: "Rename",
    description: "Give this session another title",
    icon: phPencilSimple,
  },
  export: {
    label: "Export",
    description: "Save the transcript as a Markdown file",
    icon: phDownloadSimple,
  },
};

const isOwn = Schema.is(UpkeepAction);

/** Upkeep's own first, then OpenCode's, then each MCP server's prompts. */
export const commandRows = (catalog: Catalog): ReadonlyArray<Row> => [
  ...UpkeepAction.literals
    .filter((action) => catalog.actions.includes(action))
    .map((action): Row => ({
      value: `upkeep:${action}`,
      ...own[action],
      group: "Upkeep",
      keywords: [`/${action}`],
      picks: { kind: "upkeep", action },
    })),
  ...catalog.commands
    // `/compact` and the like are read as Upkeep's own, whoever else has one
    .filter((each) => !isOwn(each.name))
    .toSorted((a, b) => (a.server ?? "").localeCompare(b.server ?? ""))
    .map((each): Row => ({
      value: `command:${each.name}`,
      label: each.title ?? `/${each.name}`,
      ...(each.description !== undefined && { description: each.description }),
      icon: phTerminal,
      group: each.server ?? "OpenCode",
      keywords: [`/${each.name}`],
      picks: { kind: "command", name: each.name },
    })),
];

export const skillRows = (catalog: Catalog): ReadonlyArray<Row> =>
  catalog.skills.map((skill): Row => {
    const name = skill.name || skill.id;

    return {
      value: `skill:${skill.id}`,
      label: name,
      ...(skill.description !== undefined && {
        description: skill.description,
      }),
      icon: phPuzzlePiece,
      group: "Skills",
      keywords: [skill.id],
      picks: { kind: "skill", id: skill.id, name },
    };
  });

export const templateRows = (): ReadonlyArray<Row> =>
  templates
    .filter((template) => template.scope === "coordinator")
    .map((template): Row => ({
      value: `template:${template.id}`,
      label: template.title,
      description: template.description,
      icon: phFileText,
      group: template.group,
      picks: { kind: "template", template },
    }));

const itemRow = (
  item: PendingItem,
  option: Omit<OptionItem, "value">,
): Row => ({
  ...option,
  value: `item:${item.kind}:${item.id}`,
  picks: { kind: "item", item },
});

/** The thing last viewed first, then the current coordinator's repositories and the groups. */
export const upkeepRows = (data: UpkeepData): ReadonlyArray<Row> => {
  const search = searchOptions({
    ...noData,
    coordinators: data.coordinators ?? [],
    work: data.work ?? [],
    held: data.held ?? [],
    wiki: data.wiki ?? [],
  });

  // The command menu's own rows, as picks
  const found = (
    command: CommandKind,
    kind: PendingItem["kind"],
    where: string,
  ) =>
    search.flatMap((option) => {
      const asked = parseCommand(option.value);

      return asked?.kind !== command
        ? []
        : [itemRow({ kind, id: asked.id, title: option.label, where }, option)];
    });

  const { viewed, coordinator } = data;

  const holders = holdersOf(data.coordinators ?? []);

  /** The current coordinator's own first, otherwise as they were. */
  const ownFirst = <A>(
    each: ReadonlyArray<A>,
    own: (one: A) => boolean,
  ): ReadonlyArray<A> =>
    coordinator === undefined
      ? each
      : each.toSorted((a, b) => Number(own(b)) - Number(own(a)));

  const ownRows = (
    rows: ReadonlyArray<Row>,
    owned: ReadonlyArray<{
      readonly id: string;
      readonly coordinator: string;
    }>,
  ) => {
    const ids = new Set(
      owned.flatMap((each) =>
        each.coordinator === coordinator ? [each.id] : [],
      ),
    );

    return ownFirst(
      rows,
      ({ picks }) => picks.kind === "item" && ids.has(picks.item.id),
    );
  };

  const repositories = byRepository({
    pulls: data.pulls ?? [],
    open: data.open ?? [],
    coordinators: data.coordinators ?? [],
    coordinator,
  });

  const headingRows = (headings: ReadonlyArray<Heading>) =>
    headings.flatMap((heading) =>
      heading.items.map((each) => {
        const state =
          each.section !== undefined
            ? sectionLabel[each.section]
            : each.author !== null
              ? `Opened by ${each.author}`
              : undefined;

        return itemRow(
          {
            kind: each.kind,
            id: each.url,
            title: each.title,
            where: pullPlace(each),
          },
          {
            label: each.title,
            description: [
              each.number === null ? undefined : `#${each.number}`,
              state,
            ]
              .filter((part) => part !== undefined)
              .join(" · "),
            icon: each.draft ? draftIcon : itemIcons[each.kind],
            group: `${heading.repo} · ${(heading.rest ? restLabel : kindLabel)[heading.kind]}`,
            keywords: [
              each.url,
              // Searched for whole, as `owner/name#number`
              pullPlace(each),
              ...(each.number === null ? [] : [`#${each.number}`]),
              heading.repo,
            ],
          },
        );
      }),
    );

  return [
    ...(viewed === undefined
      ? []
      : [
          {
            ...itemRow(viewed.item, {
              label: viewed.item.title,
              description:
                viewed.item.kind === "view"
                  ? "The view you had open"
                  : `In ${viewed.title}`,
              icon: sheetIconOf(viewed.sheet),
              group: "Last viewed",
            }),
            // It may be in its own group below as well
            value: "viewed",
          },
        ]),
    ...headingRows(repositories.mine),
    ...ownRows(found("work", "work", "work"), data.work ?? []),
    ...headingRows(repositories.others),
    ...ownRows(found("held", "decision", "decision"), data.held ?? []),
    ...found("wiki", "wiki", "wiki"),
    ...ownFirst(
      (data.runs ?? []).toReversed(),
      (run) => run.coordinator === coordinator,
    ).map((run) =>
      itemRow(
        {
          kind: "run",
          id: run.id,
          title: run.definition.title,
          where: "run",
        },
        {
          label: run.definition.title,
          description: `${capitalised(run.state)} · ${run.id}`,
          icon: phPlay,
          group: "Runs",
          keywords: [run.id, run.automation],
        },
      ),
    ),
    ...ownFirst(data.commits ?? [], (commit) =>
      holders(commit.repo).some((each) => each === coordinator),
    ).map((commit) => {
      const id = `${commit.repo}@${commit.sha}`;

      return itemRow(
        { kind: "commit", id, title: commit.subject, where: commitPlace(id) },
        {
          label: commit.subject,
          description: `${commitPlace(id)} · ${commit.author}`,
          icon: phGitCommit,
          group: "Commits",
          keywords: [commit.sha, commit.repo],
        },
      );
    }),
  ];
};

/**
 * From Upkeep's chips: one for each group, with the repositories' headings
 * gathered under Pull requests and Issues.
 */
export const upkeepChips = (
  rows: ReadonlyArray<Row>,
): ReadonlyArray<CommandChip> => {
  const groupsOf = (each: ReadonlyArray<Row>) => [
    ...new Set(each.flatMap((row) => row.group ?? [])),
  ];

  const headingsOf = (kind: "pull" | "issue") =>
    rows.filter(
      (row) =>
        row.value !== "viewed" &&
        row.picks.kind === "item" &&
        row.picks.item.kind === kind,
    );

  const pulls = headingsOf("pull");
  const issues = headingsOf("issue");
  const headed = new Set([...pulls, ...issues]);

  const plain: ReadonlyArray<CommandChip> = groupsOf(
    rows.filter((row) => !headed.has(row)),
  ).map((group) => ({ value: group, label: group }));

  const at = plain.filter(
    (chip) => chip.value === "Last viewed" || chip.value === "Work",
  ).length;

  return plain.toSpliced(
    at,
    0,
    { value: "pull", label: kindLabel.pull, groups: groupsOf(pulls) },
    { value: "issue", label: kindLabel.issue, groups: groupsOf(issues) },
  );
};

export const words: Record<
  Mode,
  { label: string; search: string; reading: string; none: string }
> = {
  commands: {
    label: "Commands",
    search: "Search commands",
    reading: "Reading the commands…",
    none: "No matching commands",
  },
  skills: {
    label: "Skills",
    search: "Search skills",
    reading: "Reading the skills…",
    none: "No matching skills",
  },
  templates: {
    label: "Templates",
    search: "Search templates",
    reading: "",
    none: "No matching templates",
  },
  upkeep: {
    label: "From Upkeep",
    search: "Search work, issues, pull requests, wiki…",
    reading: "Reading from Upkeep…",
    none: "Nothing matches",
  },
};

export class AddPicker extends LitElement {
  static override properties = {
    catalog: { attribute: false },
    failure: { attribute: false },
    upkeep: { attribute: false },
    mode: { state: true },
  };

  static override styles = css`
    :host {
      display: contents;
    }
  `;

  declare catalog: Catalog | undefined;
  /** Why the catalogue couldn't be read, as a sentence. */
  declare failure: string | undefined;
  declare upkeep: UpkeepListing | undefined;
  declare private mode: Mode;

  private rows: ReadonlyArray<Row> = [];
  private readonly menu = createRef<GwCommandMenu>();

  constructor() {
    super();
    this.catalog = undefined;
    this.failure = undefined;
    this.upkeep = undefined;
    this.mode = "commands";
  }

  async show(mode: Mode) {
    this.mode = mode;
    await this.updateComplete;
    this.menu.value?.show();
  }

  private readonly onPick = async (event: Event) => {
    event.stopPropagation();

    if (!(event instanceof CustomEvent)) return;

    const value: unknown = event.detail?.value;
    const row = this.rows.find((each) => each.value === value);

    if (row === undefined) return;

    // The menu gives the focus back as it closes, so what's picked waits for that
    await this.menu.value?.updateComplete;

    this.dispatchEvent(
      new CustomEvent<Picked>("add-pick", { detail: row.picks }),
    );
  };

  private listRows(): ReadonlyArray<Row> {
    if (this.mode === "templates") return templateRows();

    if (this.mode === "upkeep") return upkeepRows(this.upkeep?.data ?? {});

    if (this.catalog === undefined) return [];

    return this.mode === "commands"
      ? commandRows(this.catalog)
      : skillRows(this.catalog);
  }

  override render() {
    const said = words[this.mode];

    const catalogued = this.mode === "commands" || this.mode === "skills";

    this.rows = this.listRows();

    const unread = catalogued
      ? this.catalog === undefined
      : this.mode === "upkeep" &&
        this.rows.length === 0 &&
        this.upkeep?.reading !== false;

    const options: ReadonlyArray<OptionItem> =
      catalogued && unread && this.failure !== undefined
        ? [{ value: "unread", label: this.failure, disabled: true }]
        : this.rows;

    return html`<gw-command-menu
      shortcut="none"
      group-chips
      .chips=${this.mode === "upkeep" ? upkeepChips(this.rows) : []}
      label=${said.label}
      placeholder=${said.search}
      .noMatchLabel=${unread ? said.reading : said.none}
      .options=${options}
      @pick=${this.onPick}
      ${ref(this.menu)}
    ></gw-command-menu>`;
  }
}

customElements.define("upkeep-add-picker", AddPicker);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-add-picker": AddPicker;
  }
}
