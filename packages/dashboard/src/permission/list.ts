/**
 * The open permission prompts, `<upkeep-permissions>`: one
 * `<upkeep-held-card>` for each, from the page's held feed (`heldContext`),
 * answered with `held.answer` through `HeldAnswers`, the same way Decisions
 * and the rail answer it. The Needs-you column draws it at its top, and the
 * chat draws it pinned over the transcript while that column is collapsed or
 * a sheet, so a prompt is in front of him at every width and either answers
 * the same held item the same way; the first answer stands wherever it came
 * from. An answered prompt fades, and what sits under it slides up.
 */
import { ContextConsumer } from "@lit/context";
import type { InboxPayload } from "@upkeep/api/held/Schema";
import type { HeldId } from "@upkeep/api/ids";
import { DateTime, type Effect } from "effect";
import { css, html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { type AnswerHost, HeldAnswers } from "../decisions/answers.ts";
import { type CardAnswer } from "../decisions/card.ts";
import "../decisions/card.ts";
import { leave } from "../decisions/leave.ts";
import { Roster } from "../decisions/roster.ts";
import { ageText, Entry } from "../decisions/view.ts";
import { needsOf } from "../needs/groups.ts";
import { Sheet, type Services } from "../search/sheet.ts";
import { type OpenHeld, heldContext } from "../shell/held.ts";
import type { Remote } from "../shell/remote.ts";

/** What sits beside the prompts in the column slides with them: the shadow root they're in. */
const outerOf = (root: Node) => (root instanceof ShadowRoot ? root : undefined);

export class Permissions extends Sheet implements AnswerHost {
  static override readonly properties = {
    pinned: { type: Boolean, reflect: true },
    needing: { state: true },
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

    li {
      border: var(--gw-border-width, 1px) solid
        var(--gw-color-border-warning, var(--gw-color-border-normal));
      border-radius: var(--gw-radius-panel, 1rem);
      background: var(--gw-color-surface-raised);
    }

    /* Pinned over the chat: its own band under the title, scrolling inside
       itself so a run of prompts never pushes the transcript away */
    :host([pinned]) {
      flex: none;
      min-height: 0;
    }

    :host([pinned]) ul {
      box-sizing: border-box;
      max-block-size: 45dvh;
      overflow-y: auto;
      padding: var(--gw-space-2, 0.5rem) var(--gw-space-3, 0.75rem);
      border-block-end: 1px solid var(--gw-color-border-quiet, GrayText);
      background: var(
        --gw-color-surface-lower,
        var(--gw-color-surface-default)
      );
    }
  `;

  declare pinned: boolean;
  declare private needing: OpenHeld;

  private readonly answers = new HeldAnswers(this);
  private readonly roster = new Roster(this);

  constructor() {
    super();
    this.pinned = false;
    this.needing = { items: [], connection: "unpaired" };

    new ContextConsumer(this, {
      context: heldContext,
      subscribe: true,
      callback: (value) => {
        this.needing = value;
      },
    });
  }

  protected override opened(remote: Remote) {
    this.roster.start(remote);
  }

  run(effect: Effect.Effect<unknown, unknown, Services>) {
    const remote = this.remote.value;

    if (remote !== undefined) this.calls.run(remote, effect);
  }

  async depart(id: HeldId, remove: () => void | Promise<void>) {
    const row = this.renderRoot.querySelector(`li[data-held="${id}"]`);

    // What sits under the prompts in the column slides up with it; over the chat, the transcript stays put
    await leave(
      row,
      this.renderRoot.querySelector("ul"),
      async () => {
        await remove();
        await this.updateComplete;
      },
      this.pinned ? undefined : outerOf(this.getRootNode()),
    );
  }

  override render() {
    const { permissions } = needsOf(this.answers.shown(this.needing.items));

    if (permissions.length === 0) return nothing;

    const now = Date.now();

    return html`<ul data-permissions aria-label="Permissions">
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
              .name=${this.roster.nameOf(item.coordinator)}
              .age=${ageText(now, DateTime.toEpochMillis(item.createdAt))}
              .expanded=${true}
              .fixed=${true}
              .busy=${this.answers.busy.has(item.id)}
              .sending=${this.answers.sending.get(item.id)}
              .sent=${this.answers.sent.get(item.id)}
              @answer=${(event: CustomEvent<CardAnswer>) =>
                this.answers.answer(item, event.detail)}
              @preview=${() => this.answers.preview(item)}
              @send=${(event: CustomEvent<InboxPayload>) =>
                this.answers.send(item, event.detail)}
              @cancel-send=${() => this.answers.cancelSending(item.id)}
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
