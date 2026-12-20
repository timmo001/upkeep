/**
 * The composer, `<upkeep-composer>`: the card under the chat that he writes
 * to a coordinator in. It grows with what's typed up to a cap and then
 * scrolls; Enter sends, Shift+Enter writes a new line, and Ctrl or Cmd+Enter
 * sends from anywhere in the text (on a touch screen Enter writes a line and
 * only Ctrl or Cmd+Enter sends, as OpenCode's desktop app does). ArrowUp at
 * the start of the box and ArrowDown at its end walk back and forward
 * through what was sent, and Escape clears the box and a second one leaves
 * it. Escape clears through the editing commands, so Ctrl+Z restores the
 * text, and sets it aside in that history, so ArrowUp brings it back where
 * a browser's undo doesn't reach. The draft and the history are kept per
 * coordinator in the browser, so they outlast a reload and a switch of chat.
 *
 * It is always a card, as in T3 Code and OpenCode: a note when Send starts a
 * session, a box at least two lines tall that grows to a cap, and a toolbar
 * under it. The toolbar says who it goes to, with the session's state and
 * clock (and why, when it's waiting) and how many messages are queued behind
 * each other, and has Send at its end, where Stop will take its place while
 * a session runs. It never wraps: the name gives way first, then the state
 * from its end, and nothing on the card appears or goes away with the state,
 * so it never moves the transcript.
 *
 * It sends nothing itself: it tells the chat what he wrote
 * (`composer-send`), which queues it in the outbox and shows it as a
 * pending bubble, so the box is empty and focused again at once. The
 * textarea is the app's own: Groundwork's `gw-input` is a labelled, bordered
 * field that doesn't grow, so a composer card with one inside it would carry
 * two borders (see `groundwork-gaps.md`).
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-spinner.ts";
import { fadeIn, getStorage, motionDuration } from "@timmo001/groundwork-ui";
import { Option, Schema } from "effect";
import { css, html, LitElement, nothing, type PropertyValues } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { live } from "lit/directives/live.js";
import { phArrowUp, phInfo } from "../icons.ts";
import { clock, keyboardInset, type Lane } from "./lane.ts";
import {
  idle,
  newer,
  older,
  remember,
  setAside,
  type Recall,
  type Step,
} from "./history.ts";

const storage = getStorage();

const draftKey = (scope: string) => `upkeep.chat.draft.${scope}`;

const historyKey = (scope: string) => `upkeep.chat.history.${scope}`;

const Text = Schema.String;

const Texts = Schema.Array(Schema.String);

/** The unsent text kept for a coordinator's chat. */
export const readDraft = (scope: string) =>
  Option.getOrElse(
    Schema.decodeUnknownOption(Text)(storage.get(draftKey(scope))),
    () => "",
  );

/** Keeps the unsent text for a coordinator's chat; an empty one is forgotten. */
export const writeDraft = (scope: string, text: string) =>
  storage.set(draftKey(scope), text === "" ? undefined : text);

const readHistory = (scope: string): ReadonlyArray<string> =>
  Option.getOrElse(
    Schema.decodeUnknownOption(Texts)(storage.get(historyKey(scope))),
    () => [],
  );

const touchQuery = "(hover: none) and (pointer: coarse)";

/** A touch screen, where Enter is for writing a new line and the button sends. */
const touchFirst = () => window.matchMedia(touchQuery).matches;

export interface ComposerSend {
  readonly text: string;
}

export class Composer extends LitElement {
  static override readonly properties = {
    name: {},
    scope: {},
    starts: { type: Boolean },
    blocked: {},
    lane: { attribute: false },
    idle: { type: Boolean },
    queued: { type: Number },
    since: { type: Number },
    until: {},
    announce: {},
    text: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: block;
      flex: none;
      box-sizing: border-box;
      padding-block: var(--gw-space-2, 0.5rem)
        max(var(--gw-space-3, 0.75rem), env(safe-area-inset-bottom));
      padding-inline: max(var(--gw-space-3, 0.75rem), env(safe-area-inset-left))
        max(var(--gw-space-3, 0.75rem), env(safe-area-inset-right));
      margin-block-end: var(--keyboard, 0px);
    }

