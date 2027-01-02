/**
 * One thing waiting on him, `<upkeep-held-card>`: the one card the Needs-you
 * column, the Decisions sheet and the permission prompts over the chat all
 * draw. Collapsed it says what it is in a line (kind, who it is for, how old),
 * a title of at most two lines, a line of summary and, when there is a
 * recommendation, "Recommended: <choice>" with a small Do it beside it (a
 * wiki change is approved only in its Review, so its card has Review alone). Open
 * (one at a time) it is the question: the whole summary, then the choices as a
 * `gw-choice-group` with the recommended one marked and selected to start, and
 * one Answer button that sends the selected one. It only draws and reports what
 * was pressed; whoever holds the item answers it (`HeldAnswers`).
 *
 * A permission is a different kind of answer, so it is always open: it is
 * pinned over the chat to be answered at once, and folding it would hide the
 * command it asks about. Where there is more to allow than once, every answer
 * that allows is a `gw-choice-group` with nothing picked, where pressing one
 * sends it, and Deny set apart. An item with no choices has a
 * field to answer in only when it asks a question, else Open for where its
 * data points and Dismiss. Send to Inbox is in the overflow menu once it is
 * open, and shows what it would send before it sends. An item with something
 * to look at (a wiki change, a review, a skill change) has Review as its first
 * action, which opens the review sheet at it.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-choice-group.ts";
import "@timmo001/groundwork-ui/define/gw-context-menu.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/layout.ts";
import "../permission/details.ts";
import { spans } from "../permission/details.ts";
import { GwChoiceGroup } from "@timmo001/groundwork-ui/gw-choice-group.ts";
import { GwContextMenu } from "@timmo001/groundwork-ui/gw-context-menu.ts";
import { animateHeight } from "@timmo001/groundwork-ui/motion.ts";
import {
  type Held,
  type InboxPayload,
  lastingScope,
  coversEveryMachine,
  scriptChoice,
  type PermissionScope,
  type TheirReason,
} from "@upkeep/api/held/Schema";
import { css, html, LitElement, nothing } from "lit";
import { guard } from "lit/directives/guard.js";
import { live } from "lit/directives/live.js";
import { ContextConsumer } from "@lit/context";
import { generalCoordinator } from "@upkeep/api/coordinators/Schema";
import type { CoordinatorId } from "@upkeep/api/ids";
import { DateTime } from "effect";
import { heldContext } from "../shell/held.ts";
import { withMark } from "../shell/mark-element.ts";
import { markFor, marksContext } from "../shell/marks.ts";
import { askerOf } from "../needs/groups.ts";
import { phDotsThreeVertical } from "../icons.ts";
import {
  afterwards,
  allowances,
  barredFrom,
  hasLasting,
  denyAnswer,
  permissionAnswers,
  type Allowance,
} from "./actions.ts";
import type { Sending } from "./answers.ts";
import { type HeldAction, heldActions } from "./menu.ts";
import {
  asksQuestion,
  chipOf,
  choicesOf,
  type Entry,
  heldOf,
  isPullCall,
  type Link,
  linksOf,
  coordinatorHas,
  coordinatorOf,
  marksUrgent,
  reviewOf,
  settleOf,
  shortTitle,
  textOfEntry,
  titleOfEntry,
} from "./view.ts";

export interface CardAnswer {
  readonly choice?: string;
  readonly text?: string;
  readonly scope?: PermissionScope;
  /** Dismiss: the item is taken back, not answered. */
  readonly dismiss?: true;
}

/** What a permission held without its context asks, from a worker older than the context: its summary, less the line naming the prompt's id. */
export const commandOf = (item: Held) =>
  item.summary
    .replace(/(?:^|\n)Permission \S+\s*$/, "")
    .replace(`${askerOf(item)} asks: `, "")
    .replace(/^shell /, "")
    .trim() || askerOf(item);

/** Where a press goes on its own, not to the card's open and close. */
const controls =
  "gw-button, gw-menu-button, gw-input, gw-choice-group, input, label, a[href], button";

