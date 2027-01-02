/**
 * `<upkeep-machine-limits-dialog>`: one machine's own limits, in Groundwork's
 * dialog. Each field is empty until the machine has its own, and shows the
 * general limit it would take. `ask` resolves with the limits saved, which are
 * `{}` when every field was emptied, or undefined when they were left as they
 * were.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import type { GwDialog } from "@timmo001/groundwork-ui/gw-dialog.ts";
import { type LoadLimits, type MachineLimits } from "@upkeep/api/infra/Schema";
import type { Machine } from "@upkeep/api/machines/Schema";
import { css, html, LitElement, nothing } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { nameOf } from "../machines/view.ts";
import {
  fromMachineForm,
  type MachineLimitsForm,
  toLimitsForm,
  toMachineForm,
} from "./form.ts";

const labels: ReadonlyArray<readonly [keyof MachineLimitsForm, string]> = [
  ["busyMemory", "Busy above memory %"],
  ["busySwap", "Busy above swap %"],
  ["processorWaiting", "Busy above processor waiting %"],
  ["opencodeAnswer", "Busy above OpenCode answer (s)"],
  ["stressedMemory", "Stressed above memory %"],
  ["stressedSwap", "Stressed above swap %"],
  ["inUseMemory", "In use: busy above memory %"],
  ["inUseProcessorWaiting", "In use: busy above waiting %"],
  ["minFreeDisk", "Minimum free disk (GB)"],
];

export class MachineLimitsDialog extends LitElement {
  static override readonly properties = {
    machine: { state: true },
    form: { state: true },
  };

  static override readonly styles = css`
    .fields {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(12rem, 100%), 1fr));
      align-items: end;
      gap: var(--gw-space-3, 0.75rem);
    }

    p {
      margin: 0 0 var(--gw-space-3, 0.75rem);
    }
  `;

  declare private machine: Machine | undefined;
  declare private form: MachineLimitsForm;

  private readonly dialog = createRef<GwDialog>();
  private general: LoadLimits | undefined;
  private saved = toMachineForm();
  private answer: ((limits: MachineLimits | undefined) => void) | undefined;

  constructor() {
    super();
    this.machine = undefined;
    this.form = toMachineForm();
  }

  /** Opens the dialog on the machine's own limits; resolves with the new ones. */
  async ask(machine: Machine, general: LoadLimits) {
    this.answer?.(undefined);
    this.machine = machine;
    this.general = general;
    this.saved = toMachineForm(general.machines?.[machine.id]);
    this.form = this.saved;
    await this.updateComplete;

    return new Promise<MachineLimits | undefined>((resolve) => {
      this.answer = resolve;
      this.dialog.value?.show();
    });
  }

  private changed() {
    return JSON.stringify(this.form) !== JSON.stringify(this.saved);
  }

  /** What an empty field takes: the general limit, and none while in use. */
  private placeholder(key: keyof MachineLimitsForm) {
    if (this.general === undefined) return "";

    return key === "inUseMemory" || key === "inUseProcessorWaiting"
      ? "Not set"
      : toLimitsForm(this.general)[key];
  }

  private readonly onClose = (event: Event) => {
    // Its close is its own, not the sheet's around it
    event.stopPropagation();

    const answer = this.answer;
    const saved = this.dialog.value?.returnValue === "save";

    this.answer = undefined;
    answer?.(saved ? fromMachineForm(this.form) : undefined);
  };

  override render() {
    return html`<gw-dialog
      ${ref(this.dialog)}
      heading=${this.machine === undefined ? "" : `Limits for ${nameOf(this.machine)}`}
      data-machine-limits=${this.machine?.id ?? nothing}
      .dirty=${this.changed()}
      @close=${this.onClose}
    >
      <p>
        An empty field takes the general limit. Being in use changes nothing
        unless it's set here.
      </p>
      <div class="fields">
        ${labels.map(
          ([key, label]) =>
            html`<gw-input
              label=${label}
              type="number"
              placeholder=${this.placeholder(key)}
              data-limit=${key}
              .value=${this.form[key]}
              @input=${(event: Event) => {
                const { currentTarget } = event;

                if (currentTarget !== null && "value" in currentTarget)
                  this.form = {
                    ...this.form,
                    [key]: String(currentTarget.value),
                  };
              }}
            ></gw-input>`,
        )}
      </div>
      <gw-button slot="actions" appearance="plain" variant="neutral" value=""
        >Cancel</gw-button
      >
      <gw-button
        slot="actions"
        value="save"
        data-save-machine-limits
        ?disabled=${!this.changed()}
        >Save</gw-button
      >
    </gw-dialog>`;
  }
}

customElements.define("upkeep-machine-limits-dialog", MachineLimitsDialog);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-machine-limits-dialog": MachineLimitsDialog;
  }
}