    form {
      position: relative;
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      max-inline-size: 60rem;
      margin-inline: auto;
      border: var(--gw-border-width, 1px) solid
        var(--gw-color-border-normal, GrayText);
      border-radius: var(--gw-radius-panel, 0.5rem);
      background: var(--gw-color-surface-raised, Canvas);
      box-shadow: var(--gw-shadow-s, none);
      transition:
        border-color var(--gw-motion-instant, 100ms)
          var(--gw-motion-easing, ease),
        box-shadow var(--gw-motion-instant, 100ms) var(--gw-motion-easing, ease);
    }

    form:focus-within {
      border-color: var(--gw-color-focus, Highlight);
      box-shadow: 0 0 0 var(--gw-border-width, 1px)
        var(--gw-color-focus, Highlight);
    }

    form[data-blocked] {
      background: var(--gw-color-fill-neutral-disabled, transparent);
    }

    /* What Send will do, or why it can't, set apart from the box so it isn't read as typed text */
    .note {
      display: flex;
      align-items: flex-start;
      gap: var(--gw-space-2, 0.5rem);
      margin: 0;
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      border-block-end: 1px solid var(--gw-color-border-quiet, GrayText);
      color: var(--gw-color-text-secondary, GrayText);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .note[data-blocked] {
      color: var(--gw-color-text-primary, CanvasText);
    }

    .note svg {
      flex: none;
      inline-size: 1.125rem;
      block-size: 1.125rem;
      /* the note's first line is taller than the icon */
      margin-block: 0.1875rem 0;
      fill: currentColor;
    }

    textarea {
      display: block;
      box-sizing: border-box;
      inline-size: 100%;
      /* Two lines, always */
      min-block-size: calc(3em + 1.25rem);
      max-block-size: min(14rem, 40dvh);
      padding: 0.625rem var(--gw-space-3, 0.75rem);
      border: 0;
      background: transparent;
      color: var(--gw-color-text-primary, CanvasText);
      font: inherit;
      font-size: var(--gw-font-size-m, 1rem);
      line-height: 1.5;
      resize: none;
      outline: none;
      overflow-y: auto;
      field-sizing: content;
    }

    textarea::placeholder {
      color: var(--gw-color-text-secondary, GrayText);
    }

    textarea:disabled {
      color: var(--gw-color-text-disabled, GrayText);
    }

    .toolbar {
      display: flex;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
      padding: 0 var(--gw-space-2, 0.5rem) var(--gw-space-2, 0.5rem)
        var(--gw-space-3, 0.75rem);
    }

    .who {
      display: flex;
      flex: 1;
      min-inline-size: 0;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
      overflow: hidden;
    }

    .who gw-chip {
      min-inline-size: 0;
      max-inline-size: 100%;
    }

    /* The queued count never shrinks or wraps; the chip beside it gives way */
    .who gw-chip[data-queued] {
      flex: none;
      white-space: nowrap;
    }

    /*
     * gw-chip's inner content box won't shrink below its text, so the chip
     * is a one-column grid, which hands that box the chip's own width and
     * lets what's in it truncate
     */
    .who gw-chip::part(chip) {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      min-inline-size: 0;
      overflow: hidden;
    }

    .who gw-chip gw-spinner {
      --gw-spinner-size: 0.875rem;
      --gw-motion-delay: 0ms;
      flex: none;
    }

    /*
     * Who it goes to gives way first, then the state from its end. A
     * waiting reason is the long part, so it gives way before the name does,
     * but keeps room for its own first word.
     */
    .who .name {
      flex: 0 100 auto;
      min-inline-size: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .who .state {
      flex: 0 0.01 auto;
      min-inline-size: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      font-weight: var(--gw-font-weight-normal, 400);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }

    .who gw-chip[data-why] .name {
      flex-shrink: 0.01;
    }

    .who gw-chip[data-why] .state {
      flex-shrink: 100;
      min-inline-size: 9ch;
    }

    /* Stop will take Send's place here while a session runs */
    .act {
      flex: none;
      display: flex;
      align-items: center;
    }

    /* Disabled, Send stays an outline of its own at the disabled text's contrast, rather than grey on grey */
    gw-button[data-send][disabled]::part(button) {
      border-color: var(--gw-color-text-disabled, GrayText);
      background: transparent;
      color: var(--gw-color-text-disabled, GrayText);
    }

    .sr {
      position: absolute;
      inline-size: 1px;
      block-size: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }

    @media (max-width: 22.5rem) {
      /* The word and clock already say it, and a 320px chip has no room for both */
      .who gw-chip gw-spinner {
        display: none;
      }
    }

    @media (max-height: 30rem) {
      :host {
        padding-block-start: var(--gw-space-1, 0.25rem);
      }

      .note {
        padding-block: var(--gw-space-1, 0.25rem);
      }

      textarea {
        max-block-size: 6rem;
        padding-block: var(--gw-space-1, 0.25rem);
        min-block-size: calc(3em + 0.5rem);
      }

      .toolbar {
        padding-block-end: var(--gw-space-1, 0.25rem);
      }
    }
  `;

  /** Who it writes to, for the placeholder and the label. */
  declare name: string;
  /** What the draft and history are kept under: the coordinator's id. */
  declare scope: string;
  /** There is no running session: Send starts one with the message. */
  declare starts: boolean;
  /** Why nothing can be sent, when that's so. */
  declare blocked: string | undefined;
  /** The session is busy: what it's doing, with a clock when it runs. */
  declare lane: Lane | undefined;
  /** The session is at rest, with nothing to do until written to. */
  declare idle: boolean;
  /** How many messages are waiting behind another to be sent. */
  declare queued: number;
  /** When the session's busy stretch began, in epoch milliseconds. */
  declare since: number | undefined;
  /** Why it's waiting, when it is. */
  declare until: string | undefined;
  /** What the outbox says for assistive technology: sent, sending, failed. */
  declare announce: string;
  declare private text: string;

  private loaded: string | undefined;
  private history: ReadonlyArray<string> = [];
  private recall: Recall = idle;
  private unsubscribe: (() => void) | undefined;
  private ticking: number | undefined;
  private noteShown = false;

  private readonly box = createRef<HTMLTextAreaElement>();
  private readonly noteRef = createRef<HTMLElement>();

  constructor() {
    super();
    this.name = "";
    this.scope = "";
    this.starts = false;
    this.blocked = undefined;
    this.lane = undefined;
    this.idle = false;
    this.queued = 0;
    this.since = undefined;
    this.until = undefined;
    this.announce = "";
    this.text = "";
  }

  /** Moves the keyboard to the box. */
  override focus() {
    // On its first render the box isn't there yet
    if (this.box.value === undefined)
      void this.updateComplete.then(() => this.box.value?.focus());
    else this.box.value.focus();
  }

  private readonly onViewport = () => {
    const visual = window.visualViewport;

    if (visual === null) return;

    const inset = keyboardInset(window.innerHeight, visual);

    this.style.setProperty("--keyboard", `${inset}px`);
  };

  private readonly onHide = () => this.keep();

  // The shortcut text, enterkeyhint and title follow a keyboard being attached or removed
  private readonly onPointer = () => this.requestUpdate();

  private pointer: MediaQueryList | undefined;

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("pagehide", this.onHide);
    this.pointer = window.matchMedia(touchQuery);
    this.pointer.addEventListener("change", this.onPointer);
    window.visualViewport?.addEventListener("resize", this.onViewport);
    window.visualViewport?.addEventListener("scroll", this.onViewport);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("pagehide", this.onHide);
    this.pointer?.removeEventListener("change", this.onPointer);
    this.pointer = undefined;
    window.visualViewport?.removeEventListener("resize", this.onViewport);
    window.visualViewport?.removeEventListener("scroll", this.onViewport);
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.loaded = undefined;
    window.clearInterval(this.ticking);
    this.ticking = undefined;
  }

  /** Keeps the box's text under the coordinator it was written for. */
  private keep() {
    if (this.loaded !== undefined) writeDraft(this.loaded, this.text);
  }

  /** Shows the coordinator's own draft and history, after setting the last one's aside. */
  private load() {
    this.unsubscribe?.();
    this.keep();

    this.loaded = this.scope;
    this.text = readDraft(this.scope);
    this.history = readHistory(this.scope);
    this.recall = idle;

    // Another part of the page writing the draft, such as a share landing in it
    this.unsubscribe = storage.subscribe(draftKey(this.scope), () => {
      const now = readDraft(this.scope);

      if (now !== this.text) {
        this.text = now;
        this.recall = idle;
      }
    });
  }

  override willUpdate(changed: PropertyValues<this>) {
    if (changed.has("scope") || this.loaded === undefined) this.load();
  }

  private readonly onInput = (event: Event) => {
    if (!(event.target instanceof HTMLTextAreaElement)) return;

    this.text = event.target.value;
    this.recall = idle;
    this.keep();
  };

  private put(step: Step) {
    this.text = step.text;
    this.recall = step.recall;
    this.keep();

    void this.updateComplete.then(() => {
      const box = this.box.value;

      if (box === undefined) return;

      const at = step.caret === "start" ? 0 : box.value.length;

      box.setSelectionRange(at, at);
    });
  }

  /**
   * Escape on a draft: the text goes through the browser's own editing
   * commands, so Ctrl+Z puts it back, and it's set aside in the history too,
   * so ArrowUp does where a browser's undo doesn't reach.
   */
  private clear(box: HTMLTextAreaElement) {
    this.history = setAside(this.history, this.text);
    storage.set(historyKey(this.scope), [...this.history]);

    box.select();

    if (!document.execCommand("delete") || box.value !== "") {
      this.text = "";
      this.recall = idle;
      this.keep();
    }
  }

  private send() {
    const text = this.text.trim();

    if (this.blocked !== undefined || text === "") return;

    this.history = remember(this.history, text);
    storage.set(historyKey(this.scope), [...this.history]);

    this.text = "";
    this.recall = idle;
    this.keep();

    this.dispatchEvent(
      new CustomEvent<ComposerSend>("composer-send", {
        detail: { text },
        bubbles: true,
        composed: true,
      }),
    );

    // The pointer or the Send button had the focus; typing carries on from here
    this.box.value?.focus();
  }

  private readonly onKey = (event: KeyboardEvent) => {
    // Enter that picks an IME candidate is the IME's
    if (event.isComposing || event.keyCode === 229) return;

    const box = event.currentTarget;

    if (!(box instanceof HTMLTextAreaElement)) return;

    if (event.key === "Enter") {
      const chord = event.ctrlKey || event.metaKey;

      if (chord || (!event.shiftKey && !event.altKey && !touchFirst())) {
        event.preventDefault();

        // Holding the key down doesn't send the next message too
        if (!event.repeat) this.send();
      }

      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();

      if (this.text === "") box.blur();
      else this.clear(box);

      return;
    }

    if (
      (event.key !== "ArrowUp" && event.key !== "ArrowDown") ||
      event.shiftKey ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      box.selectionStart !== box.selectionEnd
    )
      return;

    // Once a message is recalled, the arrows keep walking from any caret on its first or last line
    const walking = this.recall.index !== idle.index;

    const atStart =
      box.selectionStart === 0 ||
      (walking && !box.value.slice(0, box.selectionStart).includes("\n"));

    const atEnd =
      box.selectionStart === box.value.length ||
      (walking && !box.value.slice(box.selectionStart).includes("\n"));

    const step =
      event.key === "ArrowUp"
        ? atStart
          ? older(this.history, this.recall, this.text)
          : undefined
        : atEnd
          ? newer(this.history, this.recall)
          : undefined;

    if (step === undefined) return;

    event.preventDefault();
    this.put(step);
  };

  private readonly onSubmit = (event: Event) => {
    event.preventDefault();
    this.send();
  };

  override updated() {
    const box = this.box.value;

    // Where `field-sizing` isn't known the box is sized to its text here
    if (box !== undefined && !CSS.supports("field-sizing", "content")) {
      box.style.blockSize = "auto";
      box.style.blockSize = `${box.scrollHeight}px`;
    }

    const note = this.noteRef.value;

    if (note !== undefined && !this.noteShown) {
      fadeIn(note, { duration: motionDuration(note, "--gw-motion-fast", 150) });
    }

    this.noteShown = note !== undefined;

    const running = this.lane?.clock === true && this.since !== undefined;

    if (running && this.ticking === undefined)
      this.ticking = window.setInterval(() => this.requestUpdate(), 1000);

    if (!running && this.ticking !== undefined) {
      window.clearInterval(this.ticking);
      this.ticking = undefined;
    }
  }

  private noteView() {
    if (this.blocked !== undefined)
      return html`<p class="note" data-blocked ${ref(this.noteRef)}>
        ${this.blocked}
      </p>`;

    if (!this.starts) return nothing;

    return html`<p class="note" data-no-session ${ref(this.noteRef)}>
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d=${phInfo}></path>
      </svg>
      <span
        >${this.name} isn't running right now. Send starts a new session with
        your message.</span
      >
    </p>`;
  }

  /** What the session is doing, in the chip beside who it goes to. */
  private stateLabel() {
    if (this.blocked !== undefined) return undefined;

    if (this.lane !== undefined) return this.lane.label;

    if (this.starts) return "Not running";

    return this.idle ? "Idle" : undefined;
  }

  private stateView(label: string | undefined, why: string | undefined) {
    if (label === undefined) return nothing;

    const lane = this.lane;

    const elapsed =
      lane?.clock === true && this.since !== undefined
        ? clock(Date.now() - this.since)
        : undefined;

    return html`<span class="state" data-lane role="status"
      ><span data-label>${label}</span>${
        elapsed === undefined
          ? nothing
          : html` <span data-clock aria-hidden="true">${elapsed}</span>`
      }${why === undefined ? nothing : html` <span data-why>· ${why}</span>`}</span
    >`;
  }

  override render() {
    const empty = this.text.trim() === "";
    const touch = touchFirst();
    const who = this.name === "" ? "the coordinator" : this.name;
    const lane = this.lane;
    const label = this.stateLabel();

    const why =
      this.until === undefined || this.until === "" ? undefined : this.until;

    // The whole line, for when the chip has no room for it
    const whole = [who, label, why]
      .filter((part) => part !== undefined)
      .join(" · ");

    const shortcut = touch
      ? "Ctrl+Enter to send · Enter for a new line"
      : "Enter to send · Shift+Enter for a new line";

    const title = this.starts
      ? `Start ${who} with this message`
      : `Send to ${who}`;

    return html`<form
      class="composer"
      ?data-blocked=${this.blocked !== undefined}
      @submit=${this.onSubmit}
    >
      ${this.noteView()}
      <textarea
        data-composer
        rows="2"
        enterkeyhint=${touch ? "enter" : "send"}
        aria-label=${`Message ${who}`}
        aria-describedby="how"
        placeholder=${this.starts ? `Message ${who} to start it` : `Message ${who}`}
        ?disabled=${this.blocked !== undefined}
        .value=${live(this.text)}
        @input=${this.onInput}
        @keydown=${this.onKey}
        ${ref(this.box)}
      ></textarea>
      <div class="toolbar">
        <div class="who">
          <gw-chip
            size="small"
            tone=${lane?.clock === true ? "success" : lane === undefined ? "neutral" : "warning"}
            title=${whole}
            ?data-why=${label !== undefined && why !== undefined}
            data-to
          >
            ${lane?.clock === true ? html`<gw-spinner aria-hidden="true"></gw-spinner>` : nothing}
            <span class="name">${who}</span> ${this.stateView(label, why)}
          </gw-chip>
          ${
            this.queued > 0
              ? html`<gw-chip size="small" data-queued
                  >${this.queued} queued</gw-chip
                >`
              : nothing
          }
        </div>
        <div class="act">
          <gw-button
            type="submit"
            data-send
            size="small"
            appearance="accent"
            icon=${phArrowUp}
            labels="hide"
            label=${title}
            title=${`${title} (${shortcut})`}
            ?disabled=${empty || this.blocked !== undefined}
            >${this.starts ? "Start" : "Send"}</gw-button
          >
        </div>
      </div>
      <span class="sr" id="how"
        >${shortcut}. Up and Down arrows at the start and end of the box recall
        earlier messages. Escape clears the box; Ctrl+Z or Up arrow brings the
        text back.</span
      >
      <span class="sr" aria-live="polite" data-announce>${this.announce}</span>
    </form>`;
  }
}

customElements.define("upkeep-composer", Composer);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-composer": Composer;
  }
}