/** What takes the focus when a card is entered: the selected choice or the answer field. A card with only buttons (a permission, a dismiss) keeps it on its row, so a second Enter never answers one, and so does a permission's list. */
const answerFirst = ["gw-choice-group[data-choices]", "gw-input"];

/** Why a permission is the user's alone, as its card finishes the sentence. */
const reasons: Record<TheirReason, string> = {
  listed: "it's on your list",
  "home-assistant": "it could bring down Home Assistant",
  machine: "it could turn a machine off",
  stops: "it could stop something that's running",
  comment: "it posts a comment, reply or review",
  "pull-request": "it opens or edits a pull request",
  unrecorded: "it isn't on record",
};

const onlyYou = (reason: TheirReason | undefined) =>
  reason === undefined
    ? `Only you can answer this, so there's no "Always allow".`
    : `Only you can answer this, with no "Always allow": ${reasons[reason]}.`;

/** Who has a permission before the user and until when, or why it reached them. */
export const whoHasIt = (
  item: Held,
  nameOf: (coordinator: CoordinatorId) => string,
) => {
  const withCoordinator = coordinatorHas(item);

  if (withCoordinator !== undefined) {
    const until = new Date(
      DateTime.toEpochMillis(withCoordinator.until),
    ).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });

    return `${nameOf(withCoordinator.coordinator)} has this until ${until}. You can answer it now.`;
  }

  return item.passedOn?.reason;
};

export class HeldCard extends LitElement {
  private readonly marks = new ContextConsumer(this, {
    context: marksContext,
    subscribe: true,
  });
  private readonly held = new ContextConsumer(this, {
    context: heldContext,
    subscribe: true,
  });
  static override readonly properties = {
    entry: { attribute: false },
    name: {},
    age: {},
    expanded: { type: Boolean, reflect: true },
    detail: { type: Boolean, reflect: true },
    marked: { type: Boolean },
    busy: { type: Boolean },
    failed: { attribute: false },
    draft: {},
    sending: { attribute: false },
    sent: { attribute: false },
    picked: { state: true },
  };

