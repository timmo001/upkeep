/**
 * `<upkeep-ideas>`: Just ask's one sheet of ideas, a popover on a desktop and
 * a bottom sheet on a phone. The latest reply's suggestions are on top and the
 * message starters under them; a starter steps to its picker in the same
 * surface. A pick closes it and fires `idea` with the words for the box.
 */
import "@timmo001/groundwork-ui/define/gw-option-list.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import {
  GwOptionList,
  type OptionItem,
} from "@timmo001/groundwork-ui/gw-option-list.ts";
import type { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { css, html, LitElement } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { createRef, ref } from "lit/directives/ref.js";
import { type Template, templates } from "../chat/templates.ts";
import { phArrowBendUpLeft } from "../icons.ts";

export class Ideas extends LitElement {
  static override readonly properties = {
    own: { type: Boolean },
    suggestions: { state: true },
    starter: { state: true },
    opening: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: contents;
    }

    gw-popover {
      --gw-popover-position-area: block-start span-inline-start;
    }

    gw-option-list {
      /* Tall enough for a full sheet on a small phone, so it rarely scrolls */
      --gw-option-list-height: min(32rem, 70dvh);
      /* The longest reply whole, on the narrowest phone */
      --gw-option-list-lines: 3;
    }

    @media (pointer: coarse) {
      gw-option-list {
        --gw-option-list-option-height: 48;
        --gw-option-list-described-height: 56;
      }
    }
  `;

  /** A full token's own starters rather than the household's. */
  declare own: boolean;
  declare private suggestions: ReadonlyArray<string>;
  /** The starter whose picker shows. */
  declare private starter: Template | undefined;
  /** Counts the times it opened, so each starts with a fresh list. */
  declare private opening: number;

  private chosen: string | undefined;
  private readonly surface = createRef<GwPopover>();
  private readonly list = createRef<GwOptionList>();

  constructor() {
    super();
    this.own = false;
    this.suggestions = [];
    this.starter = undefined;
    this.opening = 0;
  }

  async show(anchor: Element, suggestions: ReadonlyArray<string>) {
    this.suggestions = suggestions;
    this.starter = undefined;
    this.chosen = undefined;
    this.opening += 1;
    await this.drawn();
    this.surface.value?.show(anchor);
  }

  /** Once the list, rows and all, can take the keyboard. */
  private async drawn() {
    await this.updateComplete;
    await this.list.value?.updateComplete;
  }

  private async step(
    starter: Template | undefined,
    direction: "forward" | "back",
  ) {
    await this.surface.value?.step(async () => {
      this.starter = starter;
      await this.drawn();
    }, direction);
  }

  private get starters() {
    const scope = this.own ? "simple-user" : "simple-home";

    return templates.filter((template) => template.scope === scope);
  }

  private get options(): ReadonlyArray<OptionItem> {
    if (this.starter !== undefined)
      return (this.starter.subitems ?? []).map((each, index) => ({
        value: `choice:${index}`,
        label: each.label,
        ...(each.icon !== undefined && { icon: each.icon }),
        ...(each.description !== undefined && {
          description: each.description,
        }),
      }));

    const replies = this.suggestions.map((label, index) => ({
      value: `reply:${index}`,
      label,
      icon: phArrowBendUpLeft,
      group: "For this reply",
    }));

    return [
      ...replies,
      ...this.starters.map((each) => ({
        value: each.id,
        label: each.title,
        description: each.description,
        ...(each.icon !== undefined && { icon: each.icon }),
        ...(each.subitems !== undefined && { next: true }),
        // With nothing above them, the starters need no heading
        ...(replies.length > 0 && { group: each.group }),
      })),
    ];
  }

  private readonly onPick = (event: CustomEvent<{ value: string }>) => {
    event.stopPropagation();

    const [kind, index] = event.detail.value.split(":");
    const popover = this.surface.value;

    if (popover === undefined) return;

    if (kind === "reply") this.chosen = this.suggestions[Number(index)];
    else if (kind === "choice")
      this.chosen = this.starter?.subitems?.[Number(index)]?.text;
    else {
      const starter = this.starters.find((each) => each.id === kind);

      if (starter?.subitems !== undefined) {
        void this.step(starter, "forward");

        return;
      }

      this.chosen = starter?.text;
    }

    popover.close();
  };

  /** The list takes the keyboard: its rows are reached with the arrows. */
  private readonly onListFocus = (event: FocusEvent) => {
    const list = event.currentTarget;

    if (!(list instanceof GwOptionList)) return;

    // Out of the Tab order while it has the keyboard, so Shift+Tab leaves it
    list.tabIndex = -1;

    if (event.composedPath()[0] === list) list.reset();
  };

  private readonly onListBlur = (event: FocusEvent) => {
    if (event.currentTarget instanceof GwOptionList)
      event.currentTarget.tabIndex = 0;
  };

  // Groundwork's Tab trap stops on the list, not on the rows' box inside it,
  // so it's handed back the list before it looks
  private readonly onListKey = (event: KeyboardEvent) => {
    const list = event.currentTarget;

    if (event.key !== "Tab" || !(list instanceof GwOptionList)) return;

    list.tabIndex = 0;
    list.focus();
  };

  // Neither this, close nor a pick goes further: the dashboard's sheet around
  // them has its own
  private readonly onBack = (event: Event) => {
    event.stopPropagation();
    void this.step(undefined, "back");
  };

  private readonly onClose = (event: Event) => {
    event.stopPropagation();

    if (this.chosen !== undefined)
      this.dispatchEvent(
        new CustomEvent("idea", { detail: { text: this.chosen } }),
      );

    this.chosen = undefined;
  };

  override render() {
    const heading = this.starter?.title ?? "Ideas";

    return html`<gw-popover
      data-ideas-sheet
      heading=${heading}
      .back=${this.starter !== undefined}
      @back=${this.onBack}
      @close=${this.onClose}
      ${ref(this.surface)}
    >
      ${keyed(
        `${this.opening} ${this.starter?.id ?? ""}`,
        html`<gw-option-list
          autofocus
          tabindex="0"
          label=${heading}
          wrap
          no-initial-active
          .options=${this.options}
          @pick=${this.onPick}
          @focusin=${this.onListFocus}
          @focusout=${this.onListBlur}
          @keydown=${this.onListKey}
          ${ref(this.list)}
        ></gw-option-list>`,
      )}
    </gw-popover>`;
  }
}

customElements.define("upkeep-ideas", Ideas);
