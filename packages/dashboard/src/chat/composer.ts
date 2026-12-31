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
 * Typing `/` first in the box lists the commands, and `@` or `#` starting a
 * word the skills or the things in Upkeep, in `gw-suggestions` with the
 * picker's own rows. A pick replaces the typed word: a command by its name, a
 * skill or a thing by a chip.
 *
 * While there is text, a file or a chip the toolbar has Clear, which takes all
 * of them at once and sets the text aside as Escape does. Undo stands in its
 * place for a few seconds, only while the box stays as Clear left it.
 *
 * It is always a card, as in T3 Code and OpenCode: a note when Send starts a
 * session, a box at least two lines tall that grows to a cap, the files
 * attached (chips with a remove button, a thumbnail for an image), and a
 * toolbar under it. The toolbar has a + at its start, whose menu takes a
 * photo where there's a camera, picks photos or files (which also arrive by
 * paste and by drop on the card, under the contract's caps), takes a
 * screenshot on a desktop, and opens the picker of commands, skills,
 * templates and things in Upkeep; then how many
 * messages are queued behind each other, the `model` slot for the chat's
 * model button (which the chat owns) and Send at its end. While the session
 * works Stop sits beside Send (Escape in an empty box does the same), and
 * Send has a menu, opened by right-click, a long press or the menu key: Queue,
 * which is Send, and Steer, which interrupts the turn and sends at once. It
 * never wraps: the model button gives way first, and a phone shows the queued
 * count as a number by a stack icon. The card doesn't name the coordinator
 * (the header, the box's hint and Send's label do) or show the session's
 * state, which is said to assistive technology as it changes.
 *
 * In the Android app, where the phone has a speech prompt, a button beside
 * Send swaps the box for Tap to speak, and switching opens the prompt at once.
 * What's heard is added to the draft, shown above the button, and waits there
 * for Send. The phone remembers which of the two was used last.
 *
 * It sends nothing itself: it tells the chat what he wrote
 * (`composer-send`, with the files and whether it steers, cancelled by the chat
 * when it couldn't take the message, which puts it back in the box) or that he stopped
 * the turn (`composer-stop`). The chat queues a message in the outbox and
 * shows it as a pending bubble, so the box is empty and focused again at
 * once. The
 * textarea is the app's own: Groundwork's `gw-input` is a labelled, bordered
 * field that doesn't grow, so a composer card with one inside it would carry
 * two borders (see `groundwork-gaps.md`).
 *
 * `plain` cuts it down for a light user's page: the box, +, voice and Send,
 * the + offering only photos and files, no one named, nothing to stop or
 * steer, and `prompt` as its hint. With `ideas`, a button so named takes
 * Send's place while the box is empty, and fires `composer-ideas`.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-context-menu.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import type { MenuItem } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import type { OptionItem } from "@timmo001/groundwork-ui/gw-option-list.ts";
import type { GwSuggestions } from "@timmo001/groundwork-ui/gw-suggestions.ts";
import { fadeIn, motionDuration } from "@timmo001/groundwork-ui/motion.ts";
import { getStorage } from "@timmo001/groundwork-ui/storage.ts";
import { Option, Schema } from "effect";
import { css, html, LitElement, nothing, type PropertyValues } from "lit";
import { createRef, ref } from "lit/directives/ref.js";
import { live } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import type { Catalog, UpkeepAction } from "@upkeep/api/sessions/Schema";
import { pictureTypes } from "@upkeep/api/files";
import { appSpeech, cameraAvailable } from "../android-app.ts";
import {
  phArrowCircleUp,
  phArrowCounterClockwise,
  phArrowUp,
  phCamera,
  phFile,
  phFileText,
  phImage,
  phInfo,
  phKeyboard,
  phLightbulb,
  phMicrophone,
  phMonitor,
  phPlus,
  phPuzzlePiece,
  phSquaresFour,
  phStack,
  phStop,
  phTerminal,
  phX,
} from "../icons.ts";
import {
  admit,
  type Attached,
  mimeOf,
  nameOf,
  refusalLines,
  sizeLabel,
} from "./attachments.ts";
import { keyboardInset } from "./lane.ts";
import {
  idle,
  newer,
  older,
  remember,
  setAside,
  type Recall,
  type Step,
} from "./history.ts";
import type { UpkeepListing } from "./from-upkeep.ts";
import { withItems } from "./items.ts";
import { PendingCommand, PendingItem, PendingSkill } from "./outbox.ts";
import {
  commandRows,
  itemIcons,
  skillRows,
  upkeepRows,
  words,
  type AddPicker,
  type Mode,
  type Picked,
  type Row,
} from "./picker.ts";
import "./picker.ts";
import { opensSlash, readSlash } from "./slash.ts";
import { isNumber, readTrigger, type Trigger } from "./trigger.ts";

const storage = getStorage();

/** What each trigger lists. */
const listed = { "/": "commands", "@": "skills", "#": "upkeep" } as const;

type Listed = (typeof listed)[Trigger["kind"]];

/** The one row of a list that has nothing to pick yet, saying why. */
const unpickable = (label: string): ReadonlyArray<OptionItem> => [
  { value: "unread", label, disabled: true },
];

const draftKey = (scope: string) => `upkeep.chat.draft.${scope}`;

const historyKey = (scope: string) => `upkeep.chat.history.${scope}`;

const skillsKey = (scope: string) => `upkeep.chat.skills.${scope}`;

const itemsKey = (scope: string) => `upkeep.chat.items.${scope}`;

/** How long Send waits for the catalogue before sending the words as they are. */
const catalogLimit = 5000;

/** How long Undo stands where Clear was. */
const undoLimit = 6000;

/** How long Send stays greyed after sending, before Ideas takes its place. */
const sentPause = 1000;

/** What Clear took from the box. */
interface Cleared {
  readonly text: string;
  readonly attached: ReadonlyArray<Attached>;
  readonly skills: ReadonlyArray<PendingSkill>;
  readonly items: ReadonlyArray<PendingItem>;
}

/** Whether the box was last used by voice or typed in, on this phone. */
const inputKey = "upkeep.chat.input";

/** The most a light user's message holds, which the server refuses past. */
const plainLength = 4000;

/** What was heard, after what's already in the box. */
const afterDraft = (draft: string, heard: string) =>
  draft === "" || /\s$/.test(draft) ? `${draft}${heard}` : `${draft} ${heard}`;

const Text = Schema.String;

const Texts = Schema.Array(Schema.String);

const Skills = Schema.Array(PendingSkill);

const Items = Schema.Array(PendingItem);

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

const readSkills = (scope: string): ReadonlyArray<PendingSkill> =>
  Option.getOrElse(
    Schema.decodeUnknownOption(Skills)(storage.get(skillsKey(scope))),
    () => [],
  );

const readItems = (scope: string): ReadonlyArray<PendingItem> =>
  Option.getOrElse(
    Schema.decodeUnknownOption(Items)(storage.get(itemsKey(scope))),
    () => [],
  );

const touchQuery = "(hover: none) and (pointer: coarse)";

/** A touch screen, where Enter is for writing a new line and the button sends. */
const touchFirst = () => window.matchMedia(touchQuery).matches;

/** Whether the browser can share a picture of the screen; a phone's can't. */
const canCapture = () =>
  !touchFirst() && navigator.mediaDevices?.getDisplayMedia !== undefined;

/** One frame of what's picked to share, as a PNG; the sharing stops at once. */
const screenFrame = async () => {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });

  try {
    const video = document.createElement("video");

    video.muted = true;
    video.srcObject = stream;
    await video.play();

    const canvas = document.createElement("canvas");

    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d")?.drawImage(video, 0, 0);

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/png"),
    );

    if (blob === null) throw new Error("No picture to take");

    return new File([blob], "screenshot.png", { type: "image/png" });
  } finally {
    for (const track of stream.getTracks()) track.stop();
  }
};

export interface ComposerSend {
  readonly text: string;
  /** The files that go with it. */
  readonly attachments: ReadonlyArray<Attached>;
  /** Interrupt the turn that's running and send this now, rather than queueing it. */
  readonly steer: boolean;
  /** The skills that go with it. */
  readonly skills: ReadonlyArray<PendingSkill>;
  /** What's attached from Upkeep, which the text's closing lines name. */
  readonly items: ReadonlyArray<PendingItem>;
  /** Set when the text runs a command. */
  readonly command?: PendingCommand;
}