  static override readonly styles = css`
    :host {
      position: relative;
      display: block;
      box-sizing: border-box;
      padding: var(--gw-space-3, 0.75rem);
      color: var(--gw-color-text-primary);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    :host(:focus-visible) {
      outline: var(--gw-focus-width) solid var(--gw-color-focus);
      outline-offset: calc(-1 * var(--gw-focus-width));
    }

    .meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--gw-space-1, 0.25rem) var(--gw-space-2, 0.5rem);
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-xs, 0.75rem);
    }

    h4 {
      margin: var(--gw-space-1, 0.25rem) 0 0;
      color: var(--gw-color-text-strong);
      font-size: var(--gw-font-size-s, 0.875rem);
      font-weight: var(--gw-font-weight-strong, 600);
      line-height: 1.35;
      overflow-wrap: anywhere;
    }

    p {
      margin: 0;
    }

    .text {
      margin-block-start: var(--gw-space-1, 0.25rem);
      color: var(--gw-color-text-secondary);
      white-space: pre-line;
      overflow-wrap: anywhere;
    }

    :host([expanded]) .text,
    :host([data-permission]) .text {
      color: var(--gw-color-text-primary);
    }

    .clamp {
      display: -webkit-box;
      overflow: hidden;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
    }

    .clamp.one {
      -webkit-line-clamp: 1;
      white-space: normal;
    }

    /* A card that can be opened says so under the pointer */
    :host(:not([expanded]):not([data-permission]):not([detail])),
    :host([expanded]:not([data-permission]):not([detail])) .head {
      cursor: pointer;
    }

    .recommended {
      display: flex;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
      margin-block-start: var(--gw-space-2, 0.5rem);
      color: var(--gw-color-text-secondary);
    }

    .recommended .which {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .recommended .which b {
      color: var(--gw-color-text-strong);
      font-weight: var(--gw-font-weight-strong, 600);
    }

    /* With Review beside Do it the line wouldn't have room to say what is recommended, so the buttons take the row under it, and what is recommended reads in full */
    .recommended.reviewable {
      flex-wrap: wrap;
    }

    .recommended.reviewable .which {
      flex-basis: 100%;
      overflow: visible;
      text-overflow: clip;
      white-space: normal;
    }

    .recommended.reviewable .review-first {
      margin-inline-start: auto;
    }

    .recommended gw-button {
      flex: none;
    }

    h4 code {
      font-family: var(--gw-font-mono, monospace);
      font-weight: inherit;
    }

    code[data-command] {
      display: block;
      max-height: 8rem;
      overflow: auto;
      margin-block-start: var(--gw-space-1, 0.25rem);
      padding: var(--gw-space-2, 0.5rem);
      border-radius: var(--gw-radius-control, 0.375rem);
      background: var(
        --gw-color-surface-lower,
        var(--gw-color-surface-default)
      );
      font-family: var(--gw-font-mono, monospace);
      font-size: var(--gw-font-size-s, 0.875rem);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    .choose,
    .answers {
      margin-block-start: var(--gw-space-3, 0.75rem);
    }

    .answers .apart {
      margin-inline-start: auto;
    }

    .answers .apart ~ .apart {
      margin-inline-start: 0;
    }

    .answering {
      display: contents;
    }

    .answering gw-alert {
      margin-block-start: var(--gw-space-3, 0.75rem);
    }

    .answers {
      -webkit-user-select: none;
      user-select: none;
      -webkit-touch-callout: none;
    }

    /* The buttons, Deny among them, stay in reach when their row would be out
       of view. Only they: the list of what to allow scrolls with the card. */
    :host([data-permission]) .answers.foot {
      position: sticky;
      inset-block-end: var(--upkeep-held-sticky-end, 0px);
      z-index: 1;
      margin-block-start: var(--gw-space-1, 0.25rem);
      margin-inline: calc(-1 * var(--gw-space-3, 0.75rem));
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      background: var(--gw-color-surface-raised);
    }

    /* The focus scrolls a choice clear of that row, its description too */
    :host([data-permission]) gw-choice-group::part(control) {
      scroll-margin-block-end: 10rem;
    }

    .scope {
      margin: var(--gw-space-2, 0.5rem) 0 0;
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-xs, 0.75rem);
      font-weight: var(--gw-font-weight-normal, 400);
    }

    .scope a {
      color: var(--gw-color-link);
      padding-block: var(--gw-space-1, 0.25rem);
    }

    .ask {
      flex: 1 1 12rem;
      min-width: 0;
    }

    .preview {
      display: grid;
      gap: var(--gw-space-2, 0.5rem);
      margin-block-start: var(--gw-space-2, 0.5rem);
      padding: var(--gw-space-3, 0.75rem);
      border-radius: var(--gw-radius-control, 0.375rem);
      background: var(--gw-color-surface-low);
    }

    .preview pre {
      max-height: 14rem;
      margin: 0;
      overflow: auto;
      font-family: var(--gw-font-mono, monospace);
      font-size: var(--gw-font-size-xs, 0.75rem);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    .preview .answers {
      margin-block-start: 0;
    }

    .failed {
      margin-block-start: var(--gw-space-2, 0.5rem);
      color: var(--gw-color-text-strong);
    }

    .who {
      margin: var(--gw-space-1, 0.25rem) 0 0;
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-xs, 0.75rem);
    }

    .refused {
      margin: var(--gw-space-1, 0.25rem) 0 0;
      font-size: var(--gw-font-size-s);
      color: var(--gw-color-danger);
      overflow-wrap: anywhere;
    }

    /* The menu's region keeps its text selectable by touch, all but what it's held on */
    gw-context-menu > :not(.answers) {
      user-select: text;
      -webkit-user-select: text;
      -webkit-touch-callout: default;
    }

    @media (any-pointer: coarse) {
      .head {
        user-select: none;
        -webkit-touch-callout: none;
      }
    }
  `;

