/**
 * A permission's answer buttons, drawn the same on its card and on its row in
 * the Decisions list: three allows (the last a menu of scopes) and Deny set
 * apart. Only a press answers; nothing here chooses for the user.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import type { Choice, Held } from "@upkeep/api/held/Schema";
import type { Whoami } from "@upkeep/api/infra/Schema";
import { html } from "lit";
import type { CardAnswer } from "./card.ts";
import { permissionGroups, scopes } from "./view.ts";

export interface PermissionHost {
  readonly busy: boolean;
  /** This sign-in may not answer it, so the buttons can't be pressed. */
  readonly barred: boolean;
  readonly answer: (answer: CardAnswer) => void;
}

/** A request on the user's list takes only a sign-in the user has said is theirs. */
export const barredFrom = (item: Held, me: Whoami | undefined) =>
  item.permission?.required === true &&
  me !== undefined &&
  me.approves !== true;

const button = (choice: Choice, host: PermissionHost) =>
  html`<gw-button
    size="small"
    appearance="filled"
    variant="neutral"
    data-answer=${choice.id}
    ?loading=${host.busy}
    ?disabled=${host.barred}
    @click=${() => host.answer({ choice: choice.id })}
    >${choice.label}</gw-button
  >`;

export const permissionAnswers = (item: Held, host: PermissionHost) => {
  const groups = permissionGroups(item.choices);

  return html`${groups.allow.map((choice) =>
    choice.id === "allow-for"
      ? html`<gw-menu-button
          size="small"
          data-answer="allow-for"
          label=${choice.label.endsWith("…") ? choice.label : `${choice.label}…`}
          heading="Allow for"
          ?disabled=${host.busy}
          .items=${scopes.map((scope) => ({
            value: scope.id,
            label: scope.label,
          }))}
          @select=${(event: CustomEvent<{ value: string }>) => {
            const scope = scopes.find((each) => each.id === event.detail.value);

            if (scope !== undefined)
              host.answer({ choice: choice.id, scope: scope.id });
          }}
        ></gw-menu-button>`
      : button(choice, host),
  )}
  ${groups.other.map((choice) => button(choice, host))}
  ${groups.deny.map(
    (choice) =>
      html`<gw-button
        class="apart"
        size="small"
        appearance="outlined"
        variant="danger"
        data-answer=${choice.id}
        ?loading=${host.busy}
        ?disabled=${host.barred}
        @click=${() => host.answer({ choice: choice.id })}
        >${choice.label}</gw-button
      >`,
  )}`;
};
