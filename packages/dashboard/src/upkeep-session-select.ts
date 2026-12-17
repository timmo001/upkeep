/**
 * Select in Sessions & subagents: the bar over the tree while it's on, with
 * how many are ticked, the Select menu of presets that tick for you, Archive
 * and Done, and the dialog listing what goes before Archive goes ahead. The
 * chat keeps what's ticked and draws the ticks in its list; this reads the
 * open tasks from their context, so a coordinator with open ones is left
 * alone by every preset.
 */
import { ContextConsumer } from "@lit/context";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import "@timmo001/groundwork-ui/define/gw-expansion.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import { GwDialog } from "@timmo001/groundwork-ui/gw-dialog.ts";
import type { MenuItem } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import type { GwOptionList } from "@timmo001/groundwork-ui/gw-option-list.ts";
import type { Api, Domain } from "@upkeep/api";
import { css, html, LitElement, nothing } from "lit";
import { ref } from "lit/directives/ref.js";
import { tasksContext } from "./contexts.ts";
import { phArchive, phCheck, phChecks, phClock, phX } from "./icons.ts";
import {
  presetValues,
  shownMachines,
  type SelectPreset,
} from "./session-select.ts";
import { encodeSessionOption } from "./session-tree.ts";
import { capitalise, chosen } from "./ui.ts";

/** How many titles the dialog lists before folding the rest away. */
const listedBeforeFold = 6;

const ages: ReadonlyArray<{ readonly days: number; readonly label: string }> = [
  { days: 1, label: "Older than 1 day" },
  { days: 3, label: "Older than 3 days" },
  { days: 7, label: "Older than 1 week" },
];

/** The preset a Select menu item stands for, by its value. */
const presetOf = (value: string): SelectPreset | "clear" | null => {
  if (value === "clear") return "clear";

  if (value === "idle") return { kind: "idle" };

  if (value === "finished-workers") return { kind: "finished-workers" };

  if (value.startsWith("older:"))
    return { kind: "older", days: Number(value.slice("older:".length)) };

  if (value.startsWith("machine:"))
    return { kind: "machine", machine: value.slice("machine:".length) };

  return null;
};

/** Ticks what a preset picks among the rows the list shows now. */
export const selectPreset = (
  preset: SelectPreset,
  sessions: ReadonlyArray<Api.ChatSessionSummary>,
  list: GwOptionList | undefined,
  open: ReadonlyArray<Domain.Task>,
) =>
  presetValues(
    preset,
    sessions,
    new Set((list?.filtered ?? []).map((option) => option.value)),
    open,
    Date.now(),
  );

/** The rows ticked now, from a preset or Clear. */
export class SelectionChange extends Event {
  constructor(readonly values: ReadonlyArray<string>) {
    super("selection-change", { bubbles: true, composed: true });
  }
}

/** Archive was confirmed for these sessions. */
export class ArchiveSelected extends Event {
  constructor(readonly sessions: ReadonlyArray<Api.ChatSessionRef>) {
    super("archive-selected", { bubbles: true, composed: true });
  }
}

export class UpkeepSessionSelect extends LitElement {
  static override properties = {
    sessions: { attribute: false },
    selected: { attribute: false },
    list: { attribute: false },
    busy: { type: Boolean },
  };

  static override styles = css`
    :host {
      display: block;
    }

    .bar,
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: var(--gw-space-1);
      align-items: center;
    }

    .count {
      flex: 1 0 auto;
      font-size: var(--gw-font-size-s);
      font-weight: var(--gw-font-weight-semibold);
      color: var(--gw-color-text-strong);
    }

    ul {
      padding-inline-start: var(--gw-space-5);
      margin: var(--gw-space-2) 0;
    }

    li {
      overflow-wrap: anywhere;
    }

    li .machine {
      color: var(--gw-color-text-quiet);
    }

    p {
      margin: 0;
    }
  `;

  /** The sessions the list holds, whatever's ticked. */
  declare sessions: ReadonlyArray<Api.ChatSessionSummary>;

  /** The ticked rows' values. */
  declare selected: ReadonlyArray<string>;

  /** The list the ticks show in, for the rows it shows now. */
  declare list: GwOptionList | undefined;

  /** Whether an archive is on its way. */
  declare busy: boolean;