  declare entry: Entry | undefined;
  /** Who it is for, as the page names them. */
  declare name: string;
  /** How old it is: "2 d ago". */
  declare age: string;
  /** The one open card: the whole summary and the question. */
  declare expanded: boolean;
  /** Drawn as the page of the item picked in the Decisions sheet: always open, with nothing to fold. */
  declare detail: boolean;
  /** Its coordinator has its mark, where the cards are of several. */
  declare marked: boolean;
  declare busy: boolean;
  /** Why the last answer didn't go, while the card stays. */
  declare failed: string | undefined;
  declare draft: string;
  declare sending: Sending | undefined;
  declare sent: Held["sent"] | undefined;
  /** The choice he selected; unset, a decision's recommended one is, and nothing in a permission's list. */
  declare private picked: string | undefined;
  /** The permission request and choices `picked` is for. */
  private pickedFor: string | undefined;
  /** An arrow key is down in a permission's list: it checks the choices it moves through, which mustn't send one. */
  private arrowing = false;
  /** The answer last pressed here, which shows it's working while `busy`. */
  private pressed: string | undefined;

  private heightWas = 0;

  constructor() {
    super();
    this.name = "";
    this.age = "";
    this.expanded = false;
    this.detail = false;
    this.marked = false;
    this.busy = false;
    this.draft = "";
    this.addEventListener("click", this.onPress);
  }

  override willUpdate(changed: Map<string, unknown>) {
    const held = this.entry === undefined ? undefined : heldOf(this.entry);

    this.toggleAttribute("data-permission", held?.kind === "permission");

    // A permission's pick is for one request and its choices: any other starts with none
    const pickedFor =
      held?.kind === "permission"
        ? JSON.stringify([held.id, held.choices])
        : undefined;

    if (pickedFor !== this.pickedFor) this.picked = undefined;

    this.pickedFor = pickedFor;

    // An answer that didn't go leaves nothing looking answered
    if (pickedFor !== undefined && changed.has("busy") && !this.busy)
      this.picked = undefined;

    if (changed.has("expanded")) this.heightWas = this.offsetHeight;
  }

  override updated(changed: Map<string, unknown>) {
    if (changed.has("expanded") && changed.get("expanded") !== undefined)
      animateHeight(this, this.heightWas);
  }

  /** What takes the focus to answer the card: the selected choice or its field; none for a card of buttons only. */
  answerTarget() {
    for (const selector of answerFirst) {
      const found = this.renderRoot.querySelector(selector);

      if (found instanceof HTMLElement) return found;
    }

    return undefined;
  }

  /** Puts the focus on what answers the card, when it has something to. */
  focusAnswer() {
    this.answerTarget()?.focus();
  }

  private say(
    type: string,
    detail?: CardAnswer | InboxPayload | Link | string,
  ) {
    this.dispatchEvent(
      new CustomEvent(type, { detail, bubbles: true, composed: true }),
    );
  }

  private answer(answer: CardAnswer) {
    if (this.busy) return;

    this.pressed = answer.choice;
    this.say("answer", answer);
  }

  /** Settles the item with a choice as its card may: answers, or for a wiki-change batch opens the Review sheet instead of approving. */
  private settle(item: Held, choice: string | undefined) {
    const settling = settleOf(item, choice);

    if (settling?.kind === "answer") this.answer({ choice: settling.choice });

    if (settling?.kind === "review") this.say("open-link", settling.link);
  }

  /** What the radio list has selected: his pick, else the recommended choice. */
  private selection(item: Held) {
    const has = (id: string | undefined) =>
      id !== undefined && choicesOf(item).some((choice) => choice.id === id);

    return has(this.picked)
      ? this.picked
      : has(item.recommendation)
        ? item.recommendation
        : undefined;
  }

  private submit(item: Held) {
    this.settle(item, this.selection(item));
  }