/** One of Upkeep's own actions, for the chat to carry out. */
export interface ComposerUpkeep {
  readonly action: UpkeepAction;
  /** What to rename the session to; "" asks for it. */
  readonly title: string;
}

/** What the Send menu offers while a session works: today's outbox, or an interrupt first. */
const sendItems = (blank: boolean) => [
  {
    value: "queue",
    label: "Queue",
    description: "Send it in turn, after anything already waiting",
    icon: phStack,
    disabled: blank,
  },
  {
    value: "steer",
    label: "Steer",
    description: "Interrupt the turn and send it now",
    icon: phArrowCircleUp,
    disabled: blank,
  },
];

export class Composer extends LitElement {
  static override readonly properties = {
    name: {},
    scope: {},
    starts: { type: Boolean },
    blocked: {},
    note: {},
    sessionState: {},
    working: { type: Boolean },
    stopping: { type: Boolean },
    queued: { type: Number },
    announce: {},
    plain: { type: Boolean },
    prompt: {},
    ideas: {},
    justSent: { state: true },
    catalog: { attribute: false },
    catalogFailure: { attribute: false },
    upkeep: { attribute: false },
    listReady: { state: true },
    skills: { state: true },
    items: { state: true },
    text: { state: true },
    attached: { state: true },
    cleared: { state: true },
    problem: { state: true },
    dragging: { state: true },
    voice: { state: true },
    listening: { state: true },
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
      /* Two lines, always, and as tall as the voice box that can stand in its place */
      min-block-size: calc(3em + 2 * var(--gw-space-2, 0.5rem) + 0.25rem);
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

    /* By voice, the draft and Tap to speak stand where the box does, at its height until there are words */
    .voice {
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
    }

    .heard {
      max-block-size: min(10rem, 30dvh);
      overflow-y: auto;
      margin-block-end: var(--gw-space-2, 0.5rem);
      color: var(--gw-color-text-primary, CanvasText);
      line-height: 1.5;
      overflow-wrap: anywhere;
    }

    .heard[data-blank] {
      margin: 0;
    }

    form[data-blocked] .heard {
      color: var(--gw-color-text-disabled, GrayText);
    }

    .words {
      white-space: pre-wrap;
    }

    .speak {
      display: block;
    }

    .speak::part(button) {
      inline-size: 100%;
      min-block-size: calc(3 * var(--gw-font-size-m, 1rem) + 0.25rem);
    }

    /* The bar of buttons stands on a lower strip at the card's foot, apart from the place to type */
    .toolbar {
      display: flex;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-2, 0.5rem)
        var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      border-block-start: var(--gw-border-width, 1px) solid
        var(--gw-color-border-quiet, GrayText);
      /* Inside the card's border, so its corners follow the card's */
      border-end-start-radius: calc(
        var(--gw-radius-panel, 0.5rem) - var(--gw-border-width, 1px)
      );
      border-end-end-radius: calc(
        var(--gw-radius-panel, 0.5rem) - var(--gw-border-width, 1px)
      );
      background: var(--gw-color-surface-lower, Canvas);
    }

    form[data-blocked] .toolbar {
      background: transparent;
    }

    .toolbar.plain .act {
      margin-inline-start: auto;
    }

    /* The queued count never shrinks: the model button gives way to it */
    .queue {
      flex: none;
      white-space: nowrap;
    }

    .queue gw-chip::part(icon) {
      display: none;
    }

    /* A phone has room for the stack icon and the number alone */
    @media (max-width: 24.5rem) {
      .queue gw-chip {
        --gw-chip-scale: 0.6;
      }

      .queue gw-chip::part(icon) {
        display: block;
      }

      .queue .word {
        position: absolute;
        inline-size: 1px;
        block-size: 1px;
        overflow: hidden;
        clip-path: inset(50%);
      }
    }

    /* Clear mid-turn on a phone: what can't be pressed closes up, so none is squeezed out */
    @media (max-width: 30rem) {
      .toolbar:has([data-clear]):has([data-stop]) {
        padding-inline-start: var(--gw-space-2, 0.5rem);
        gap: 0.125rem;
      }

      .toolbar:has([data-clear]):has([data-stop]) [data-clear] {
        margin-inline-start: 0.4375rem;
      }
    }

    /* The model button has the room the others leave, at the far end of it */
    slot[name="model"] {
      display: flex;
      justify-content: flex-end;
      flex: 1 1 0;
      min-inline-size: 0;
      container-type: inline-size;
    }

    ::slotted([slot="model"]) {
      min-inline-size: 0;
    }

    /* It goes first: too narrow to say which model, it isn't shown at all */
    @container (width < 4.75rem) {
      ::slotted([slot="model"]) {
        display: none;
      }
    }

    /* Stop and Send, at the toolbar's end */
    .act {
      flex: none;
      display: flex;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
    }

    /* Each button's press area reaches past its edges to 44px, so no two sit closer than that */
    @media (any-pointer: coarse) {
      .act {
        gap: 0.5625rem;
      }
    }

    .attach,
    [data-clear] {
      flex: none;
    }

    form[data-dragging] {
      border-color: var(--gw-color-focus, Highlight);
      border-style: dashed;
    }

    .files {
      display: flex;
      flex-wrap: wrap;
      gap: var(--gw-space-2, 0.5rem);
      margin: 0;
      padding: 0 var(--gw-space-3, 0.75rem) var(--gw-space-2, 0.5rem);
      list-style: none;
      /* A box holds 20 files, more than a phone has room for above Send */
      max-block-size: min(12rem, 30dvh);
      overflow-y: auto;
    }