  readonly #tasks = new ContextConsumer(this, {
    context: tasksContext,
    subscribe: true,
  });

  #dialog: GwDialog | undefined;

  /** What the open dialog asks to archive, as it was when it opened. */
  #asking: ReadonlyArray<Api.ChatSessionSummary> = [];

  constructor() {
    super();
    this.sessions = [];
    this.selected = [];
    this.list = undefined;
    this.busy = false;
  }

  /** Ticks what a preset picks, or nothing for Clear. */
  #pick(value: string) {
    const preset = presetOf(value);

    if (preset === null) return;

    this.dispatchEvent(
      new SelectionChange(
        preset === "clear"
          ? []
          : selectPreset(
              preset,
              this.sessions,
              this.list,
              this.#tasks.value?.open ?? [],
            ),
      ),
    );
  }

  #presetItems(): ReadonlyArray<MenuItem> {
    const shown = new Set(
      (this.list?.filtered ?? []).map((option) => option.value),
    );

    const machines = shownMachines(this.sessions, shown);
    const key = `${machines.join(",")}|${this.selected.length === 0}`;

    if (this.#presetsKept?.key === key) return this.#presetsKept.items;

    const items: ReadonlyArray<MenuItem> = [
      ...ages.map(({ days, label }) => ({
        value: `older:${days}`,
        label,
        description: "By when it was last used",
        icon: phClock,
      })),
      {
        value: "idle",
        label: "Idle",
        description: "Not running a turn",
      },
      {
        value: "finished-workers",
        label: "Finished workers",
        description: "Workers whose task is done, failed or gone",
      },
      ...machines.map((machine, index) => ({
        value: `machine:${machine}`,
        label: `All on ${capitalise(machine)}`,
        separator: index === 0,
      })),
      {
        value: "clear",
        label: "Clear selection",
        icon: phX,
        separator: true,
        disabled: this.selected.length === 0,
      },
    ];

    this.#presetsKept = { key, items };

    return items;
  }

  /** The Select menu's items, kept while they'd be the same, as a new array redraws it. */
  #presetsKept: {
    readonly key: string;
    readonly items: ReadonlyArray<MenuItem>;
  } | null = null;

  /** The ticked sessions, in the list's order. */
  #ticked() {
    const ticked = new Set(this.selected);

    return this.sessions.filter((session) =>
      ticked.has(encodeSessionOption(session.machine, session.id)),
    );
  }

  #confirm() {
    this.#asking = this.#ticked();
    this.requestUpdate();
    void this.updateComplete.then(() => this.#dialog?.show());
  }

  #renderTitle(session: Api.ChatSessionSummary) {
    return html`<li>
      ${session.title}
      <span class="machine">· ${capitalise(session.machine)}</span>
    </li>`;
  }

  #renderDialog() {
    const asking = this.#asking;
    const listed = asking.slice(0, listedBeforeFold);
    const folded = asking.slice(listedBeforeFold);
    const count = asking.length;

    return html`<gw-dialog
      class="confirm"
      heading=${`Archive ${count} session${count === 1 ? "" : "s"}?`}
      ${ref((element) => {
        this.#dialog = element instanceof GwDialog ? element : undefined;
      })}
      @close=${(event: Event) => {
        // Its close is its own, not the panel's around it
        event.stopPropagation();

        const dialog = event.currentTarget;

        if (
          !(dialog instanceof GwDialog) ||
          dialog.returnValue !== "archive" ||
          this.#asking.length === 0
        )
          return;

        this.dispatchEvent(
          new ArchiveSelected(
            this.#asking.map((session) => ({
              id: session.id,
              machine: session.machine,
            })),
          ),
        );
      }}
    >
      <p>
        They leave the active list, each with its subagents. You can still find
        them under Include archived.
      </p>
      <ul>
        ${listed.map((session) => this.#renderTitle(session))}
      </ul>
      ${
        folded.length === 0
          ? nothing
          : html`<gw-expansion heading=${`${folded.length} more`}>
              <ul>
                ${folded.map((session) => this.#renderTitle(session))}
              </ul>
            </gw-expansion>`
      }
      <gw-button slot="actions" appearance="plain" variant="neutral" value=""
        >Cancel</gw-button
      >
      <gw-button
        slot="actions"
        variant="danger"
        icon=${phArchive}
        value="archive"
        >Archive ${count}</gw-button
      >
    </gw-dialog>`;
  }

  override render() {
    const count = this.#ticked().length;

    return html`<div class="bar" role="toolbar" aria-label="Select sessions">
        <span class="count" role="status">${count} selected</span>
        <div class="actions">
          <gw-menu-button
            class="presets"
            size="small"
            appearance="plain"
            label="Select"
            icon=${phChecks}
            title="Tick sessions for you"
            .items=${this.#presetItems()}
            @select=${(event: Event) => this.#pick(chosen(event))}
          ></gw-menu-button>
          <gw-button
            class="archive"
            size="small"
            variant="danger"
            icon=${phArchive}
            ?disabled=${count === 0}
            ?loading=${this.busy}
            @click=${() => this.#confirm()}
            >Archive ${count}</gw-button
          >
          <gw-button
            class="done"
            size="small"
            appearance="plain"
            variant="neutral"
            labels="hide"
            label="Done"
            title="Leave Select (Esc)"
            icon=${phCheck}
            @click=${() =>
              this.dispatchEvent(
                new Event("selection-done", { bubbles: true, composed: true }),
              )}
          ></gw-button>
        </div>
      </div>
      ${this.#renderDialog()}`;
  }
}

if (!customElements.get("upkeep-session-select"))
  customElements.define("upkeep-session-select", UpkeepSessionSelect);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-session-select": UpkeepSessionSelect;
  }
}