  /** A press on the card that isn't on one of its controls opens or closes it. */
  private readonly onPress = (event: MouseEvent) => {
    if (
      this.entry === undefined ||
      this.detail ||
      this.hasAttribute("data-permission")
    )
      return;

    const path = event.composedPath().filter((each) => each instanceof Element);

    if (path.some((each) => each.matches(controls))) return;

    if (window.getSelection()?.toString() !== "") return;

    if (this.expanded && !path.some((each) => each.matches(".head"))) return;

    this.say("toggle");
  };

  private recommendedLabel(item: Held) {
    return (
      item.choices.find((found) => found.id === item.recommendation)?.label ??
      item.recommendation
    );
  }

  /**
   * A permission's answers, right after what they're about: the one-row ones,
   * then the lasting ones, with what this sign-in can't do said before whatever
   * it bars.
   */
  private permissionAnswering(item: Held) {
    // An agent's own pull request is answered only on its full card
    if (isPullCall(item))
      return html`<div class="answering" role="group" aria-label="Answer this">
        <gw-row class="answers foot">
          ${this.review(item)} ${this.overflow()}
        </gw-row>
      </div>`;

    const me = this.held.value?.signIn;
    const listed = item.permission?.required === true;
    const widening = hasLasting(item);
    const offered = allowances(item, me);

    // Only Allow once beside Deny needs no list
    const many = offered.length > 1;

    const noLasting =
      item.permission?.noLasting === undefined
        ? nothing
        : html`<p class="scope" data-no-lasting>
            ${spans(item.permission.noLasting)}
          </p>`;

    const host = {
      busy: this.busy,
      pressed: this.pressed,
      me,
      answer: (answer: CardAnswer) => this.answer(answer),
    };

    const [before, after] = lastingScope.split("Settings");

    const warning =
      me !== undefined &&
      item.choices.some((choice) => barredFrom(item, me, choice))
        ? html`<gw-alert tone="warning" data-sign-in>
            <strong
              >${
                listed
                  ? "This sign-in can't answer this one."
                  : widening
                    ? "This sign-in can't give a lasting answer."
                    : "This sign-in can't allow a tool for the rest of a script."
              }</strong
            >
            Upkeep can't tell that you made “${me.name}”, so an agent could
            have.
            ${
              me.claims === true
                ? "Say which sign-ins are yours, once, in Settings."
                : "In Settings on a sign-in that counts, such as your phone's, press Make this one count."
            }
            <a href="/?sheet=settings&section=access">Open Settings</a>
          </gw-alert>`
        : nothing;

    // One group to a screen reader, and no box, so the row can stick
    return html`<div class="answering" role="group" aria-label="Answer this">
      ${warning}
      ${
        many
          ? html`${this.allowList(offered)} ${noLasting} ${afterwards(item)}
            ${
              item.choices.some((choice) => coversEveryMachine(choice.id))
                ? html`<p class="scope">
                    ${before}<a href="/?sheet=settings&section=answers"
                      >Settings</a
                    >${after}
                  </p>`
                : nothing
            }`
          : nothing
      }
      <gw-row class="answers foot">
        ${many ? denyAnswer(item, host) : permissionAnswers(item, host)}
        ${this.overflow()}
      </gw-row>
      ${many ? nothing : noLasting}
    </div>`;
  }

  /**
   * Every answer that allows, each sent as it's pressed: a click or tap, or
   * Space or Enter on it. Arrows only move through them.
   */
  private allowList(offered: ReadonlyArray<Allowance>) {
    return html`<div
      class="answers"
      @keydown=${(event: KeyboardEvent) => {
        this.arrowing = event.key.startsWith("Arrow");

        const modified =
          event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;

        if (event.key !== "Enter" || event.repeat || modified) return;

        // The list sends a checked choice on Enter; one only focused is clicked here
        const on = event.composedPath()[0];

        if (on instanceof HTMLInputElement && !on.checked) on.click();
      }}
      @keyup=${() => {
        this.arrowing = false;
      }}
      @pointerdown=${() => {
        this.arrowing = false;
      }}
    >
      <gw-choice-group
        data-allowances
        label="What to allow: pressing one sends it"
        label-hidden
        .options=${guard([JSON.stringify(offered)], () => offered)}
        .value=${live(this.picked ?? "")}
        @change=${(event: Event) => this.pick(event, this.picked)}
        @pick=${(event: CustomEvent<{ value: string }>) => {
          const one = offered.find((each) => each.value === event.detail.value);

          // A browser clicks the radio an arrow moves to, which the list reports as a pick
          if (this.arrowing || one === undefined || one.disabled || this.busy)
            return;

          this.picked = one.value;
          this.answer(one.answer);
        }}
      ></gw-choice-group>
    </div>`;
  }

