/**
 * The model picker, `<upkeep-model-picker>`, shared by the chat's composer and
 * Settings: a button that says the model (and variant) set, and opens
 * Groundwork's popover with the machine's models in a searchable list, the
 * starred ones first, then the recent, then by provider, each with the variant
 * it was last used with as a chip, and the variants of the one set to choose
 * from. It holds no value of its own and loads nothing: whoever owns the value
 * gives it `value`, `models` (undefined until they're read), `loading` and a
 * `problem` to show in place of them, and hears `model-pick` with the profile
 * picked, or an empty one for the row that clears it (`none`, where a choice
 * may be left empty). A value the models don't list is shown as it is, with a
 * note, never dropped. `model-open` asks the owner to read the models again.
 */
import "@timmo001/groundwork-ui/define/gw-option-list.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-segmented.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";
import type {
  GwOptionList,
  OptionItem,
} from "@timmo001/groundwork-ui/gw-option-list.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import { GwSegmented } from "@timmo001/groundwork-ui/gw-segmented.ts";
import type { ModelInfo } from "@upkeep/api/sessions/Schema";
import { css, html, LitElement, nothing, type PropertyValues } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { phCaretDown, phX } from "../icons.ts";
import {
  find,
  keyOf,
  labelOf,
  noneValue,
  optionsOf,
  parseProfile,
  partsOf,
  profileFor,
  rowOn,
  unlisted,
} from "./pick.ts";

export interface ModelPick {
  /** The profile picked, `<provider>/<id>#<variant>`; empty for none. */
  readonly value: string;
}

export class ModelPicker extends LitElement {
  static override readonly properties = {
    value: {},
    models: { attribute: false },
    loading: { type: Boolean },
    problem: {},
    none: {},
    note: {},
    label: {},
    empty: {},
    appearance: { reflect: true },
    disabled: { type: Boolean },
  };

  static override readonly styles = css`
    :host {
      display: inline-flex;
      min-inline-size: 0;
      max-inline-size: 100%;
    }

    :host([appearance="field"]) {
      display: flex;
    }

    :host([appearance="menu"]) {
      display: contents;
    }

    :host([appearance="menu"]) [data-model-button] {
      display: none;
    }

    button {
      display: inline-flex;
      align-items: center;
      gap: var(--gw-space-1, 0.25rem);
      flex: 0 1 auto;
      box-sizing: border-box;
      min-inline-size: 0;
      max-inline-size: 100%;
      min-block-size: var(--gw-space-8, 2rem);
      padding: 0 var(--gw-space-2, 0.5rem);
      border: 0;
      border-radius: var(--gw-radius-control, 0.375rem);
      background: transparent;
      color: var(--gw-color-text-secondary, GrayText);
      font: inherit;
      font-size: var(--gw-font-size-xs, 0.75rem);
      overflow: hidden;
      cursor: pointer;
      transition: background var(--gw-motion-instant, 100ms)
        var(--gw-motion-easing, ease);
    }

    button:hover:not(:disabled) {
      background: var(--gw-color-fill-neutral-resting, transparent);
      color: var(--gw-color-text-primary, CanvasText);
    }

    button:focus-visible {
      outline: var(--gw-focus-width, 2px) solid var(--gw-color-focus, Highlight);
      outline-offset: 1px;
    }

    button:disabled {
      color: var(--gw-color-text-disabled, GrayText);
      cursor: default;
    }

    :host([appearance="field"]) button {
      flex: 1;
      justify-content: space-between;
      min-block-size: var(--gw-space-10, 2.5rem);
      border: var(--gw-border-width, 1px) solid
        var(--gw-color-border-normal, GrayText);
      background: var(--gw-color-surface-default, Canvas);
      color: var(--gw-color-text-primary, CanvasText);
      font-size: var(--gw-font-size-m, 1rem);
    }

    /* A finger needs 44px, as Groundwork's own controls give it */
    @media (any-pointer: coarse), (max-width: 40rem) {
      button,
      :host([appearance="field"]) button {
        min-block-size: max(var(--gw-target-min, 0px), 2.75rem);
      }
    }

    .text {
      display: flex;
      min-inline-size: 0;
      overflow: hidden;
    }

    .text .name {
      min-inline-size: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .text .variant {
      flex: none;
      white-space: pre;
    }

    /* Gives way in full before the model's name does */
    .text .provider {
      flex: 0 1000 auto;
      min-inline-size: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: pre;
    }

    button svg {
      flex: none;
      inline-size: 0.85rem;
      block-size: 0.85rem;
      fill: currentColor;
    }

    gw-popover {
      --gw-popover-width: min(29rem, 92vw);
    }

    /* It opens under its button, or over it once there's too little room
       under, and the list gives way, so Reasoning stays in view. The least
       height always fits on one side of a button */
    gw-popover::part(surface) {
      min-height: calc-size(max-content, min(size, 22rem, 50dvh - 3rem));
      max-height: min(85dvh, calc(100% - 2 * var(--gw-popover-gap, 8px)));
      position-try-order: most-block-size;
    }

    gw-popover::part(body) {
      display: flex;
      flex-direction: column;
    }

    .body {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-3, 0.75rem);
      inline-size: 100%;
      min-inline-size: 0;
      min-block-size: 0;
    }

    .list {
      display: flex;
      flex-direction: column;
      min-block-size: calc-size(max-content, min(size, 9rem));
      border: var(--gw-border-width, 1px) solid
        var(--gw-color-border-quiet, GrayText);
      border-radius: var(--gw-radius-control, 0.375rem);
      background: var(--gw-color-surface-default, Canvas);
      overflow: hidden;
    }

    gw-option-list {
      --gw-option-list-height: min(21rem, 52dvh);
    }

    .note {
      display: flex;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
      margin: 0;
      color: var(--gw-color-text-secondary, GrayText);
      font-size: var(--gw-font-size-s, 0.875rem);
      overflow-wrap: anywhere;
      /* The chat header's menu hands down nowrap */
      white-space: normal;
    }

    .note[data-problem] {
      color: var(--gw-color-text-primary, CanvasText);
    }

    .variants {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-1, 0.25rem);
    }

    .variants span {
      color: var(--gw-color-text-secondary, GrayText);
      font-size: var(--gw-font-size-xs, 0.75rem);
      font-weight: var(--gw-font-weight-strong, 600);
    }
  `;

