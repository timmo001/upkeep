/**
 * One thing waiting on him, `<upkeep-held-card>`: the one card the Needs-you
 * column, the Decisions sheet and the permission prompts over the chat all
 * draw. It is small until it's the one open: a single line of small text
 * (what it is, who it's for, how old), a title of at most two lines, two
 * lines of summary and its real actions; Show more opens it to the whole
 * title and summary and the Recommended line. It only draws and reports what
 * was pressed; whoever holds the item answers it (`HeldAnswers`).
 *
 * Its actions are the item's own. With choices, a button for each, the
 * recommended one filled (a permission's three allows, Allow for… a menu of
 * its scopes, Deny set apart). With no choices, a field to answer in only
 * when the item asks a question; otherwise Open for where its data points and
 * Dismiss. Send to Inbox is in the overflow menu, and shows what it would
 * send before it sends.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-input.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import { animateHeight } from "@timmo001/groundwork-ui";
import type {
  Choice,
  Held,
  InboxPayload,
  PermissionScope,
} from "@upkeep/api/held/Schema";
import { css, html, LitElement, nothing } from "lit";
import { askerOf } from "../needs/groups.ts";
import { phDotsThreeVertical } from "../icons.ts";
import type { Sending } from "./answers.ts";
import { inMilliseconds } from "./leave.ts";
import {
  asksQuestion,
  chipOf,
  type Entry,
  heldOf,
  type Link,
  linksOf,
  permissionGroups,
  scopes,
  shortTitle,
  textOfEntry,
  titleOfEntry,
} from "./view.ts";

export interface CardAnswer {
  readonly choice?: string;
  readonly text?: string;
  readonly scope?: PermissionScope;
}

/** The command a permission asks for: the first line of its summary. */
export const commandOf = (item: Held) =>
  item.summary.split("\n")[0]?.trim() || item.title;

export class HeldCard extends LitElement {
  static override readonly properties = {
    entry: { attribute: false },
    name: {},
    age: {},
    expanded: { type: Boolean, reflect: true },
    bare: { type: Boolean },
    fixed: { type: Boolean },
    busy: { type: Boolean },
    armed: {},
    draft: {},
    sending: { attribute: false },
    sent: { attribute: false },
    clamped: { state: true },
  };

  static override readonly styles = css`
    :host {
      position: relative;
      display: block;
      box-sizing: border-box;
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      color: var(--gw-color-text-primary);
      font-size: var(--gw-font-size-s, 0.875rem);
    }

    :host([bare]) {
      padding: 0;
    }

    .meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--gw-space-1, 0.25rem) var(--gw-space-2, 0.5rem);
      margin-block-end: 0;
      color: var(--gw-color-text-secondary);
      font-size: var(--gw-font-size-xs, 0.75rem);
    }

    .meta .kind {
      color: var(--gw-color-text-strong);
      font-weight: var(--gw-font-weight-strong, 600);
    }

    /* The overflow menu rides in the meta line, so the actions row is only actions */
    .meta .apart {
      margin-inline-start: auto;
      margin-block: calc(var(--gw-space-2, 0.5rem) * -1);
    }

    /* Always directly under the summary, at the start edge, on every card */
    .more {
      display: block;
      margin-block-start: var(--gw-space-1, 0.25rem);
      margin-inline-start: calc(var(--gw-space-2, 0.5rem) * -1);
      width: fit-content;
    }

    .meta .urgent {
      color: var(--gw-color-text-danger, var(--gw-color-text-strong));
      font-weight: var(--gw-font-weight-strong, 600);
    }

    h4 {
      margin: 0;
      color: var(--gw-color-text-strong);
      font-size: var(--gw-font-size-m, 1rem);
      line-height: 1.3;
      overflow-wrap: anywhere;
    }

    p {
      margin: 0;
    }

    .text {
      margin-block-start: 0;
      white-space: pre-line;
      overflow-wrap: anywhere;
    }

    .clamp {
      display: -webkit-box;
      overflow: hidden;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
    }

    .recommended {
      margin-block-start: var(--gw-space-1, 0.25rem);
      color: var(--gw-color-text-secondary);
    }

    code {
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

    /* The padding sits in a transparent border: overflow clips at the padding edge, so padding would show the top of the line the clamp hides */
    code.clamp {
      max-height: none;
      padding-block: 0;
      border-block: var(--gw-space-2, 0.5rem) solid transparent;
    }

    .answers {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
      margin-block-start: var(--gw-space-1, 0.25rem);
    }

    .answers .apart {
      margin-inline-start: auto;
    }

    /* A long choice wraps inside the card, never past its edge */
    .answers gw-button {
      min-width: 0;
      max-width: 100%;
    }

    .answers gw-button::part(button) {
      height: auto;
      padding-block: var(--gw-space-2, 0.5rem);
      line-height: 1.25;
      text-align: start;
      white-space: normal;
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

    .failed {
      margin-block-start: var(--gw-space-2, 0.5rem);
      color: var(--gw-color-text-strong);
    }

    /* Over the card's top edge, so pressing Enter once says what a second press does without moving anything */
    .hint {
      position: absolute;
      inset-block-start: calc(var(--gw-space-3, 0.75rem) * -1);
      inset-inline-end: var(--gw-space-3, 0.75rem);
    }
  `;