  /** A press on a choice while an answer is on its way leaves the one shown picked. */
  private pick(event: Event, shown: string | undefined) {
    const list = event.currentTarget;

    if (!(list instanceof GwChoiceGroup)) return;

    if (this.busy) list.value = shown ?? "";
    else this.picked = list.value;
  }

  /** The choices as a radio list: arrows move, Enter sends, the recommended one is marked and selected to start. */
  private choiceList(item: Held) {
    const options = choicesOf(item).map((choice) => ({
      value: choice.id,
      label: choice.label,
      ...(choice.detail !== undefined && { description: choice.detail }),
      recommended: item.recommendation === choice.id,
    }));

    return html`<div
      class="choose"
      @keydown=${(event: KeyboardEvent) => {
        if (event.key !== "Enter") return;

        event.preventDefault();
        this.submit(item);
      }}
    >
      <gw-choice-group
        data-choices
        label="Choices"
        label-hidden
        .options=${guard([JSON.stringify(options)], () => options)}
        .value=${this.selection(item) ?? ""}
        @change=${(event: Event) => this.pick(event, this.selection(item))}
      ></gw-choice-group>
    </div>`;
  }

  private field(item: Held) {
    const send = () => {
      if (this.draft.trim() !== "") this.answer({ text: this.draft });
    };

    return html`<gw-input
        class="ask"
        size="small"
        label="Your answer"
        label-hidden
        placeholder="Your answer"
        data-text-for=${item.id}
        .value=${this.draft}
        @keydown=${(event: KeyboardEvent) => {
          if (event.key === "Enter") send();
        }}
        @input=${(event: Event) =>
          this.say(
            "draft",
            event.currentTarget instanceof HTMLElement &&
              "value" in event.currentTarget
              ? String(event.currentTarget.value)
              : "",
          )}
      ></gw-input>
      <gw-button
        size="small"
        data-answer-text
        data-answer-submit
        ?loading=${this.busy}
        ?disabled=${this.draft.trim() === ""}
        @click=${send}
        >Answer</gw-button
      >`;
  }

  private linkButton(link: Link, className = "") {
    return html`<gw-button
      class=${className}
      size="small"
      appearance="filled"
      variant="neutral"
      data-open=${link.place.kind}
      @click=${() => this.say("open-link", link)}
      >${link.label}</gw-button
    >`;
  }

  /** The Review button, first among an item's actions where it has something to look at. */
  private review(item: Held, className = "") {
    const link = reviewOf(item);

    return link === undefined ? nothing : this.linkButton(link, className);
  }

  /** With no choices and no question: Review where there is something to look at, where the item points, and Dismiss. */
  private plain(item: Held) {
    return html`${this.review(item)}
      ${linksOf(item.about).map((link: Link) => this.linkButton(link))}
      <gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        data-answer-text
        data-dismiss
        ?loading=${this.busy}
        @click=${() => this.answer({ dismiss: true })}
        >Dismiss</gw-button
      >`;
  }

  /** Send to Inbox, and Dismiss where the server takes one (an item with no choices); an item with choices is dismissed by none of them. */
  private overflow() {
    return html`<gw-button
      class="apart"
      size="small"
      appearance="outlined"
      variant="neutral"
      labels="hide"
      label="More actions"
      title="More actions"
      aria-haspopup="menu"
      icon=${phDotsThreeVertical}
      data-more
      data-menu-trigger
      >More actions</gw-button
    >`;
  }