  /** The profile set, `<provider>/<id>#<variant>`; empty for none. */
  declare value: string;
  /** The machine's models, undefined until they're read. */
  declare models: ReadonlyArray<ModelInfo> | undefined;
  declare loading: boolean;
  /** Why the models aren't listed, said in the popover in their place. */
  declare problem: string | undefined;
  /** The label of the row that clears the choice; without it there is none. */
  declare none: string | undefined;
  /** Something to know about a pick before making it, said above the list. */
  declare note: string | undefined;
  /** The picker's name, for the button and the popover's heading. */
  declare label: string;
  /** What the button says while nothing is set. */
  declare empty: string;
  /** `toolbar` is a quiet button, `field` one that fills its row like a field, and `menu` has no button: its owner calls `open`. */
  declare appearance: "toolbar" | "field" | "menu";
  declare disabled: boolean;

  private readonly panel = createRef<GwPopover>();
  private readonly button = createRef<HTMLButtonElement>();
  private readonly list = createRef<GwOptionList>();
  private shown = false;

  constructor() {
    super();
    this.value = "";
    this.models = undefined;
    this.loading = false;
    this.problem = undefined;
    this.none = undefined;
    this.note = undefined;
    this.label = "Model";
    this.empty = "Model";
    this.appearance = "toolbar";
    this.disabled = false;
  }

  /** A search jump or a form's focus lands on the button. */
  override focus(options?: FocusOptions) {
    this.button.value?.focus(options);
  }

  /** Puts the active row in view once the popover has settled. */
  private focusList() {
    void this.updateComplete.then(() =>
      window.requestAnimationFrame(() =>
        window.requestAnimationFrame(() => this.list.value?.reset()),
      ),
    );
  }

  /** Opens the popover next to `anchor`, or in the middle without one. */
  open(anchor?: Element) {
    this.shown = true;
    this.dispatchEvent(new CustomEvent("model-open"));
    this.panel.value?.show(anchor);
    this.focusList();
  }

  private readonly onOpen = (event: Event) => {
    this.open(
      event.currentTarget instanceof Element ? event.currentTarget : undefined,
    );
  };

  /** Its close is its own, not the page's around it. */
  private readonly onClose = (event: Event) => {
    event.stopPropagation();
    this.shown = false;
  };

