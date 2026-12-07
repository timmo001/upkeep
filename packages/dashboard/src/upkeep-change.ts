/**
 * `upkeep-change`: the Change button, which asks for one change across the
 * repositories you pick. Its menu offers where it's made: on any worker,
 * where the change job's agent makes it, checks and pushes each by itself,
 * or in Herdr on each machine that's up and can open agents, the one the
 * dashboard is open on first, for an agent you steer. With no such machine
 * it's a plain button. Picking one opens a form with a searchable picker of
 * the tracked repositories, holding `repos` to start with, and the prompt.
 */
import "@timmo001/groundwork-ui/define/gw-input.ts";
import { GwInput } from "@timmo001/groundwork-ui/gw-input.ts";
import type { MenuItem } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import "@timmo001/groundwork-ui/define/gw-popover.ts";
import { GwPopover } from "@timmo001/groundwork-ui/gw-popover.ts";
import "@timmo001/groundwork-ui/define/gw-select.ts";
import { GwSelect } from "@timmo001/groundwork-ui/gw-select.ts";
import { AsyncResult } from "effect/reactivity";
import { css, html, LitElement } from "lit";
import { ref } from "lit/directives/ref.js";
import { AtomController, registry } from "./AtomController.ts";
import { titlesOf } from "./entries.ts";
import {
  phPaperPlaneRight,
  phRobot,
  phTerminalWindow,
  phWrench,
} from "./icons.ts";
import { firstMachine, hereOf, machinesFor, pickMachine } from "./machines.ts";
import { chosen } from "./ui.ts";
import { agents, here, repos, requestChange } from "./upkeep.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import "@timmo001/groundwork-ui/define/layout.ts";

/** The menu's value for making it on any worker. */
const anyWorker = "any";

/** The longest prompt the change commands take. */
const maxPrompt = 4000;

export class UpkeepChange extends LitElement {
  static override properties = {
    repos: { attribute: false },
    size: {},
  };

  static override styles = css`
    :host {
      display: inline-flex;
    }

    gw-popover {
      --gw-popover-width: 26rem;
    }
  `;

  /** The repositories picked when the form opens, such as a repo page's own. */
  declare repos: ReadonlyArray<string>;

  /** The button's size. */
  declare size: "xs" | "small" | "medium";

  readonly #repos = new AtomController(this, () => repos);

  readonly #agents = new AtomController(this, () => agents);

  readonly #here = new AtomController(this, () => here);

  #popover: GwPopover | undefined;

  #prompt: GwInput | undefined;

  /** The worker it opens on in Herdr, or null for any worker. */
  #worker: string | null = null;

  /** The repositories picked in the form. */
  #picked: ReadonlyArray<string> = [];

  #text = "";

  constructor() {
    super();
    this.repos = [];
    this.size = "medium";
  }

  /** The machines that can open an agent, the first to offer leading. */
  #machines() {
    const result = this.#agents.value;

    const machines = AsyncResult.isSuccess(result)
      ? machinesFor(result.value, "launch")
      : [];

    const first = firstMachine(machines, hereOf(this.#here.value));

    return first === undefined
      ? machines
      : [first, ...machines.filter((each) => each !== first)];
  }

  /** Open the form beside `anchor`, for making it on `worker` or any worker. */
  #open(anchor: Element | undefined, worker: string | null) {
    this.#worker = worker;
    this.#picked = this.repos;
    this.#text = "";

    if (this.#prompt !== undefined) this.#prompt.value = "";

    if (worker !== null) pickMachine(worker);

    this.requestUpdate();
    this.#popover?.show(anchor);
  }

  /** Ask for the change, as the form closed with Send. */
  #sent() {
    const prompt = this.#text.trim();

    if (
      this.#popover?.returnValue !== "send" ||
      prompt === "" ||
      this.#picked.length === 0
    )
      return;

    registry.set(requestChange, {
      worker: this.#worker,
      repos: this.#picked,
      prompt,
    });
  }

  #trigger(machines: ReadonlyArray<string>) {
    if (machines.length === 0) {
      return html`<gw-button
        size=${this.size}
        appearance="outlined"
        variant="neutral"
        icon=${phWrench}
        title="Have an agent make a change across the repositories you pick"
        @click=${(event: Event) =>
          this.#open(
            event.currentTarget instanceof Element
              ? event.currentTarget
              : undefined,
            null,
          )}
        >Change</gw-button
      >`;
    }

    const items: MenuItem[] = [
      {
        value: anyWorker,
        label: "On any worker",
        description: "An agent makes it by itself, checking and pushing each",
        icon: phRobot,
      },
      ...machines.map((worker) => ({
        value: worker,
        label: `In Herdr on ${worker}`,
        description: "Opens an agent you steer",
        icon: phTerminalWindow,
      })),
    ];

    return html`<gw-menu-button
      size=${this.size}
      appearance="outlined"
      icon=${phWrench}
      label="Change"
      heading="Make a change"
      .items=${items}
      @select=${(event: Event) => {
        const value = chosen(event);

        this.#open(
          event.currentTarget instanceof Element
            ? event.currentTarget
            : undefined,
          value === anyWorker ? null : value,
        );
      }}
    ></gw-menu-button>`;
  }

  #form() {
    const result = this.#repos.value;
    const tracked = AsyncResult.isSuccess(result) ? result.value : [];
    const titles = titlesOf(tracked);

    const options = tracked
      .map((each) => ({
        value: each.repo,
        label: titles.get(each.repo.toLowerCase()) ?? each.repo,
        description: each.repo,
      }))
      .toSorted((a, b) => a.label.localeCompare(b.label));

    const ready = this.#picked.length > 0 && this.#text.trim() !== "";

    return html`<gw-popover
      heading=${
        this.#worker === null
          ? "Change on any worker"
          : `Change in Herdr on ${this.#worker}`
      }
      ${ref((element) => {
        this.#popover = element instanceof GwPopover ? element : undefined;
      })}
      @close=${() => this.#sent()}
    >
      <gw-stack gap="s">
        <gw-select
          label="Repositories"
          multiple
          search="always"
          search-label="Search repositories"
          placeholder="Pick one or more"
          .options=${options}
          .values=${this.#picked}
          @change=${(event: Event) => {
            if (!(event.currentTarget instanceof GwSelect)) return;

            this.#picked = event.currentTarget.values;
            this.requestUpdate();
          }}
        ></gw-select>
        <gw-input
          label="Change"
          multiline
          rows="4"
          maxlength=${maxPrompt}
          autofocus
          hint=${
            this.#worker === null
              ? "Made once and carried to each, then checked and pushed on its own"
              : "The agent opens in the first repository's checkout, with where the others are"
          }
          ${ref((element) => {
            this.#prompt = element instanceof GwInput ? element : undefined;
          })}
          @input=${(event: Event) => {
            this.#text =
              event.currentTarget instanceof GwInput
                ? event.currentTarget.value
                : "";
            this.requestUpdate();
          }}
        ></gw-input>
      </gw-stack>
      <gw-button
        slot="actions"
        size="small"
        value="send"
        icon=${phPaperPlaneRight}
        ?disabled=${!ready}
        >${this.#worker === null ? "Make it" : "Open agent"}</gw-button
      >
    </gw-popover>`;
  }

  override render() {
    return html`${this.#trigger(this.#machines())}${this.#form()}`;
  }
}

customElements.define("upkeep-change", UpkeepChange);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-change": UpkeepChange;
  }
}