  /** The open menu's actions, held from when it opened. */
  private actions: ReadonlyArray<HeldAction> = [];

  private readonly openMenu = (event: Event) => {
    const menu = event.currentTarget;
    const { entry } = this;

    if (!(menu instanceof GwContextMenu) || entry === undefined) return;

    const item = heldOf(entry);

    this.actions = heldActions(item, {
      name: this.name,
      sent: this.sent ?? item?.sent,
      me: this.held.value?.signIn,
      answer: (answer) => this.answer(answer),
      open: (link) => this.say("open-link", link),
      openChat: () => this.say("open-chat"),
      preview: () => this.say("preview"),
    });
    menu.label = `Actions for ${item?.kind === "permission" ? askerOf(item) : titleOfEntry(entry)}`;
    menu.items = this.actions;
  };

  private readonly chooseFromMenu = (event: CustomEvent<{ value: string }>) => {
    this.actions.find((action) => action.value === event.detail.value)?.run();
  };

  private panel() {
    const { sending } = this;

    if (sending === undefined) return nothing;

    if (sending.step === "loading")
      return html`<p class="failed" aria-busy="true">Making the message</p>`;

    if (sending.step === "failed")
      return html`<div class="failed" data-send-failed>
        ${sending.message}
        <gw-button
          size="small"
          appearance="outlined"
          variant="neutral"
          data-send-cancel
          @click=${() => this.say("cancel-send")}
          >Close</gw-button
        >
      </div>`;

    const { payload }: { payload: InboxPayload } = sending;

    return html`<div class="preview" data-send-panel>
      <strong>${payload.subject}</strong>
      <pre>${payload.body}</pre>
      <gw-row class="answers">
        <gw-button
          size="small"
          data-send-confirm
          ?loading=${sending.step === "sending"}
          @click=${() => this.say("send", payload)}
          >Send</gw-button
        >
        <gw-button
          size="small"
          appearance="outlined"
          variant="neutral"
          data-send-cancel
          ?disabled=${sending.step === "sending"}
          @click=${() => this.say("cancel-send")}
          >Cancel</gw-button
        >
      </gw-row>
    </div>`;
  }

  private handover() {
    return html`<gw-row class="answers">
      <gw-button
        size="small"
        appearance="filled"
        variant="neutral"
        data-open="chat"
        @click=${() => this.say("open-chat")}
        >Open ${this.name}'s chat</gw-button
      >
    </gw-row>`;
  }

  /** Collapsed: Review where there is something to look at, the recommendation with Do it beside it (a wiki change's Review is its only button), or the item's own quick actions. */
  private glance(item: Held) {
    if (item.choices.length > 0) {
      const recommended = item.choices.find(
        (found) => found.id === item.recommendation,
      );

      if (recommended === undefined)
        return reviewOf(item) === undefined
          ? nothing
          : html`<gw-row class="answers">${this.review(item)}</gw-row>`;

      const inReview = settleOf(item, recommended.id)?.kind === "review";

      return html`<div
        class=${reviewOf(item) === undefined ? "recommended" : "recommended reviewable"}
        data-recommendation
      >
        <span class="which" data-recommended-label
          ><b>Recommended:</b>
          ${inReview ? "Review, then approve" : recommended.label}</span
        >
        ${this.review(item, "review-first")}
        ${
          inReview
            ? nothing
            : html`<gw-button
                size="small"
                data-do-it
                label=${`Do it: ${recommended.label}`}
                ?loading=${this.busy}
                @click=${() => this.settle(item, recommended.id)}
                >Do it</gw-button
              >`
        }
      </div>`;
    }

    return asksQuestion(item)
      ? nothing
      : html`<gw-row class="answers">${this.plain(item)}</gw-row>`;
  }