  declare entry: Entry | undefined;
  /** Who it is for, as the page names them. */
  declare name: string;
  /** How old it is: "2 d ago". */
  declare age: string;
  /** The one open card: whole title, whole summary, the recommendation. */
  declare expanded: boolean;
  /** Without the line and title that a row above it already says. */
  declare bare: boolean;
  /** Always open, as a permission prompt is: no Show more. */
  declare fixed: boolean;
  declare busy: boolean;
  /** The choice a first press of Enter has armed. */
  declare armed: string | undefined;
  declare draft: string;
  declare sending: Sending | undefined;
  declare sent: Held["sent"] | undefined;
  declare private clamped: boolean;

  private heightWas = 0;

  constructor() {
    super();
    this.name = "";
    this.age = "";
    this.expanded = false;
    this.bare = false;
    this.fixed = false;
    this.busy = false;
    this.draft = "";
    this.clamped = false;
  }

  override willUpdate(changed: Map<string, unknown>) {
    if (changed.has("expanded")) {
      inMilliseconds(this);
      this.heightWas = this.offsetHeight;
    }
  }

  override updated(changed: Map<string, unknown>) {
    if (changed.has("expanded") && changed.get("expanded") !== undefined)
      animateHeight(this, this.heightWas);

    if (this.expanded) return;

    const clipped = this.isClipped();

    if (clipped !== this.clamped) this.clamped = clipped;
  }

  /** Whether the title or the summary is cut off by its line limit. */
  private isClipped() {
    return ["h4.clamp", "[data-summary].clamp, code.clamp"].some((selector) => {
      const each = this.renderRoot.querySelector(selector);

      return each !== null && each.scrollHeight > each.clientHeight + 1;
    });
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
    if (!this.busy) this.say("answer", answer);
  }

  private choiceButton(choice: Choice, recommended: boolean) {
    return html`<gw-button
      size="small"
      appearance=${recommended ? "accent" : "filled"}
      variant=${recommended ? "brand" : "neutral"}
      data-answer=${choice.id}
      ?data-armed=${this.armed === choice.id}
      ?loading=${this.busy}
      @click=${() => this.answer({ choice: choice.id })}
      >${choice.label}${
        choice.detail === undefined || choice.detail === ""
          ? nothing
          : html` <span class="detail">${choice.detail}</span>`
      }</gw-button
    >`;
  }

  private choices(item: Held) {
    const groups = permissionGroups(item.choices);

    return html`${groups.allow.map((choice) =>
      choice.id === "allow-for"
        ? html`<gw-menu-button
            size="small"
            data-answer="allow-for"
            label=${choice.label.endsWith("…") ? choice.label : `${choice.label}…`}
            heading="Allow for"
            ?disabled=${this.busy}
            .items=${scopes.map((scope) => ({
              value: scope.id,
              label: scope.label,
            }))}
            @select=${(event: CustomEvent<{ value: string }>) => {
              const scope = scopes.find(
                (each) => each.id === event.detail.value,
              );

              if (scope !== undefined)
                this.answer({ choice: choice.id, scope: scope.id });
            }}
          ></gw-menu-button>`
        : this.choiceButton(choice, item.recommendation === choice.id),
    )}
    ${groups.other.map((choice) =>
      this.choiceButton(choice, item.recommendation === choice.id),
    )}
    ${groups.deny.map(
      (choice) =>
        html`<gw-button
          class="apart"
          size="small"
          appearance="outlined"
          variant="danger"
          data-answer=${choice.id}
          ?loading=${this.busy}
          @click=${() => this.answer({ choice: choice.id })}
          >${choice.label}</gw-button
        >`,
    )}`;
  }

  private question(item: Held) {
    return html`<gw-input
        class="ask"
        size="small"
        label="Your answer"
        label-hidden
        placeholder="Your answer"
        data-text-for=${item.id}
        .value=${this.draft}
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
        ?loading=${this.busy}
        ?disabled=${this.draft.trim() === ""}
        @click=${() => this.answer({ text: this.draft })}
        >Answer</gw-button
      >`;
  }

