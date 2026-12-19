/**
 * The open permission prompts, `<upkeep-permissions>`: one `<upkeep-permission>`
 * for each, from the page's held feed (`heldContext`), answered with
 * `held.answer`. The Needs-you column draws it at its top, and the chat draws
 * it pinned over the transcript while that column is collapsed or a sheet, so
 * a prompt is in front of him at every width and either answers the same held
 * item the same way; the first answer stands wherever it came from.
 */
import { ContextConsumer } from "@lit/context";
import type { Held } from "@upkeep/api/held/Schema";
import * as HeldService from "@upkeep/api/held/Service";
import type { HeldId } from "@upkeep/api/ids";
import { Effect, Match } from "effect";
import { css, html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { askerOf, needsOf } from "../needs/groups.ts";
import { Sheet } from "../search/sheet.ts";
import { type OpenHeld, heldContext } from "../shell/held.ts";
import type { Remote } from "../shell/remote.ts";
import "./index.ts";
import type { PermissionAnswer } from "./index.ts";

export class Permissions extends Sheet {
  static override readonly properties = {
    pinned: { type: Boolean, reflect: true },
    needing: { state: true },
    busy: { state: true },
    errors: { state: true },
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
  declare private busy: ReadonlySet<HeldId>;
  declare private errors: ReadonlyMap<HeldId, string>;

  constructor() {
    super();
    this.pinned = false;
    this.needing = { items: [], connection: "unpaired" };
    this.busy = new Set();
    this.errors = new Map();

    new ContextConsumer(this, {
      context: heldContext,
      subscribe: true,
      callback: (value) => {
        this.needing = value;
      },
    });
  }

  protected override opened(_remote: Remote) {}

  private answer(item: Held, answer: PermissionAnswer) {
    const remote = this.remote.value;

    if (remote === undefined || this.busy.has(item.id)) return;

    this.busy = new Set(this.busy).add(item.id);
    this.errors = new Map([...this.errors].filter(([id]) => id !== item.id));

    const settled = () => {
      const rest = new Set(this.busy);

      rest.delete(item.id);
      this.busy = rest;
    };

    const fail = (message: string) => {
      this.errors = new Map(this.errors).set(item.id, message);
    };

    this.calls.run(
      remote,
      Effect.flatMap(HeldService.Service, (held) =>
        held.answer({ held: item.id, from: "dashboard", ...answer }),
      ).pipe(
        Effect.match({
          onSuccess: () => undefined,
          onFailure: (error) =>
            Match.value(error).pipe(
              Match.tagsExhaustive({
                // The feed takes the item off once it hears the answer that stood
                AlreadyAnswered: () => fail("Already answered somewhere else."),
                HeldClosed: () => fail("No longer open."),
                HeldNotFound: () => fail("The server no longer has this."),
                InvalidAnswer: (invalid) => fail(invalid.message),
              }),
            ),
        }),
        Effect.catchCause(() =>
          Effect.sync(() => fail("The server didn't answer. Try again.")),
        ),
        Effect.ensuring(Effect.sync(settled)),
      ),
    );
  }

  override render() {
    const { permissions } = needsOf(this.needing.items);

    if (permissions.length === 0) return nothing;

    return html`<ul data-permissions aria-label="Permissions">
      ${repeat(
        permissions,
        (item) => item.id,
        (item) =>
          html`<li data-held=${item.id} data-kind="permission">
            <upkeep-permission
              .item=${item}
              .agent=${askerOf(item)}
              .busy=${this.busy.has(item.id)}
              .error=${this.errors.get(item.id)}
              @answer=${(event: CustomEvent<PermissionAnswer>) =>
                this.answer(item, event.detail)}
            ></upkeep-permission>
          </li>`,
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