  /** Open: the question, and the way to answer it. */
  private openActions(item: Held) {
    if (item.choices.length > 0)
      return html`${this.choiceList(item)}
        <gw-row class="answers">
          ${this.review(item)}
          <gw-button
            size="small"
            data-answer-submit
            ?loading=${this.busy}
            ?disabled=${this.selection(item) === undefined}
            @click=${() => this.submit(item)}
            >Answer</gw-button
          >
          ${this.overflow()}
        </gw-row>`;

    const recommended = this.recommendedLabel(item);

    return html`${
        recommended === undefined
          ? nothing
          : html`<p class="text" data-recommendation>
              Recommended: ${recommended}
            </p>`
      }
      <gw-row class="answers">
        ${asksQuestion(item) ? this.field(item) : this.plain(item)}
        ${this.overflow()}
      </gw-row>`;
  }

  /** Who has a permission, and why one is the user's alone, before they press. */
  private asked(item: Held) {
    // It's the item's own coordinator, or General
    const who = whoHasIt(item, (id) =>
      id === generalCoordinator ? "General" : this.name,
    );

    // While a coordinator has it, it isn't only yours
    return html`${who === undefined ? nothing : html`<p class="who" data-who>${who}</p>`}
    ${
      item.permission?.required === true && coordinatorHas(item) === undefined
        ? html`<p class="who" data-listed>
            ${
              isPullCall(item)
                ? "Only you can answer this, on its full card."
                : onlyYou(item.permission.reason)
            }
          </p>`
        : nothing
    }`;
  }

  override render() {
    const { entry } = this;

    if (entry === undefined) return nothing;

    const item = heldOf(entry);
    const title = titleOfEntry(entry);
    const permission = item?.kind === "permission";
    const open = this.expanded || permission;
    const body = textOfEntry(entry);
    const summaryClass = open ? "text" : "text clamp one";
    const context = permission ? item.permission : undefined;

    return html`<gw-context-menu
      targets=".head, .answers, [data-more]"
      @open=${this.openMenu}
      @select=${this.chooseFromMenu}
    >
      <div class="body">
        <div class="head" data-head>
          <div class="meta" data-meta>
            <gw-chip class="kind" size="xs">${chipOf(entry)}</gw-chip>
            <span
              >${
                this.marked
                  ? withMark(
                      markFor(
                        this.marks.value,
                        coordinatorOf(entry),
                        this.name,
                      ),
                      this.name,
                    )
                  : this.name
              }</span
            >
            <span>${this.age}</span>
            ${
              item !== undefined && marksUrgent(item)
                ? html`<gw-chip size="xs" tone="danger">Urgent</gw-chip>`
                : nothing
            }
          </div>
          <h4 class=${open ? "" : "clamp"} data-title>
            ${
              context !== undefined
                ? spans(`${context.sentence}?`)
                : item !== undefined && permission
                  ? askerOf(item)
                  : open
                    ? title
                    : shortTitle(title)
            }
          </h4>
        </div>
        ${item !== undefined && permission ? this.asked(item) : nothing}
        ${
          context !== undefined
            ? html`<upkeep-permission-details
                .context=${context}
                .work=${item?.about.work}
                ?script-open=${
                  item?.state === "open" &&
                  item.choices.some((choice) => choice.id === scriptChoice)
                }
                >${
                  item === undefined ? nothing : this.permissionAnswering(item)
                }</upkeep-permission-details
              >`
            : item !== undefined && permission
              ? html`<code data-command>${commandOf(item)}</code>
                  ${this.permissionAnswering(item)}`
              : body === ""
                ? nothing
                : html`<p class=${summaryClass} data-summary>${body}</p>`
        }
      </div>
      ${
        item === undefined
          ? this.handover()
          : permission
            ? nothing
            : open
              ? this.openActions(item)
              : this.glance(item)
      }
      ${
        this.failed === undefined
          ? nothing
          : html`<p class="refused" role="alert">${this.failed}</p>`
      }
      ${item === undefined ? nothing : this.panel()}
    </gw-context-menu>`;
  }
}

customElements.define("upkeep-held-card", HeldCard);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-held-card": HeldCard;
  }
}
