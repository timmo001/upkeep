/**
 * Asks which machine a session moves to, in Groundwork's dialog: the machines
 * a session can go to except the one it's on, each saying what happens (lands
 * now and the originals are archived, or waits on the server until the
 * machine is back), and for a coordinator that its workers on the same machine
 * go with it. `ask` resolves with the machine picked, or undefined for Cancel,
 * Esc, the backdrop or another ask. A refusal is the caller's to say.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-dialog.ts";
import "@timmo001/groundwork-ui/define/gw-option-list.ts";
import { GwDialog } from "@timmo001/groundwork-ui/gw-dialog.ts";
import type {
  GwOptionList,
  OptionItem,
} from "@timmo001/groundwork-ui/gw-option-list.ts";
import { css, html, LitElement } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { phArrowsLeftRight } from "../icons.ts";
import { machineLabel, type Names } from "./moves.ts";

export interface Target {
  readonly machine: string;
  readonly online: boolean;
}

export interface Request {
  /** The session's title, as the page shows it. */
  readonly title: string;
  readonly from: string;
  /** Whether it's a coordinator, whose workers on `from` move with it. */
  readonly coordinator: boolean;
  /** The machines it can go to, without the one it is on. */
  readonly targets: ReadonlyArray<Target>;
  /** The names machines are called by, for those that have one. */
  readonly names: Names;
}

/** What moving to each machine does, in full: the list's lines are one row each, so these go below it. */
export const notesOf = (request: Request): ReadonlyArray<string> =>
  request.targets.map(({ machine, online }) =>
    online
      ? `Lands on ${machineLabel(request.names, machine)} now, then the originals on ${machineLabel(request.names, request.from)} are archived.`
      : `${machineLabel(request.names, machine)} is offline: it waits on the server and lands when it's back.`,
  );

/** The choices the dialog lists, each with what moving there does. */
export const optionsOf = (request: Request): ReadonlyArray<OptionItem> =>
  request.targets.map(({ machine, online }): OptionItem => {
    const option = {
      value: machine,
      label: machineLabel(request.names, machine),
      icon: phArrowsLeftRight,
      description: online ? "Lands now" : "Lands when it's back",
    };

    return online
      ? option
      : { ...option, chip: "offline", chipTone: "warning" };
  });

export class MoveDialog extends LitElement {
  static override readonly properties = {
    asking: { state: true },
  };

  static override readonly styles = css`
    p {
      margin: 0 0 var(--gw-space-2, 0.5rem);
      overflow-wrap: anywhere;
    }

    gw-option-list {
      --gw-option-list-height: min(20rem, 40dvh);
    }

    ul {
      margin: var(--gw-space-3, 0.75rem) 0 0;
      padding-left: var(--gw-space-4, 1rem);
      font-size: var(--gw-font-size-s, 0.875rem);
      color: var(--gw-color-text-muted, inherit);
    }

    li {
      overflow-wrap: anywhere;
    }
  `;

  declare private asking: Request | undefined;

  private readonly dialog = createRef<GwDialog>();
  private readonly list = createRef<GwOptionList>();
  private answer: ((machine: string | undefined) => void) | undefined;

  constructor() {
    super();
    this.asking = undefined;
  }

  /** Opens the dialog for what's asked; resolves with the machine picked. */
  async ask(request: Request) {
    this.answer?.(undefined);
    this.asking = request;
    await this.updateComplete;

    return new Promise<string | undefined>((resolve) => {
      this.answer = resolve;
      this.dialog.value?.show();
      void this.dialog.value?.updateComplete.then(() =>
        this.list.value?.reset(),
      );
    });
  }

  private readonly onClose = (event: Event) => {
    // Its close is its own, not the column's around it
    event.stopPropagation();

    const answer = this.answer;
    const picked = this.dialog.value?.returnValue ?? "";

    this.answer = undefined;
    answer?.(picked === "" ? undefined : picked);
  };

  private readonly onPick = (event: CustomEvent<{ value: string }>) => {
    this.dialog.value?.close(event.detail.value);
  };

  override render() {
    const asking = this.asking;

    return html`<gw-dialog
      heading="Move to another machine"
      ${ref(this.dialog)}
      @close=${this.onClose}
    >
      <p>
        <strong>${asking?.title}</strong> is on
        ${machineLabel(asking?.names ?? new Map(), asking?.from ?? "")}. It
        stops a running turn first.
        ${
          asking?.coordinator === true
            ? `Its workers on ${machineLabel(asking.names, asking.from)} go with it; workers on other machines stay where they are.`
            : "Its subagents and changes go with it."
        }
      </p>
      <gw-option-list
        label="Machines"
        .options=${asking === undefined ? [] : optionsOf(asking)}
        ${ref(this.list)}
        @pick=${this.onPick}
      ></gw-option-list>
      <ul>
        ${(asking === undefined ? [] : notesOf(asking)).map(
          (note) => html`<li>${note}</li>`,
        )}
      </ul>
      <gw-button slot="actions" appearance="plain" variant="neutral" value=""
        >Cancel</gw-button
      >
    </gw-dialog>`;
  }
}

customElements.define("upkeep-move-dialog", MoveDialog);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-move-dialog": MoveDialog;
  }
}