  /** With no choices and no question: where the item points, and Dismiss. */
  private plain(item: Held) {
    return html`${linksOf(item.about).map(
        (link: Link) =>
          html`<gw-button
            size="small"
            appearance="filled"
            variant="neutral"
            data-open=${link.place.kind}
            @click=${() => this.say("open-link", link)}
            >${link.label}</gw-button
          >`,
      )}
      <gw-button
        size="small"
        appearance="outlined"
        variant="neutral"
        data-answer-text
        data-dismiss
        ?loading=${this.busy}
        @click=${() => this.answer({ text: "Dismissed" })}
        >Dismiss</gw-button
      >`;
  }

  private overflow(item: Held) {
    const sent = this.sent ?? item.sent;

    return html`<gw-menu-button
      class="apart"
      size="xs"
      appearance="plain"
      labels="hide"
      label="More"
      icon=${phDotsThreeVertical}
      data-more
      .items=${[
        sent === undefined
          ? { value: "send", label: "Send to Inbox" }
          : {
              value: "sent",
              label: `In the Inbox: ${sent.thread}`,
              disabled: true,
            },
      ]}
      @select=${(event: CustomEvent<{ value: string }>) => {
        if (event.detail.value === "send") this.say("preview");
      }}
    ></gw-menu-button>`;
  }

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
          appearance="plain"
          data-send-cancel
          @click=${() => this.say("cancel-send")}
          >Close</gw-button
        >
      </div>`;

    const { payload }: { payload: InboxPayload } = sending;

    return html`<div class="preview" data-send-panel>
      <strong>${payload.subject}</strong>
      <pre>${payload.body}</pre>
      <div class="answers">
        <gw-button
          size="small"
          data-send-confirm
          ?loading=${sending.step === "sending"}
          @click=${() => this.say("send", payload)}
          >Send</gw-button
        >
        <gw-button
          size="small"
          appearance="plain"
          variant="neutral"
          data-send-cancel
          ?disabled=${sending.step === "sending"}
          @click=${() => this.say("cancel-send")}
          >Cancel</gw-button
        >
      </div>
    </div>`;
  }

  private handover() {
    return html`<div class="answers">
      <gw-button
        size="small"
        appearance="filled"
        variant="neutral"
        data-open="chat"
        @click=${() => this.say("open-chat")}
        >Open ${this.name}'s chat</gw-button
      >
    </div>`;
  }

  private actions(item: Held) {
    const choices = item.choices.length > 0;

    return html`<div class="answers" role="group" aria-label="Answer this">
      ${
        choices
          ? this.choices(item)
          : asksQuestion(item)
            ? this.question(item)
            : this.plain(item)
      }
      ${this.bare ? this.overflow(item) : nothing}
    </div>`;
  }

  override render() {
    const { entry } = this;

    if (entry === undefined) return nothing;

    const item = heldOf(entry);
    const title = titleOfEntry(entry);
    const permission = item?.kind === "permission";
    const shown = this.expanded ? title : shortTitle(title);
    const shortened = shown !== title;
    const clip = this.expanded ? "" : "clamp";
    const body = textOfEntry(entry);

    const recommended =
      item?.choices.find((found) => found.id === item.recommendation)?.label ??
      item?.recommendation;

    return html`${
      this.armed === undefined
        ? nothing
        : html`<gw-chip class="hint" size="xs" tone="accent" data-armed-hint
            >Enter again to confirm · Esc cancels</gw-chip
          >`
    }
    ${
      this.bare
        ? shortTitle(title) === title
          ? nothing
          : html`<p class="text" data-full-title>${title}</p>`
        : html`<div class="meta" data-meta>
              <span class="kind">${chipOf(entry)}</span>
              <span>${this.name}</span>
              <span>${this.age}</span>
              ${
                item?.urgent === true
                  ? html`<span class="urgent">Urgent</span>`
                  : nothing
              }
              ${item === undefined ? nothing : this.overflow(item)}
            </div>
            <h4 class=${clip} data-title>
              ${item !== undefined && permission ? askerOf(item) : shown}
            </h4>`
    }
    ${
      item !== undefined && permission
        ? html`<code class=${clip} data-command>${commandOf(item)}</code>`
        : body === ""
          ? nothing
          : html`<p class="text ${clip}" data-summary>${body}</p>`
    }
    ${
      this.bare || this.fixed || (!this.clamped && !shortened && !this.expanded)
        ? nothing
        : html`<gw-button
            class="more"
            size="xs"
            appearance="plain"
            variant="neutral"
            data-more-text
            aria-expanded=${this.expanded}
            @click=${() => this.say("toggle")}
            >${this.expanded ? "Show less" : "Show more"}</gw-button
          >`
    }
    ${
      this.expanded && recommended !== undefined && !permission
        ? html`<p class="recommended" data-recommendation>
            Recommended: ${recommended}
          </p>`
        : nothing
    }
    ${item === undefined ? this.handover() : this.actions(item)}
    ${item === undefined ? nothing : this.panel()}`;
  }
}

customElements.define("upkeep-held-card", HeldCard);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-held-card": HeldCard;
  }
}
