/**
 * One open permission prompt, `<upkeep-permission>`: who asks, the command it
 * asks for, and its answers right on it: Allow once, Allow always, Allow for…
 * (a menu of the three scopes) and Deny. It only draws and reports a press as
 * `answer` with the choice (and scope); whoever holds the item answers it
 * with `held.answer`, so the Needs-you column and the chat answer the same
 * held item the same way, and the first answer stands wherever it came from.
 */
import "@timmo001/groundwork-ui/define/gw-alert.ts";
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-chip.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import type { Choice, Held, PermissionScope } from "@upkeep/api/held/Schema";
import { css, html, LitElement, nothing } from "lit";
import { permissionGroups, scopes } from "../decisions/view.ts";

export interface PermissionAnswer {
  readonly choice: string;
  readonly scope?: PermissionScope;
}

/** The command a permission asks for: the first line of its summary. */
export const commandOf = (item: Held) =>
  item.summary.split("\n")[0]?.trim() || item.title;

export class Permission extends LitElement {
  static override readonly properties = {
    item: { attribute: false },
    agent: {},
    busy: { type: Boolean },
    error: {},
  };

  static override readonly styles = css`
    :host {
      display: block;
      box-sizing: border-box;
      padding: var(--gw-space-3, 0.75rem);
      border: var(--gw-border-width, 1px) solid
        var(--gw-color-border-warning, var(--gw-color-border-normal));
      border-radius: var(--gw-radius-panel, 0.5rem);
      background: var(--gw-color-surface-raised);
    }

    .who {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--gw-space-2, 0.5rem);
      margin-block-end: var(--gw-space-2, 0.5rem);
      font-weight: var(--gw-font-weight-strong, 600);
    }

    .who .agent {
      min-width: 0;
      overflow-wrap: anywhere;
    }

    code {
      display: block;
      max-height: 8rem;
      overflow: auto;
      margin-block-end: var(--gw-space-3, 0.75rem);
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

    .answers {
      display: flex;
      flex-wrap: wrap;
      gap: var(--gw-space-2, 0.5rem);
    }

    gw-alert {
      margin-block-start: var(--gw-space-2, 0.5rem);
    }
  `;

  declare item: Held | undefined;
  /** Who is asking, when the title says less than the row does. */
  declare agent: string | undefined;
  declare busy: boolean;
  declare error: string | undefined;

  constructor() {
    super();
    this.busy = false;
  }

  private answer(answer: PermissionAnswer) {
    if (this.busy) return;

    this.dispatchEvent(
      new CustomEvent<PermissionAnswer>("answer", {
        detail: answer,
        bubbles: true,
        composed: true,
      }),
    );
  }

  private choiceButton(choice: Choice, recommended: boolean) {
    return html`<gw-button
      size="small"
      appearance=${recommended ? "accent" : "filled"}
      variant=${recommended ? "brand" : "neutral"}
      data-answer=${choice.id}
      ?disabled=${this.busy}
      @click=${() => this.answer({ choice: choice.id })}
      >${choice.label}</gw-button
    >`;
  }

  override render() {
    const { item } = this;

    if (item === undefined) return nothing;

    const groups = permissionGroups(item.choices);

    return html`<div class="who">
        <gw-chip size="xs" tone="warning">Permission</gw-chip>
        <span class="agent" data-agent>${this.agent ?? item.title}</span>
      </div>
      <code data-command>${commandOf(item)}</code>
      <div class="answers" role="group" aria-label="Answer this permission">
        ${groups.allow.map((choice) =>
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
        ${groups.other.map((choice) => this.choiceButton(choice, false))}
        ${groups.deny.map(
          (choice) =>
            html`<gw-button
              size="small"
              appearance="outlined"
              variant="danger"
              data-answer=${choice.id}
              ?disabled=${this.busy}
              @click=${() => this.answer({ choice: choice.id })}
              >${choice.label}</gw-button
            >`,
        )}
      </div>
      ${
        this.error === undefined
          ? nothing
          : html`<gw-alert tone="danger" data-error>${this.error}</gw-alert>`
      }`;
  }
}

customElements.define("upkeep-permission", Permission);
