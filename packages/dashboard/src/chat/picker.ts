/**
 * The picker the chat box's + menu opens, `<upkeep-add-picker>`: a command
 * menu of commands, skills or templates. It only says what was picked
 * (`add-pick`), and the composer does it. The rows are plain functions of the
 * catalogue, so a list under the box can offer the same ones.
 */
import "@timmo001/groundwork-ui/define/gw-command-menu.ts";
import type { GwCommandMenu } from "@timmo001/groundwork-ui/gw-command-menu.ts";
import type { OptionItem } from "@timmo001/groundwork-ui/gw-option-list.ts";
import { UpkeepAction, type Catalog } from "@upkeep/api/sessions/Schema";
import { Schema } from "effect";
import { css, html, LitElement } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import {
  phArrowClockwise,
  phArrowsInLineVertical,
  phDownloadSimple,
  phFileText,
  phPencilSimple,
  phPuzzlePiece,
  phTerminal,
} from "../icons.ts";
import { templates, type Template } from "./templates.ts";

export type Mode = "commands" | "skills" | "templates";

export type Picked =
  | { readonly kind: "upkeep"; readonly action: UpkeepAction }
  | { readonly kind: "command"; readonly name: string }
  | { readonly kind: "skill"; readonly id: string; readonly name: string }
  | { readonly kind: "template"; readonly template: Template };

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

const words: Record<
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
};

export class AddPicker extends LitElement {
  static override properties = {
    catalog: { attribute: false },
    failure: { attribute: false },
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
  declare private mode: Mode;

  private rows: ReadonlyArray<Row> = [];
  private readonly menu = createRef<GwCommandMenu>();

  constructor() {
    super();
    this.catalog = undefined;
    this.failure = undefined;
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

    if (this.catalog === undefined) return [];

    return this.mode === "commands"
      ? commandRows(this.catalog)
      : skillRows(this.catalog);
  }

  override render() {
    const said = words[this.mode];
    const unread = this.mode !== "templates" && this.catalog === undefined;

    this.rows = this.listRows();

    const options: ReadonlyArray<OptionItem> =
      unread && this.failure !== undefined
        ? [{ value: "unread", label: this.failure, disabled: true }]
        : this.rows;

    return html`<gw-command-menu
      shortcut="none"
      group-chips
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
