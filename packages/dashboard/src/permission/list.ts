/**
 * The open permission prompts, `<upkeep-permissions>`: one
 * `<upkeep-held-card>` for each, from the page's held feed (`heldContext`),
 * answered with `held.answer` through `HeldAnswers`, the same way Decisions
 * and the rail answer it. The Needs-you column draws it at its top. The chat
 * draws it as a band at the foot of the transcript, above the composer: with
 * `within` (the sessions of that chat and its agents), their prompts, so
 * what a subagent asks is answered where he is reading it; with `everywhere`
 * as well, every open prompt that needs him, while the Needs-you column is
 * collapsed or a sheet. What a coordinator is answering isn't a card yet: those
 * chats say so in one quiet line, which shows the card if it's asked for.
 * A prompt is in front of him at every width, and either answers the same
 * held item the same way; the first answer stands wherever it came from. A
 * new prompt fades in, an answered one fades, and what sits under it slides up.
 * It follows no feed of its own: the held items come from the page's context
 * and the coordinators' names from whoever draws it, so mounting it, as the
 * column collapses, opens nothing.
 */
import { ContextConsumer } from "@lit/context";
import { fadeIn, measureLayout } from "@timmo001/groundwork-ui/motion.ts";
import type { Held, InboxPayload } from "@upkeep/api/held/Schema";
import type { CoordinatorId, HeldId, SessionId } from "@upkeep/api/ids";
import { DateTime, type Effect } from "effect";
import { css, html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { type AnswerHost, HeldAnswers } from "../decisions/answers.ts";
import { type CardAnswer } from "../decisions/card.ts";
import "../decisions/card.ts";
import { leave } from "../decisions/leave.ts";
import { followLink } from "../decisions/links.ts";
import { ageText, Entry, type Link } from "../decisions/view.ts";
import { phCaretDown, phCaretUp } from "../icons.ts";
import { Sheet, type Services } from "../search/sheet.ts";
import { type OpenHeld, heldContext } from "../shell/held.ts";
import { promptsOf } from "./prompts.ts";

/** What sits beside the prompts in the column slides with them: the shadow root they're in. */
const outerOf = (root: Node) => (root instanceof ShadowRoot ? root : undefined);

export class Permissions extends Sheet implements AnswerHost {
  static override readonly properties = {
    pinned: { type: Boolean, reflect: true },
    foot: { type: Boolean, reflect: true },
    within: { attribute: false },
    everywhere: { type: Boolean },
    names: { attribute: false },
    marked: { type: Boolean },
    needing: { state: true },
    peeked: { state: true },
  };

  static override readonly styles = css`
    :host {
      display: block;
    }

    ul {
      display: flex;
      flex-direction: column;
      gap: var(--gw-space-2, 0.5rem);
      margin: 0;
      padding: 0;
      list-style: none;
    }

    /* A coordinator has it: one quiet line, and nothing here looks as if it needs the user */
    .answering {
      margin: 0;
      border-block-start: 1px solid var(--gw-color-border-quiet, GrayText);
      background: var(
        --gw-color-surface-lower,
        var(--gw-color-surface-default)
      );
    }

    .answering button {
      display: flex;
      gap: var(--gw-space-2, 0.5rem);
      align-items: center;
      box-sizing: border-box;
      width: 100%;
      min-block-size: var(--gw-target-min, 2.75rem);
      padding: var(--gw-space-1, 0.25rem) var(--gw-space-3, 0.75rem);
      border: 0;
      background: none;
      color: var(--gw-color-text-secondary, GrayText);
      font: inherit;
      font-size: var(--gw-font-size-s, 0.875rem);
      text-align: start;
      cursor: pointer;
    }

    .answering button:focus-visible {
      outline: 2px solid var(--gw-color-focus, Highlight);
      outline-offset: -2px;
    }

    .answering svg {
      flex: none;
      inline-size: 1rem;
      block-size: 1rem;
      fill: currentColor;
    }

    li {
      border: var(--gw-border-width, 1px) solid
        var(--gw-color-border-warning, var(--gw-color-border-normal));
      border-radius: var(--gw-radius-panel, 1rem);
      background: var(--gw-color-surface-raised);
    }

    /* The foot of the chat: its own band above the composer, scrolling inside
       itself so a run of prompts never pushes the transcript away */
    :host([foot]) {
      flex: none;
      min-height: 0;
    }

    /* Two cards sit side by side only when each fits all five controls on one
       row: the narrowest card that does is about 29rem (measured), 30rem leaves room */
    :host([foot]) ul {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(min(30rem, 100%), 1fr));
      align-items: start;
      box-sizing: border-box;
      /* Room for a prompt's command above its answers, on a phone too */
      max-block-size: 50dvh;
      overflow-y: auto;
      /* A card's stuck answers sit at the band's very foot, over its padding */
      --upkeep-held-sticky-end: calc(-1 * var(--gw-space-2, 0.5rem));
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      border-block-start: 1px solid var(--gw-color-border-quiet, GrayText);
      background: var(
        --gw-color-surface-lower,
        var(--gw-color-surface-default)
      );
    }
  `;

  declare pinned: boolean;
  declare foot: boolean;
  /** The sessions whose prompts show; every prompt when unset. */
  declare within: ReadonlySet<SessionId> | undefined;
  declare everywhere: boolean;
  /** The coordinators' names, from whoever draws the list: it follows no feed of its own. */
  declare names: ReadonlyMap<CoordinatorId, string>;
  /** Each card's coordinator has its mark: not in a coordinator's own chat. */
  declare marked: boolean;
  declare private needing: OpenHeld;
  /** The prompts a coordinator is answering whose cards were asked for from their line. */
  declare private peeked: ReadonlySet<HeldId>;

  private readonly answers = new HeldAnswers(this);
  /** The prompts drawn last, so one that arrives later fades in and the rest slide to make room. */
  private drawn: ReadonlySet<HeldId> | undefined;
  private visible: ReadonlyArray<Held> = [];
  /** The prompts here that a coordinator is answering: a line, not cards, until asked for. */
  private answering: ReadonlyArray<Held> = [];
  private slide: (() => void) | undefined;

  constructor() {
    super();
    this.pinned = false;
    this.foot = false;
    this.within = undefined;
    this.everywhere = false;
    this.names = new Map();
    this.marked = false;
    this.needing = { items: [], connection: "unpaired" };
    this.peeked = new Set();

    new ContextConsumer(this, {
      context: heldContext,
      subscribe: true,
      callback: (value) => {
        this.needing = value;
      },
    });
  }

  protected override opened() {}

  run(effect: Effect.Effect<unknown, unknown, Services>) {
    const remote = this.remote.value;

    if (remote !== undefined) this.calls.run(remote, effect);
  }

  async depart(id: HeldId, remove: () => void | Promise<void>) {
    const row = this.renderRoot.querySelector(`li[data-held="${id}"]`);

    // What sits under the prompts in the column slides up with it; in the chat's band, the transcript stays put
    await leave(
      row,
      this.renderRoot.querySelector("ul"),
      async () => {
        await remove();
        await this.updateComplete;
      },
      this.foot ? undefined : outerOf(this.getRootNode()),
    );
  }

  override willUpdate() {
    const { within, everywhere, peeked } = this;

    const prompts = promptsOf(this.answers.shown(this.needing.items), {
      within,
      everywhere,
      peeked,
    });

    this.answering = prompts.held;
    this.visible = prompts.cards;

    const list = this.renderRoot.querySelector("ul");

    // Rows already there slide to make room for one that arrives; one that leaves is `depart`'s
    if (
      list instanceof HTMLElement &&
      this.drawn !== undefined &&
      this.visible.some((item) => !this.drawn?.has(item.id))
    ) {
      this.slide = measureLayout(list, {
        key: (item) => item.getAttribute("data-key"),
      });
    }
  }

  override updated() {
    this.slide?.();
    this.slide = undefined;

    const before = this.drawn;

    this.drawn = new Set(this.visible.map((item) => item.id));

    if (before === undefined) return;

    for (const item of this.visible)
      if (!before.has(item.id)) {
        const row = this.renderRoot.querySelector(`li[data-held="${item.id}"]`);

        if (row instanceof HTMLElement) fadeIn(row);
      }
  }

  /** The one quiet line for what a coordinator is answering, which shows and hides its cards. */
  private answeringLine() {
    const held = this.answering;

    if (held.length === 0) return nothing;

    const names = new Set(
      held.flatMap((item) => {
        const id = item.withCoordinator?.coordinator;

        return id === undefined ? [] : [this.names.get(id) ?? id];
      }),
    );

    const who = names.size === 1 ? `${[...names][0]} is` : "Coordinators are";

    const what =
      held.length === 1 ? "a permission" : `${held.length} permissions`;

    const open = held.every((item) => this.peeked.has(item.id));

    return html`<p class="answering" role="status">
      <button
        type="button"
        data-answering
        aria-expanded=${open ? "true" : "false"}
        @click=${() => {
          this.peeked = new Set(open ? [] : held.map((item) => item.id));
        }}
      >
        ${who} answering ${what}
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d=${open ? phCaretUp : phCaretDown}></path>
        </svg>
      </button>
    </p>`;
  }

  override render() {
    const permissions = this.visible;
    const line = this.answeringLine();

    if (permissions.length === 0) return line;

    const now = Date.now();

    return html`${line}
      <ul data-permissions aria-label="Permissions">
        ${repeat(
          permissions,
          (item) => item.id,
          (item) => {
            const entry = Entry.Held({ id: item.id, item });

            return html`<li
              data-key=${item.id}
              data-held=${item.id}
              data-kind="permission"
            >
              <upkeep-held-card
                .entry=${entry}
                ?marked=${this.marked}
                .name=${this.names.get(item.coordinator) ?? item.coordinator}
                .age=${ageText(now, DateTime.toEpochMillis(item.createdAt))}
                .expanded=${true}
                .busy=${this.answers.busy.has(item.id)}
                .failed=${this.answers.failures.get(item.id)}
                .sending=${this.answers.sending.get(item.id)}
                .sent=${this.answers.sent.get(item.id)}
                @answer=${(event: CustomEvent<CardAnswer>) =>
                  this.answers.answer(item, event.detail)}
                @preview=${() => this.answers.preview(item)}
                @send=${(event: CustomEvent<InboxPayload>) =>
                  this.answers.send(item, event.detail)}
                @cancel-send=${() => this.answers.cancelSending(item.id)}
                @open-link=${(event: CustomEvent<Link>) =>
                  followLink(
                    event.detail,
                    item.coordinator,
                    this.open.value,
                    this.selected.value,
                  )}
                @open-chat=${() => {
                  const open = this.open.value;

                  open?.leaveThen(() => {
                    this.selected.value?.select(item.coordinator);
                    open.open("chat");
                  });
                }}
              ></upkeep-held-card>
            </li>`;
          },
        )}
      </ul>`;
  }
}

customElements.define("upkeep-permissions", Permissions);

declare global {
  interface HTMLElementTagNameMap {
    "upkeep-permissions": Permissions;
  }
}