  private pick(value: string) {
    this.dispatchEvent(
      new CustomEvent<ModelPick>("model-pick", {
        detail: { value },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private readonly onPickRow = (event: CustomEvent<{ value: string }>) => {
    const picked = event.detail.value;

    if (picked === noneValue) {
      this.pick("");
      this.panel.value?.close();

      return;
    }

    const model = this.models?.find((each) => keyOf(each) === picked);

    if (model === undefined) return;

    this.pick(profileFor(model, parseProfile(this.value)));

    // A model with variants keeps the popover open, to choose one
    if (model.variants.length === 0) this.panel.value?.close();
  };

  /** A press on any effort, the one it's on included, which `change` wouldn't say. */
  private readonly onVariant = (event: Event) => {
    event.stopPropagation();

    const target = event.currentTarget;
    const current = parseProfile(this.value);
    const model = find(this.models ?? [], current);

    if (
      !(target instanceof GwSegmented) ||
      model === undefined ||
      !model.variants.includes(target.value)
    )
      return;

    const picked = profileFor(model, current, target.value);

    if (picked !== this.value) this.pick(picked);
    this.panel.value?.close();
  };

  override updated(changed: PropertyValues<this>) {
    // The models arriving while it's open put the active row in view
    if (this.shown && changed.has("models")) this.focusList();
  }

  private rows(): ReadonlyArray<OptionItem> {
    const current = parseProfile(this.value);

    const listed = optionsOf(this.models ?? []).map((row) =>
      current !== undefined && row.value === keyOf(current)
        ? rowOn(row, current.variant)
        : row,
    );

    return this.none === undefined
      ? listed
      : [{ value: noneValue, label: this.none, icon: phX }, ...listed];
  }

  private body() {
    const { models } = this;

    if (models === undefined || models.length === 0) {
      if (this.problem !== undefined)
        return html`<p class="note" role="status" data-problem>
          ${this.problem}
        </p>`;

      return html`<p class="note" role="status" data-loading>
        ${
          this.loading
            ? html`<gw-spinner aria-hidden="true"></gw-spinner>`
            : nothing
        }
        ${this.loading ? "Loading models…" : "No models to choose from"}
      </p>`;
    }

    const current = parseProfile(this.value);
    const found = find(models, current);
    const variants = found?.variants ?? [];

    const active =
      this.value === ""
        ? this.none === undefined
          ? ""
          : noneValue
        : current === undefined
          ? ""
          : keyOf(current);

    return html`${
        this.note === undefined
          ? nothing
          : html`<p class="note" data-note>${this.note}</p>`
      }
      ${
        unlisted(this.value, models)
          ? html`<p class="note" data-unlisted>
              ${this.value} isn't one of the models listed here. It stays as it
              is until you pick another.
            </p>`
          : nothing
      }
      <div class="list">
        <gw-option-list
          search
          label=${this.label}
          placeholder="Search models…"
          no-match-label="No matching models"
          .value=${active}
          .options=${this.rows()}
          ${ref(this.list)}
          @pick=${this.onPickRow}
        ></gw-option-list>
      </div>
      ${
        found !== undefined && variants.length > 0
          ? html`<div class="variants">
              <span>Reasoning</span>
              <gw-segmented
                size="small"
                label="Reasoning variant"
                overflow
                .options=${variants.map((variant) => ({
                  value: variant,
                  label: variant,
                }))}
                .value=${current?.variant ?? variants[0] ?? ""}
                @pick=${this.onVariant}
              ></gw-segmented>
            </div>`
          : nothing
      }
      ${
        this.problem === undefined
          ? nothing
          : html`<p class="note" role="status" data-problem>${this.problem}</p>`
      }`;
  }

  override render() {
    const shown = this.appearance === "field" ? "always" : "shared";
    const parts = partsOf(this.value, this.models, this.empty, shown);
    const text = labelOf(this.value, this.models, this.empty, shown);

    return html`<button
        type="button"
        data-model-button
        ${ref(this.button)}
        aria-haspopup="dialog"
        aria-label=${`${this.label}: ${text}`}
        title=${`${this.label}: ${text}`}
        ?disabled=${this.disabled}
        @click=${this.onOpen}
      >
        <span class="text" data-model-label
          ><span class="name">${parts.name}</span
          >${parts.variant === undefined ? nothing : html`<span class="variant"> · ${parts.variant}</span>`}${parts.provider === undefined ? nothing : html`<span class="provider" data-model-provider> · ${parts.provider}</span>`}</span
        >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d=${phCaretDown}></path>
        </svg>
      </button>
      <gw-popover
        heading=${this.label}
        data-model-popover
        live
        ${ref(this.panel)}
        @close=${this.onClose}
      >
        <div class="body">${this.body()}</div>
      </gw-popover>`;
  }
}

if (customElements.get("upkeep-model-picker") === undefined)
  customElements.define("upkeep-model-picker", ModelPicker);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-model-picker": ModelPicker;
  }
}