    .file {
      display: inline-flex;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
      box-sizing: border-box;
      max-inline-size: 100%;
      min-inline-size: 0;
      padding-inline-start: var(--gw-space-2, 0.5rem);
      border: var(--gw-border-width, 1px) solid
        var(--gw-color-border-quiet, GrayText);
      border-radius: var(--gw-radius-chip, 1rem);
      background: var(--gw-color-fill-neutral-resting, transparent);
      color: var(--gw-color-text-strong, CanvasText);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    .file svg {
      flex: none;
      inline-size: 1.125rem;
      block-size: 1.125rem;
      fill: currentColor;
    }

    .file img {
      flex: none;
      inline-size: 1.75rem;
      block-size: 1.75rem;
      border-radius: var(--gw-radius-s, 0.25rem);
      background: var(--gw-color-surface-base, Canvas);
      object-fit: contain;
    }

    .file .label {
      min-inline-size: 0;
      max-inline-size: 16rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .file .size {
      flex: none;
      color: var(--gw-color-text-secondary, GrayText);
      font-variant-numeric: tabular-nums;
    }

    /* A repository's place is long, so it gives way with the title */
    .file:is([data-item="pull"], [data-item="issue"], [data-item="commit"])
      .size {
      flex: 0 1 auto;
      min-inline-size: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .problem {
      margin: 0;
      padding: 0 var(--gw-space-3, 0.75rem) var(--gw-space-2, 0.5rem);
      color: var(--gw-color-danger, CanvasText);
      font-size: var(--gw-font-size-s, 0.875rem);
      overflow-wrap: anywhere;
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
        min-block-size: calc(3em + 2 * var(--gw-space-1, 0.25rem));
      }

      .voice {
        padding-block: var(--gw-space-1, 0.25rem);
      }

      .heard {
        max-block-size: 3rem;
        margin-block-end: var(--gw-space-1, 0.25rem);
      }

      .files {
        max-block-size: 4.5rem;
      }

      .speak::part(button) {
        min-block-size: calc(3 * var(--gw-font-size-m, 1rem));
      }

      .toolbar {
        padding-block: var(--gw-space-1, 0.25rem);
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
  /** Where Send goes instead, and why, said before anything is sent. */
  declare note: string | undefined;
  /** The session's state in words, said to assistive technology as it changes. */
  declare sessionState: string;
  /** The session is at work, so there is a turn to stop, and Send has a menu. */
  declare working: boolean;
  /** A stop has been asked for and not yet answered. */
  declare stopping: boolean;
  /** How many messages are waiting behind another to be sent. */
  declare queued: number;
  /** What the outbox says for assistive technology: sent, sending, failed. */
  declare announce: string;
  /** Only a box and Send. */
  declare plain: boolean;
  /** The plain box's hint. */
  declare prompt: string;
  /** What the Ideas button says, where the page offers ideas. */
  declare ideas: string | undefined;
  declare private justSent: boolean;
  /** What the box can offer, once the chat has read it. */
  declare catalog: Catalog | undefined;
  /** Why the catalogue couldn't be read, as a sentence. */
  declare catalogFailure: string | undefined;
  /** What From Upkeep offers, once the chat has been asked for it. */
  declare upkeep: UpkeepListing | undefined;
  /** What's attached from Upkeep, kept with the draft. */
  declare private items: ReadonlyArray<PendingItem>;
  /** The chosen skills, kept with the draft. */
  declare private skills: ReadonlyArray<PendingSkill>;
  declare private text: string;
  /** The files that will go with the message, read and ready. */
  declare private attached: ReadonlyArray<Attached>;
  /** What Undo would bring back. */
  declare private cleared: Cleared | undefined;
  /** What the last file offered couldn't do, until the next is. */
  declare private problem: string | undefined;
  /** Files are being dragged over the card. */
  declare private dragging: boolean;
  /** Voice was chosen over typing; it shows only where there's a speech prompt. */
  declare private voice: boolean;
  /** The speech prompt is open. */
  declare private listening: boolean;

  private loaded: string | undefined;
  private history: ReadonlyArray<string> = [];
  private recall: Recall = idle;
  private unsubscribe: (() => void) | undefined;
  private noteShown = false;
  private pasted = 0;
  /** A Send waiting for the catalogue. */
  private held: { steer: boolean; readonly timer: number } | undefined;
  private undoTimer: number | undefined;
  private sentTimer: number | undefined;
  // Each coordinator's files, while another's chat is open
  private readonly kept = new Map<string, ReadonlyArray<Attached>>();
  // What went wrong with files that came for a box while another was open
  private readonly keptProblems = new Map<string, string | undefined>();

  private readonly box = createRef<HTMLTextAreaElement>();
  private readonly noteRef = createRef<HTMLElement>();
  private readonly adder = createRef<AddPicker>();

  /** Whether `gw-suggestions` is loaded, which only the full chat does. */
  declare private listReady: boolean;

  private readonly list = createRef<GwSuggestions>();

  /** The rows last built for a typed list, and what they were built from. */
  private built:
    | {
        readonly mode: Listed;
        readonly from: unknown;
        readonly rows: ReadonlyArray<Row>;
      }
    | undefined;

  /** What the open list shows, and the trigger it's for. */
  private showing:
    | {
        readonly at: number;
        readonly rows: ReadonlyArray<OptionItem>;
        readonly query: string;
      }
    | undefined;

  /** The word a list was last asked for, and what Upkeep had by then. */
  private asked:
    | { readonly word: string; readonly upkeep: UpkeepListing | undefined }
    | undefined;

  /** Where the trigger is that Escape closed the list on. */
  private dismissed: number | undefined;

  /** Whether the arrows have moved through the open list's rows. */
  private moved = false;
  private readonly heardRef = createRef<HTMLElement>();
  private readonly speakRef = createRef<HTMLElement>();
  private readonly clearRef = createRef<HTMLElement>();
  /** Which of Clear and Undo was last drawn. */
  private clearShown: string | undefined;

  constructor() {
    super();
    this.name = "";
    this.scope = "";
    this.starts = false;
    this.blocked = undefined;
    this.note = undefined;
    this.sessionState = "";
    this.working = false;
    this.stopping = false;
    this.queued = 0;
    this.announce = "";
    this.plain = false;
    this.prompt = "";
    this.ideas = undefined;
    this.justSent = false;
    this.catalog = undefined;
    this.catalogFailure = undefined;
    this.upkeep = undefined;
    this.listReady = false;
    this.items = [];
    this.skills = [];
    this.text = "";
    this.attached = [];
    this.cleared = undefined;
    this.problem = undefined;
    this.dragging = false;
    this.voice = storage.get(inputKey) === "voice";
    this.listening = false;
  }

  /** Moves the keyboard to the box, or by voice to Tap to speak. */
  override focus() {
    // On its first render neither is there yet
    if ((this.box.value ?? this.speakRef.value) === undefined)
      void this.updateComplete.then(() => this.focusInput());
    else this.focusInput();
  }

  private focusInput() {
    (this.box.value ?? this.speakRef.value)?.focus();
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
    // Not every browser tells the box itself that its caret moved
    document.addEventListener("selectionchange", this.onCaret);
    this.pointer = window.matchMedia(touchQuery);
    this.pointer.addEventListener("change", this.onPointer);
    window.visualViewport?.addEventListener("resize", this.onViewport);
    window.visualViewport?.addEventListener("scroll", this.onViewport);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("pagehide", this.onHide);
    document.removeEventListener("selectionchange", this.onCaret);
    this.pointer?.removeEventListener("change", this.onPointer);
    this.pointer = undefined;
    window.visualViewport?.removeEventListener("resize", this.onViewport);
    window.visualViewport?.removeEventListener("scroll", this.onViewport);
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.loaded = undefined;
    this.unhold();
    this.forget();
    window.clearTimeout(this.sentTimer);
    this.justSent = false;
  }

  /** Keeps the box's text under the coordinator it was written for. */
  private keep() {
    if (this.loaded !== undefined) writeDraft(this.loaded, this.text);
  }

  /**
   * Takes what's half written, and what's attached to it, along to another
   * coordinator's box, unless something there is already waiting.
   */
  carry(scope: string) {
    if (
      readDraft(scope) !== "" ||
      readSkills(scope).length > 0 ||
      readItems(scope).length > 0 ||
      (this.kept.get(scope)?.length ?? 0) > 0
    )
      return;

    writeDraft(scope, this.text);

    if (this.skills.length > 0) storage.set(skillsKey(scope), [...this.skills]);

    if (this.items.length > 0) storage.set(itemsKey(scope), [...this.items]);

    this.kept.set(scope, this.attached);
    this.text = "";
    this.attached = [];
    this.setSkills([]);
    this.setItems([]);
    this.keep();
  }

  /** Shows the coordinator's own draft and history, after setting the last one's aside. */
  private load() {
    this.unsubscribe?.();
    this.keep();

    // The files wait where they were chosen, in memory, for when he comes back
    if (this.loaded !== undefined) this.kept.set(this.loaded, this.attached);

    this.unhold();
    this.forget();
    this.loaded = this.scope;
    this.skills = this.plain ? [] : readSkills(this.scope);
    this.items = this.plain ? [] : readItems(this.scope);
    this.text = readDraft(this.scope);
    this.attached = this.kept.get(this.scope) ?? [];
    this.problem = this.keptProblems.get(this.scope);
    this.keptProblems.delete(this.scope);
    this.history = readHistory(this.scope);
    this.recall = idle;

    // Another part of the page writing the draft, such as a share landing in it
    this.unsubscribe = storage.subscribe(draftKey(this.scope), () => {
      const now = readDraft(this.scope);

      if (now !== this.text) {
        this.unhold();
        this.text = now;
        this.recall = idle;
      }
    });

    if (opensSlash(this.text)) this.wantCatalog();
  }

  /** Asks the chat to read the catalogue, if it hasn't. */
  private wantCatalog() {
    if (this.plain) return;

    // After the chat has its listeners on, on the first draft
    queueMicrotask(() =>
      this.dispatchEvent(
        new CustomEvent("composer-catalog", { bubbles: true, composed: true }),
      ),
    );
  }

  override willUpdate(changed: PropertyValues<this>) {
    if (changed.has("scope")) {
      this.list.value?.close();
      this.dismissed = undefined;
      this.asked = undefined;
    }

    if (changed.has("scope") || this.loaded === undefined) this.load();

    // Anything newer in the box, however it got there, is never overwritten
    if (!this.bare) this.forget();
  }

  override firstUpdated() {
    if (!this.plain)
      void import("@timmo001/groundwork-ui/define/gw-suggestions.ts").then(
        () => (this.listReady = true),
      );
  }

  private readonly onInput = (event: Event) => {
    if (!(event.target instanceof HTMLTextAreaElement)) return;

    const was = opensSlash(this.text);

    this.unhold();
    this.text = event.target.value;
    this.recall = idle;
    this.keep();

    if (!was && opensSlash(this.text)) this.wantCatalog();

    if (!(event instanceof InputEvent)) return;

    // A trigger just typed lists again where Escape closed it before
    if (event.inputType === "insertText" && /[/@#]$/.test(event.data ?? ""))
      this.dismissed = undefined;

    // Only typing opens a list: not composing, pasting, dropping or undo
    this.suggest(
      !event.isComposing &&
        !/^(insertFromPaste|insertFromDrop|history)/.test(event.inputType),
    );
  };

  private readonly onComposed = (event: CompositionEvent) => {
    if (this.shadowRoot?.activeElement === event.target) this.suggest(true);
  };

  /** A caret that leaves the word takes its list with it. */
  private readonly onCaret = () => {
    if (this.list.value?.open === true) this.suggest();
  };

  /**
   * Keeps the list in step with the word at the caret: what it shows, and
   * whether it's there at all. Only typing passes `opens`.
   */
  private suggest(opens = false) {
    const list = this.list.value;
    const box = this.box.value;

    if (list === undefined || box === undefined) return;

    const trigger =
      this.blocked === undefined && box.selectionStart === box.selectionEnd
        ? readTrigger(box.value, box.selectionStart)
        : undefined;

    if (trigger === undefined) {
      this.asked = undefined;
      list.close();

      return;
    }

    if (
      !(list.open && this.showing?.at === trigger.at) &&
      (!opens || trigger.at === this.dismissed)
    ) {
      list.close();

      return;
    }

    this.ask(trigger);

    const mode = listed[trigger.kind];
    const unread = mode !== "upkeep" && this.catalog === undefined;
    const rows = unread ? undefined : this.rowsFor(mode);

    // The status row is never searched, so what's typed can't hide it
    const query = unread ? "" : trigger.query;

    if (
      list.open &&
      rows !== undefined &&
      this.showing?.at === trigger.at &&
      this.showing.rows === rows &&
      this.showing.query === query
    )
      return;

    list.field = box;
    list.label = words[mode].label;
    this.present(
      list,
      trigger.at,
      rows ?? unpickable(this.catalogFailure ?? words[mode].reading),
      query,
    );

    if (list.active !== undefined) return;

    // With no match there's no list, unless more of Upkeep is still coming
    if (
      mode === "upkeep" &&
      (this.upkeep === undefined ||
        this.upkeep.reading ||
        this.upkeep === this.asked?.upkeep)
    )
      this.present(list, trigger.at, unpickable(words.upkeep.reading), "");
    else list.close();
  }

  private present(
    list: GwSuggestions,
    at: number,
    rows: ReadonlyArray<OptionItem>,
    query: string,
  ) {
    this.showing = { at, rows, query };
    // It starts on its first row again, so no row has been moved to
    this.moved = false;
    list.options = rows;
    list.query = query;
    list.show();
  }

  /** Asks for what a list shows, once as it first opens on a word. */
  private ask(trigger: Trigger) {
    const word = `${trigger.kind}${trigger.at}`;

    if (this.asked?.word === word) return;

    this.asked = { word, upkeep: this.upkeep };

    if (trigger.kind === "#") this.wantItems();
    else this.wantCatalog();
  }

  /** The picker's rows, kept while what they're from stays the same. */
  private rowsFor(mode: Listed): ReadonlyArray<Row> {
    const from = mode === "upkeep" ? this.upkeep?.data : this.catalog;

    if (this.built?.mode !== mode || this.built.from !== from)
      this.built = {
        mode,
        from,
        rows:
          mode === "upkeep"
            ? upkeepRows(this.upkeep?.data ?? {})
            : this.catalog === undefined
              ? []
              : mode === "commands"
                ? commandRows(this.catalog)
                : skillRows(this.catalog),
      };

    return this.built.rows;
  }

  private wantItems() {
    this.dispatchEvent(
      new CustomEvent("composer-items", { bubbles: true, composed: true }),
    );
  }

  /**
   * Closes the list ahead of a key that isn't its to take: Enter after a
   * command's whole name or a `#` and number sends, unless the arrows have
   * moved to a row, and neither Enter nor Tab stops on a row that can't be
   * picked.
   */
  private readonly beforeKey = {
    capture: true,
    handleEvent: (event: KeyboardEvent) => {
      const list = this.list.value;
      const box = event.target;

      if (
        list?.open !== true ||
        event.isComposing ||
        !(box instanceof HTMLTextAreaElement)
      )
        return;

      // The keys the list moves by, which it leaves alone with a modifier
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        if (
          !event.shiftKey &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey
        )
          this.moved = true;

        return;
      }

      if (event.key !== "Enter" && event.key !== "Tab") return;

      const whole =
        event.key === "Enter" &&
        !this.moved &&
        (isNumber(readTrigger(box.value, box.selectionStart)) ||
          (this.showing?.at === 0 &&
            box.value.startsWith("/") &&
            readSlash(box.value.split(/\s/, 1).join(), this.catalog).kind !==
              "text"));

      if (whole || list.active?.disabled === true) list.close();
    },
  };

  private readonly onListClosed = (event: Event) => {
    if (event instanceof CustomEvent && event.detail?.reason === "escape")
      this.dismissed = this.showing?.at;
  };

  /** A pick from a typed list takes the typed word's place. */
  private readonly onSuggested = (event: Event) => {
    // Not to be taken for the box's own `select` further up
    event.stopPropagation();

    const box = this.box.value;

    if (!(event instanceof CustomEvent) || box === undefined) return;

    const value: unknown = event.detail?.value;
    const picks = this.built?.rows.find((row) => row.value === value)?.picks;
    const caret = box.selectionStart;
    const trigger = readTrigger(box.value, caret);

    if (picks === undefined || trigger === undefined) return;

    if (picks.kind === "command") {
      // A space after the name, unless one's there to step over
      const spaced = box.value[caret] === " ";

      this.overtype(
        box,
        trigger.at,
        caret,
        spaced ? `/${picks.name}` : `/${picks.name} `,
      );

      if (spaced)
        box.setSelectionRange(box.selectionStart + 1, box.selectionStart + 1);
    } else this.overtype(box, trigger.at, caret, "");

    this.list.value?.close();

    if (picks.kind !== "command") this.take(picks);
  };

  /** Writes over part of the box by its editing commands, so Ctrl+Z puts it back. */
  private overtype(
    box: HTMLTextAreaElement,
    from: number,
    to: number,
    text: string,
  ) {
    const next = `${box.value.slice(0, from)}${text}${box.value.slice(to)}`;

    box.focus();
    box.setSelectionRange(from, to);

    const done =
      text === ""
        ? document.execCommand("delete")
        : document.execCommand("insertText", false, text);

    if (!done || box.value !== next) this.write(next, from + text.length);
  }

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
    this.keepAside();
    box.select();

    if (!document.execCommand("delete") || box.value !== "") {
      this.text = "";
      this.recall = idle;
      this.keep();
    }
  }

  private keepAside() {
    this.history = setAside(this.history, this.text);
    storage.set(historyKey(this.scope), [...this.history]);
  }

  /** Nothing in the box at all, not even blank lines. */
  private get bare() {
    return (
      this.text === "" &&
      this.attached.length === 0 &&
      this.skills.length === 0 &&
      this.items.length === 0
    );
  }

  /** Clear: empties the box of everything at once, which Undo can bring back. */
  private clearAll() {
    const { text, attached, skills, items } = this;

    this.keepAside();
    this.unhold();
    this.text = "";
    this.recall = idle;
    this.keep();
    this.attached = [];
    this.setSkills([]);
    this.setItems([]);
    this.problem = undefined;
    this.cleared = { text, attached, skills, items };
    this.undoTimer = window.setTimeout(() => this.expireUndo(), undoLimit);
    this.focusInput();
  }

  private undoClear() {
    const { cleared } = this;

    if (cleared === undefined || !this.bare) return;

    window.clearTimeout(this.undoTimer);
    this.cleared = undefined;
    this.attached = cleared.attached;
    this.setSkills(cleared.skills);
    this.setItems(cleared.items);
    this.write(cleared.text, cleared.text.length);
  }

  private expireUndo() {
    // It never goes from under the keyboard: it waits for the focus to move on
    if (this.shadowRoot?.activeElement === this.clearRef.value)
      this.undoTimer = window.setTimeout(() => this.expireUndo(), undoLimit);
    else this.forget();
  }

  /** Lets go of what Clear took, and its files' previews. */
  private forget() {
    window.clearTimeout(this.undoTimer);

    for (const each of this.cleared?.attached ?? [])
      if (each.preview !== undefined) URL.revokeObjectURL(each.preview);

    this.cleared = undefined;
  }

  /** The skills the next send carries. With a note that it goes elsewhere there are none, as that coordinator may not have them: they stay in this draft. */
  private get goingSkills() {
    return this.note === undefined ? this.skills : [];
  }

  /** Whether there is anything to send: text, or files or chips with or without it. */
  private get blank() {
    return (
      this.text.trim() === "" &&
      this.attached.length === 0 &&
      this.goingSkills.length === 0 &&
      this.items.length === 0
    );
  }

  /**
   * Sends the box's text and chips; `steer` interrupts the turn that's running
   * first. A leading `/name` in the catalogue runs a command, or does one of
   * Upkeep's own. `wait` holds the send for a catalogue not read yet.
   */
  private send(steer = false, wait = true) {
    const text = this.text.trim();

    if (this.blocked !== undefined || this.blank) return;

    if (
      wait &&
      !this.plain &&
      opensSlash(text) &&
      this.catalog === undefined &&
      this.catalogFailure === undefined
    ) {
      this.hold(steer);

      return;
    }

    this.unhold();

    const typed = readSlash(text, this.plain ? undefined : this.catalog);

    if (typed.kind === "upkeep") {
      if (this.act(typed.action, typed.text)) {
        this.recalled(text);
        this.text = "";
        this.recall = idle;
        this.keep();
      }

      return;
    }

    const attachments = this.attached;
    const held = this.skills;
    const skills = this.goingSkills;
    const items = this.items;
    const draft = this.text;

    // An MCP prompt, `<server>:<prompt>`, takes its arguments by position and
    // drops the rest, so the lines would be lost; a command taking `$1` splits
    // them, and the list of files too when there are no words before it
    if (typed.kind === "command") {
      const positional =
        this.catalog?.commands.find((each) => each.name === typed.name)
          ?.positional === true;

      if (items.length > 0 && (positional || typed.name.includes(":"))) {
        this.problem = `/${typed.name} can't take anything from Upkeep. Remove it to run this.`;

        return;
      }

      if (positional && attachments.length > 0 && typed.text === "") {
        this.problem = `/${typed.name} can't take files on their own. Add some words after it, or remove the files.`;

        return;
      }
    }

    if (text !== "") this.recalled(text);

    this.text = "";
    this.attached = [];
    this.setSkills(held.filter((each) => !skills.includes(each)));
    this.setItems([]);
    this.problem = undefined;
    this.recall = idle;
    this.keep();

    const accepted = this.dispatchEvent(
      new CustomEvent<ComposerSend>("composer-send", {
        detail: {
          text: withItems(text, items),
          attachments,
          skills,
          items,
          steer,
          ...(typed.kind === "command" && {
            command: {
              name: typed.name,
              text: withItems(typed.text, items),
            },
          }),
        },
        bubbles: true,
        cancelable: true,
        composed: true,
      }),
    );

    // The chat cancels the event when it couldn't take the message: it goes back in the box
    if (!accepted) {
      this.text = draft;
      this.attached = attachments;
      this.setSkills(held);
      this.setItems(items);
      this.problem = "Couldn't send that, try again";
      this.keep();
    }

    if (accepted && this.ideas !== undefined) {
      window.clearTimeout(this.sentTimer);
      this.justSent = true;
      this.sentTimer = window.setTimeout(() => {
        this.justSent = false;
      }, sentPause);
    }

    // The pointer or the Send button had the focus; typing carries on from here
    this.focusInput();
  }

  private recalled(text: string) {
    this.history = remember(this.history, text);
    storage.set(historyKey(this.scope), [...this.history]);
  }

  private hold(steer: boolean) {
    if (this.held !== undefined) {
      this.held.steer = steer;

      return;
    }

    this.held = {
      steer,
      timer: window.setTimeout(() => this.release(), catalogLimit),
    };
    this.wantCatalog();
  }

  private unhold() {
    window.clearTimeout(this.held?.timer);
    this.held = undefined;
  }

  private release() {
    const { held } = this;

    if (held !== undefined) this.send(held.steer, false);
  }

  /**
   * Does one of Upkeep's own, as typing it or a menu asks: the chat carries it
   * out. Says why in the problem line, and returns false, when it can't.
   */
  act(action: UpkeepAction, title = ""): boolean {
    if (this.blocked !== undefined) return false;

    this.problem = this.cannot(action, title);

    if (this.problem !== undefined) return false;

    this.dispatchEvent(
      new CustomEvent<ComposerUpkeep>("composer-upkeep", {
        detail: { action, title },
        bubbles: true,
        composed: true,
      }),
    );

    return true;
  }

  private cannot(action: UpkeepAction, title: string): string | undefined {
    if (this.catalog === undefined)
      return this.catalogFailure ?? "The commands aren't read yet.";

    if (!this.catalog.actions.includes(action))
      return `/${action} needs a running session.`;

    if (title !== "" && action !== "rename")
      return `/${action} takes nothing after it.`;

    if (action === "compact" && this.attached.length > 0)
      return "/compact takes no files.";

    if (action === "compact" && this.goingSkills.length > 0)
      return "/compact takes no skills.";

    if (action === "compact" && this.items.length > 0)
      return "/compact takes nothing from Upkeep.";

    return undefined;
  }

  private setItems(items: ReadonlyArray<PendingItem>) {
    this.items = items;

    if (this.loaded !== undefined)
      storage.set(
        itemsKey(this.loaded),
        items.length === 0 ? undefined : [...items],
      );
  }

  /** Attaches something from Upkeep to the next message, once. */
  addItem(item: PendingItem) {
    if (this.plain || this.blocked !== undefined) return;

    if (
      !this.items.some((each) => each.kind === item.kind && each.id === item.id)
    )
      this.setItems([...this.items, item]);

    this.problem = undefined;
  }

  private setSkills(skills: ReadonlyArray<PendingSkill>) {
    this.skills = skills;

    if (this.loaded !== undefined)
      storage.set(
        skillsKey(this.loaded),
        skills.length === 0 ? undefined : [...skills],
      );
  }

  /** Adds a skill to go with the next message, once. */
  addSkill(skill: PendingSkill) {
    if (this.plain || this.blocked !== undefined) return;

    if (!this.skills.some((each) => each.id === skill.id))
      this.setSkills([...this.skills, { id: skill.id, name: skill.name }]);

    this.problem = undefined;
  }

  /** Puts text in at the caret, filling an empty box, with the caret after it. */
  insert(text: string) {
    if (this.blocked !== undefined) return;

    const box = this.box.value;
    const start = box?.selectionStart ?? this.text.length;
    const end = box?.selectionEnd ?? start;
    const before = this.text.slice(0, start);

    // It never runs into the word before it, as at the end of a draft
    const added = /\S$/.test(before) ? ` ${text}` : text;

    this.write(
      `${before}${added}${this.text.slice(end)}`,
      start + added.length,
    );
  }

  /**
   * Puts a command at the box's start for Send to run, taking the draft as what
   * it's given, in place of a command already there.
   */
  private command(name: string) {
    if (this.blocked !== undefined) return;

    const typed = readSlash(this.text, this.catalog);
    const text = `/${name} ${typed.kind === "text" ? this.text : typed.text}`;

    this.write(text, text.length);
  }

  private write(text: string, caret: number) {
    this.unhold();
    this.text = text;
    this.recall = idle;
    this.keep();

    if (opensSlash(this.text)) this.wantCatalog();

    void this.updateComplete.then(() => {
      this.focusInput();
      this.box.value?.setSelectionRange(caret, caret);
    });
  }

  /** Asks the chat to stop the turn that's running. */
  private stop() {
    if (this.blocked !== undefined || !this.working || this.stopping) return;

    this.dispatchEvent(
      new CustomEvent("composer-stop", { bubbles: true, composed: true }),
    );
  }

  /** Takes files and chips back into the card, such as those of a message he took back from the outbox. */
  restore(
    files: ReadonlyArray<Attached>,
    skills: ReadonlyArray<PendingSkill> = [],
    items: ReadonlyArray<PendingItem> = [],
  ) {
    this.attached = [...files, ...this.attached];
    this.setItems([
      ...items,
      ...this.items.filter(
        (each) =>
          !items.some((back) => back.kind === each.kind && back.id === each.id),
      ),
    ]);
    this.setSkills([
      ...skills,
      ...this.skills.filter(
        (each) => !skills.some((back) => back.id === each.id),
      ),
    ]);

    if (opensSlash(this.text)) this.wantCatalog();
  }

  /** The files a box holds, for a caller to check the caps before it reads more. */
  heldFiles(
    scope: string = this.scope,
  ): ReadonlyArray<{ readonly bytes: number }> {
    return (
      (scope === this.loaded ? this.attached : this.kept.get(scope)) ?? []
    ).map((each) => ({ bytes: each.bytes }));
  }

  /**
   * Holds the files that fit under the caps beside those already there, and
   * says why for the rest, after any problems the caller has of its own. A
   * caller that waited for the files says whose box they're for, so they're
   * kept there if another is showing by then.
   */
  addFiles(
    files: ReadonlyArray<File>,
    problems: ReadonlyArray<string> = [],
    scope: string = this.scope,
  ) {
    if (
      (files.length === 0 && problems.length === 0) ||
      this.blocked !== undefined
    )
      return;

    const held =
      (scope === this.loaded ? this.attached : this.kept.get(scope)) ?? [];

    const verdict = admit(
      held,
      files.map((file) => ({ name: file.name, bytes: file.size })),
    );

    const said = [...problems, ...refusalLines(verdict.refused)];

    const problem = said.length === 0 ? undefined : said.join(". ");

    const next = [
      ...held,
      ...verdict.fits.flatMap((index): ReadonlyArray<Attached> => {
        const file = files[index];

        if (file === undefined) return [];

        this.pasted += 1;

        const mime = mimeOf(file.name, file.type);

        return [
          {
            id: `${Date.now()}-${this.pasted}`,
            name: nameOf(file.name, mime, this.pasted),
            mime,
            bytes: file.size,
            file,
            preview: pictureTypes.has(mime)
              ? URL.createObjectURL(file)
              : undefined,
          },
        ];
      }),
    ];

    if (scope === this.loaded) {
      this.attached = next;
      this.problem = problem;
    } else {
      this.kept.set(scope, next);
      this.keptProblems.set(scope, problem);
    }
  }

  private drop(id: string) {
    const gone = this.attached.find((each) => each.id === id);

    if (gone?.preview !== undefined) URL.revokeObjectURL(gone.preview);

    this.attached = this.attached.filter((each) => each.id !== id);
    this.problem = undefined;
    this.focusInput();
  }

  private readonly onPick = (event: Event) => {
    const input = event.currentTarget;

    if (!(input instanceof HTMLInputElement)) return;

    const files = [...(input.files ?? [])];

    // The same file chosen twice in a row still fires
    input.value = "";

    if (files.length === 0) return;

    this.addFiles(files);
    this.focusInput();
  };

  private choose(input: "camera" | "photos" | "picker") {
    const element = this.renderRoot.querySelector(`input[data-${input}]`);

    if (element instanceof HTMLInputElement) element.click();
  }

  private async screenshot() {
    const scope = this.scope;

    this.problem = undefined;

    try {
      const frame = await screenFrame();

      if (scope !== this.loaded) return;

      this.addFiles([frame]);
      this.focusInput();
    } catch (error) {
      // Canceling the browser's prompt is an answer, not a failure
      if (!(error instanceof DOMException && error.name === "NotAllowedError"))
        this.problem = "Couldn't take a screenshot.";
    }
  }

  private addItems(): ReadonlyArray<MenuItem> {
    const device: ReadonlyArray<MenuItem> = [
      ...(cameraAvailable
        ? [{ value: "camera", label: "Take a photo", icon: phCamera }]
        : []),
      { value: "photos", label: "Choose a photo", icon: phImage },
      { value: "picker", label: "Add a file", icon: phFile },
    ];

    if (this.plain) return device;

    const unread = this.catalog === undefined ? this.catalogFailure : undefined;

    return [
      ...device,
      ...(canCapture()
        ? [
            {
              value: "screenshot",
              label: "Take a screenshot",
              icon: phMonitor,
            },
          ]
        : []),
      ...(unread === undefined
        ? [
            {
              value: "commands",
              label: "Commands…",
              icon: phTerminal,
              separator: true,
            },
            { value: "skills", label: "Skills…", icon: phPuzzlePiece },
          ]
        : [
            {
              value: "unread",
              label: "Commands and skills",
              description: unread,
              icon: phTerminal,
              disabled: true,
              separator: true,
            },
          ]),
      { value: "templates", label: "Templates…", icon: phFileText },
      {
        value: "upkeep",
        label: "From Upkeep…",
        description: "Work, pull requests, decisions, wiki",
        icon: phSquaresFour,
      },
    ];
  }

  private readonly onAdd = (event: Event) => {
    event.stopPropagation();

    if (!(event instanceof CustomEvent)) return;

    const value: unknown = event.detail?.value;

    // Straight away: a browser opens a camera, picker or screen only on the press itself
    if (value === "camera" || value === "photos" || value === "picker")
      this.choose(value);
    else if (value === "screenshot") void this.screenshot();
    else if (
      value === "commands" ||
      value === "skills" ||
      value === "templates"
    )
      void this.adder.value?.show(value satisfies Mode);
    else if (value === "upkeep") {
      this.wantItems();
      void this.adder.value?.show(value satisfies Mode);
    }
  };

  /** A press on the + itself, by any of the ways that open its menu. */
  private readonly onAddPress = (event: Event) => {
    if (
      event
        .composedPath()
        .some(
          (each) => each instanceof Element && each.part.contains("trigger"),
        )
    )
      this.wantCatalog();
  };

  private readonly onPicked = (event: Event) => {
    if (event instanceof CustomEvent) this.take(event.detail);
  };

  private take(picked: Picked) {
    // Before anything opens, so a confirmation gives the focus back to the box
    this.focusInput();

    switch (picked.kind) {
      case "upkeep":
        this.act(picked.action);

        return;
      case "command":
        this.command(picked.name);

        return;
      case "skill":
        this.addSkill(picked);

        return;
      case "item":
        this.addItem(picked.item);

        return;
      case "template":
        for (const id of picked.template.skills ?? []) {
          const skill = this.catalog?.skills.find((each) => each.id === id);

          if (skill !== undefined) this.addSkill(skill);
        }

        this.insert(picked.template.text);
    }
  }

  private readonly onPaste = (event: ClipboardEvent) => {
    const files = [...(event.clipboardData?.files ?? [])];

    // Pasted text is the box's own; only files and images are taken
    if (files.length === 0) return;

    event.preventDefault();
    this.addFiles(files);
  };

  private readonly carriesFiles = (event: DragEvent) =>
    event.dataTransfer?.types.includes("Files") === true;

  private readonly onDragOver = (event: DragEvent) => {
    if (!this.carriesFiles(event) || this.blocked !== undefined) return;

    event.preventDefault();
    this.dragging = true;
  };

  private readonly onDragLeave = (event: DragEvent) => {
    // Moving over a child fires a leave for the card and an enter for the child
    if (
      event.relatedTarget instanceof Node &&
      this.renderRoot.contains(event.relatedTarget)
    )
      return;

    this.dragging = false;
  };

  private readonly onDrop = (event: DragEvent) => {
    if (!this.carriesFiles(event)) return;

    event.preventDefault();
    this.dragging = false;
    this.addFiles([...(event.dataTransfer?.files ?? [])]);
  };

  /** The Send menu's pick: Queue is today's send, Steer interrupts first. */
  private readonly onMenu = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;

    const value: unknown = event.detail?.value;

    if (value === "queue") this.send(false);
    else if (value === "steer") this.send(true);
  };

  private readonly onKey = (event: KeyboardEvent) => {
    // Enter that picks an IME candidate is the IME's, and a key the list took
    // is the list's
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229)
      return;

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

      // A draft is cleared first; an empty box while a session works stops its turn
      if (this.text !== "") this.clear(box);
      else if (this.working) this.stop();
      else box.blur();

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

  /** Swaps typing and voice, and keeps the choice. Voice opens the prompt at once. */
  private swapInput() {
    this.voice = !this.voice;
    storage.set(inputKey, this.voice ? "voice" : undefined);
    this.problem = undefined;

    if (this.voice) {
      // The phone's keyboard goes before the prompt opens
      this.box.value?.blur();
      void this.speak();
    } else void this.updateComplete.then(() => this.box.value?.focus());
  }

  /** Opens the phone's speech prompt and adds what it heard to the draft. */
  private async speak() {
    if (appSpeech === undefined || this.listening || this.blocked !== undefined)
      return;

    // Heard words belong to the chat that asked, whichever is open by then
    const scope = this.scope;

    this.listening = true;
    this.problem = undefined;

    try {
      const heard = await appSpeech(
        this.plain ? this.prompt : `Message ${this.who}`,
      );

      if (heard !== undefined) this.hear(scope, heard);
    } catch (error) {
      this.problem =
        error instanceof Error ? error.message : "Speech input didn't work";
    } finally {
      this.listening = false;
    }
  }

  private hear(scope: string, heard: string) {
    const here = scope === this.loaded;
    const text = afterDraft(here ? this.text : readDraft(scope), heard);

    if (this.plain && text.length > plainLength) {
      this.problem =
        "That's too much for one message. Send what you have, then say the rest";

      return;
    }

    if (!here) {
      writeDraft(scope, text);

      return;
    }

    this.text = text;
    this.recall = idle;
    this.keep();
  }

  override updated(changed: PropertyValues) {
    const heard = this.heardRef.value;

    if (
      this.held !== undefined &&
      (this.catalog !== undefined || this.catalogFailure !== undefined)
    )
      this.release();

    // What the box no longer holds, or the catalogue now does, moves the list
    if (changed.has("text") && this.text === "") this.dismissed = undefined;

    this.onCaret();

    // The newest words stay in view under a long draft
    if (heard !== undefined && changed.has("text"))
      heard.scrollTop = heard.scrollHeight;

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

    const clear = this.clearRef.value;
    const shown = clear?.getAttribute("label") ?? undefined;

    if (clear !== undefined && shown !== this.clearShown) {
      fadeIn(clear, {
        duration: motionDuration(clear, "--gw-motion-fast", 150),
      });
    }

    this.clearShown = shown;
  }

  private noteView() {
    if (this.blocked !== undefined)
      return html`<p class="note" data-blocked ${ref(this.noteRef)}>
        ${this.blocked}
      </p>`;

    if (this.note === undefined && !this.starts) return nothing;

    const starts = `${this.name} isn't running right now. Send starts a new session with your message.`;

    const staying = this.skills.length - this.goingSkills.length;

    const stays =
      staying === 1
        ? "The skill isn't sent: it stays here."
        : "The skills aren't sent: they stay here.";

    return html`<p
      class="note"
      id="instead"
      ?data-instead=${this.note !== undefined}
      ?data-no-session=${this.starts}
      ${ref(this.noteRef)}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d=${phInfo}></path>
      </svg>
      <span
        >${[
          this.note,
          staying > 0 ? stays : undefined,
          this.starts ? starts : undefined,
        ]
          .filter((part) => part !== undefined)
          .join(" ")}</span
      >
    </p>`;
  }

  private filesView() {
    if (
      this.attached.length === 0 &&
      this.skills.length === 0 &&
      this.items.length === 0
    )
      return nothing;

    return html`<ul class="files" aria-label="Attachments" data-files>
      ${repeat(
        this.items,
        (each) => `${each.kind}:${each.id}`,
        (each) =>
          html`<li class="file" data-item=${each.kind} title=${each.title}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d=${itemIcons[each.kind]}></path>
            </svg>
            <span class="label">${each.title}</span>
            <span class="size">${each.where}</span>
            <gw-button
              data-remove
              size="xs"
              appearance="plain"
              variant="neutral"
              icon=${phX}
              labels="hide"
              label=${`Remove ${each.title}`}
              @click=${() => {
                this.setItems(this.items.filter((other) => other !== each));
                this.problem = undefined;
                this.focusInput();
              }}
              >Remove</gw-button
            >
          </li>`,
      )}
      ${repeat(
        this.skills,
        (each) => each.id,
        (each) =>
          html`<li class="file" data-skill=${each.id} title=${each.name}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d=${phPuzzlePiece}></path>
            </svg>
            <span class="label">${each.name}</span>
            <span class="size">skill</span>
            <gw-button
              data-remove
              size="xs"
              appearance="plain"
              variant="neutral"
              icon=${phX}
              labels="hide"
              label=${`Remove ${each.name}`}
              @click=${() => {
                this.setSkills(
                  this.skills.filter((other) => other.id !== each.id),
                );
                this.problem = undefined;
                this.focusInput();
              }}
              >Remove</gw-button
            >
          </li>`,
      )}
      ${repeat(
        this.attached,
        (each) => each.id,
        (each) =>
          html`<li class="file" data-file=${each.name} title=${each.name}>
            ${
              each.preview === undefined
                ? html`<svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d=${phFile}></path>
                  </svg>`
                : html`<img src=${each.preview} alt="" data-thumb />`
            }
            <span class="label">${each.name}</span>
            <span class="size">${sizeLabel(each.bytes)}</span>
            <gw-button
              data-remove
              size="xs"
              appearance="plain"
              variant="neutral"
              icon=${phX}
              labels="hide"
              label=${`Remove ${each.name}`}
              @click=${() => this.drop(each.id)}
              >Remove</gw-button
            >
          </li>`,
      )}
    </ul>`;
  }

  private problemView() {
    return this.problem === undefined
      ? nothing
      : html`<p class="problem" role="alert" data-problem>${this.problem}</p>`;
  }

  /** The + and its menu, with the inputs its photos and files come through. */
  private addView(size: "small" | "medium") {
    return html`${
        this.blocked === undefined
          ? html`<gw-menu-button
              class="attach"
              data-attach
              size=${size}
              appearance="plain"
              labels="hide"
              icon=${phPlus}
              label="Add"
              title="Add, or paste or drop files here"
              .items=${this.addItems()}
              @pointerdown=${this.onAddPress}
              @keydown=${this.onAddPress}
              @select=${this.onAdd}
            ></gw-menu-button>`
          : html`<gw-button
              class="attach"
              data-attach
              size=${size}
              appearance="plain"
              variant="neutral"
              icon=${phPlus}
              labels="hide"
              label="Add"
              disabled
              >Add</gw-button
            >`
      }
      <input
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        tabindex="-1"
        data-camera
        aria-hidden="true"
        @change=${this.onPick}
      />
      <input
        type="file"
        accept="image/*"
        multiple
        hidden
        tabindex="-1"
        data-photos
        aria-hidden="true"
        @change=${this.onPick}
      />
      <input
        type="file"
        multiple
        hidden
        tabindex="-1"
        data-picker
        aria-hidden="true"
        @change=${this.onPick}
      />`;
  }

  /** Who the full chat's words name. */
  private get who() {
    return this.name === "" ? "the coordinator" : this.name;
  }

  /** Voice was chosen, and there's a prompt to open. */
  private get voicing() {
    return appSpeech !== undefined && this.voice;
  }

  /** In the box's place: the draft so far, then the button that adds to it. */
  private voiceView() {
    return html`<div class="voice">
      <div
        class="heard"
        aria-live="polite"
        ?data-blank=${this.text === ""}
        ${ref(this.heardRef)}
      >
        <span class="words" data-heard>${this.text}</span>
      </div>
      <gw-button
        class="speak"
        data-speak
        size="large"
        appearance="filled"
        icon=${phMicrophone}
        ?loading=${this.listening}
        ?disabled=${this.blocked !== undefined}
        @click=${() => void this.speak()}
        ${ref(this.speakRef)}
        >${this.listening ? "Listening…" : "Tap to speak"}</gw-button
      >
    </div>`;
  }

  /** Clear, or Undo once it's pressed: one button, so the focus stays on it. */
  private clearView(size: "small" | "medium") {
    const undo = this.cleared !== undefined;

    if (!undo && this.bare) return nothing;

    const label = undo ? "Undo" : "Clear";

    return html`<gw-button
      data-clear
      size=${size}
      appearance="plain"
      variant="neutral"
      icon=${undo ? phArrowCounterClockwise : phX}
      labels="auto"
      label=${label}
      title=${label}
      @click=${() => (undo ? this.undoClear() : this.clearAll())}
      ${ref(this.clearRef)}
      >${label}</gw-button
    >`;
  }

  /** Said when Clear empties the box, which is otherwise silent. */
  private clearedView() {
    return html`<span class="sr" role="status" data-cleared
      >${this.cleared === undefined ? "" : "Cleared. Undo is available."}</span
    >`;
  }

  /** The way between typing and voice, where there's a speech prompt. */
  private swapView(size: "small" | "medium") {
    if (appSpeech === undefined) return nothing;

    const label = this.voice ? "Switch to keyboard" : "Switch to voice";

    return html`<gw-button
      data-swap
      size=${size}
      appearance="plain"
      variant="neutral"
      icon=${this.voice ? phKeyboard : phMicrophone}
      labels="hide"
      label=${label}
      title=${label}
      ?disabled=${this.blocked !== undefined}
      @click=${() => this.swapInput()}
      >${label}</gw-button
    >`;
  }

  /**
   * Ideas, in Send's place while there's nothing to send or bring back. Send
   * stays greyed a moment after sending, so a second tap doesn't open Ideas.
   */
  private plainSendView() {
    const ideas = this.ideas;

    return ideas !== undefined &&
      this.bare &&
      this.cleared === undefined &&
      !this.justSent &&
      this.blocked === undefined
      ? html`<gw-button
          data-ideas
          appearance="filled"
          icon=${phLightbulb}
          @click=${(event: Event) =>
            this.dispatchEvent(
              new CustomEvent("composer-ideas", {
                detail: { anchor: event.currentTarget },
              }),
            )}
          >${ideas}</gw-button
        >`
      : html`<gw-button
          type="submit"
          data-send
          appearance="accent"
          icon=${phArrowUp}
          ?disabled=${this.blank || this.blocked !== undefined}
          >Send</gw-button
        >`;
  }

  /** The full chat's count of messages waiting, then its model button. */
  private queueAndModelView() {
    return html`${
        this.queued > 0
          ? html`<div class="queue">
              <gw-chip size="small" icon=${phStack} data-queued
                ><span
                  >${this.queued}<span class="word"> queued</span></span
                ></gw-chip
              >
            </div>`
          : nothing
      } <slot name="model"></slot>`;
  }

  private stopView() {
    return this.working
      ? html`<gw-button
          data-stop
          size="small"
          appearance="outlined"
          variant="danger"
          icon=${phStop}
          labels="auto"
          label=${`Stop ${this.who}`}
          title="Stop the turn (Escape)"
          ?pending=${this.stopping}
          ?disabled=${this.blocked !== undefined}
          @click=${() => this.stop()}
          >Stop</gw-button
        >`
      : nothing;
  }

  /** The full chat's Send, an arrow with Queue and Steer behind it mid-turn. */
  private menuSendView(
    unsendable: boolean,
    sendMenu: boolean,
    shortcut: string,
  ) {
    const title = this.starts
      ? `Start ${this.who} with this message`
      : `Send to ${this.who}`;

    return html`<gw-context-menu
      .items=${sendItems(unsendable)}
      label="Send options"
      ?disabled=${!sendMenu}
      @select=${this.onMenu}
    >
      <gw-button
        type="submit"
        data-send
        size="small"
        appearance="accent"
        icon=${phArrowUp}
        labels="hide"
        label=${title}
        title=${`${title} (${shortcut})${sendMenu ? ". Right-click or hold for Queue and Steer" : ""}`}
        aria-haspopup=${sendMenu ? "menu" : nothing}
        aria-keyshortcuts=${sendMenu ? "Shift+F10 ContextMenu" : nothing}
        ?disabled=${unsendable}
        >${this.starts ? "Start" : "Send"}</gw-button
      >
    </gw-context-menu>`;
  }

  /** How the box is worked, for assistive technology. */
  private howView(touch: boolean, shortcut: string, sendMenu: boolean) {
    if (this.plain)
      return html`<span class="sr" id="how"
        >${touch ? "Ctrl+Enter to send, Enter for a new line" : "Enter to send, Shift+Enter for a new line"}.
        Paste or drop files to attach them.</span
      >`;

    return html`<span class="sr" id="how"
      >${shortcut}. Type / at the start for commands, @ for skills and # for
      things in Upkeep. Up and Down arrows at the start and end of the box
      recall earlier messages. Escape clears the box, and with the box empty
      stops a running turn; Ctrl+Z or Up arrow brings cleared text back. Paste
      or drop files to attach
      them.${sendMenu ? " Right-click or hold Send to choose Queue or Steer." : ""}</span
    >`;
  }

  /** What the full chat says of its session and its outbox. */
  private liveView() {
    return html`<span class="sr" role="status" data-state
        >${this.blocked === undefined ? this.sessionState : ""}</span
      >
      <span class="sr" aria-live="polite" data-announce
        >${this.announce}</span
      >`;
  }

  /** The lists typing `/`, `@` or `#` brings up beside the box. */
  private listView() {
    return html`<gw-suggestions
      @select=${this.onSuggested}
      @close=${this.onListClosed}
      ${ref(this.list)}
    ></gw-suggestions>`;
  }

  /** From Upkeep's picker, which the full chat's + opens. */
  private pickerView() {
    return html`<upkeep-add-picker
      .catalog=${this.catalog}
      .failure=${this.catalogFailure}
      .upkeep=${this.upkeep}
      @add-pick=${this.onPicked}
      ${ref(this.adder)}
    ></upkeep-add-picker>`;
  }

  override render() {
    const touch = touchFirst();
    const size = this.plain ? "medium" : "small";
    const unsendable = this.blank || this.blocked !== undefined;
    const sendMenu = this.working && !unsendable;

    const shortcut = touch
      ? "Ctrl+Enter to send · Enter for a new line"
      : "Enter to send · Shift+Enter for a new line";

    const hint = this.starts
      ? `Message ${this.who} to start it`
      : `Message ${this.who}`;

    return html`<form
        class="composer"
        ?data-blocked=${this.blocked !== undefined}
        ?data-dragging=${this.dragging}
        @submit=${this.onSubmit}
        @dragover=${this.onDragOver}
        @dragleave=${this.onDragLeave}
        @drop=${this.onDrop}
        @keydown=${this.beforeKey}
      >
        ${this.noteView()}
        ${
          this.voicing
            ? this.voiceView()
            : html`<textarea
                  data-composer
                  rows="2"
                  maxlength=${this.plain ? plainLength : nothing}
                  enterkeyhint=${touch ? "enter" : "send"}
                  aria-label=${this.plain ? "Your message" : `Message ${this.who}`}
                  aria-describedby=${this.note === undefined ? "how" : "instead how"}
                  placeholder=${this.plain ? this.prompt : hint}
                  ?disabled=${this.blocked !== undefined}
                  .value=${live(this.text)}
                  @input=${this.onInput}
                  @keydown=${this.onKey}
                  @paste=${this.onPaste}
                  @compositionend=${this.onComposed}
                  @selectionchange=${this.onCaret}
                  ${ref(this.box)}
                ></textarea
                >${this.listReady && !this.plain ? this.listView() : nothing}`
        }
        ${this.filesView()} ${this.problemView()}
        <div class=${this.plain ? "toolbar plain" : "toolbar"}>
          ${this.addView(size)} ${this.clearView(size)}
          ${this.plain ? nothing : this.queueAndModelView()}
          <div class="act">
            ${this.plain ? nothing : this.stopView()} ${this.swapView(size)}
            ${
              this.plain
                ? this.plainSendView()
                : this.menuSendView(unsendable, sendMenu, shortcut)
            }
          </div>
        </div>
        ${this.howView(touch, shortcut, sendMenu)}
        ${this.plain ? nothing : this.liveView()} ${this.clearedView()}
      </form>
      ${this.plain ? nothing : this.pickerView()}`;
  }
}

customElements.define("upkeep-composer", Composer);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-composer": Composer;
  }
}
