/**
 * A permission's answer buttons, on its card and on its row in the Decisions
 * list. The card shows every choice the server made, in the server's order,
 * with its words. Only a press answers; nothing here chooses for the user.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-divider.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import { type Choice, type Held, isLasting } from "@upkeep/api/held/Schema";
import type { Whoami } from "@upkeep/api/infra/Schema";
import { html, nothing } from "lit";
import { spans } from "../permission/details.ts";
import type { CardAnswer } from "./card.ts";
import { permissionGroups, scopes } from "./view.ts";

export interface PermissionHost {
  readonly busy: boolean;
  /** The choice pressed, which alone shows it's working while `busy`. */
  readonly pressed?: string | undefined;
  /** Who is signed in, when known. */
  readonly me: Whoami | undefined;
  readonly answer: (answer: CardAnswer) => void;
}

export const hasLasting = (item: Held) =>
  item.choices.some((choice) => isLasting(choice.id));

/**
 * A request on the user's list, and any lasting answer, takes only a sign-in
 * the user has said is theirs.
 */
export const barredFrom = (
  item: Held,
  me: Whoami | undefined,
  choice?: Choice,
) =>
  me !== undefined &&
  me.approves !== true &&
  (item.permission?.required === true || isLasting(choice?.id));

const loading = (choice: Choice, host: PermissionHost) =>
  host.busy && host.pressed === choice.id;

/** While one answer is on its way, the others can't be pressed. */
const disabled = (item: Held, choice: Choice, host: PermissionHost) =>
  barredFrom(item, host.me, choice) ||
  (host.busy && host.pressed !== choice.id);

/** The lasting answers, in the server's order, each side of its Deny. */
export const lastingGroups = (item: Held) => {
  const found = item.choices.findIndex((choice) => choice.id === "deny");
  const deny = found === -1 ? item.choices.length : found;

  return {
    near: item.choices.filter(
      (choice, index) => isLasting(choice.id) && index < deny,
    ),
    wide: item.choices.filter(
      (choice, index) => isLasting(choice.id) && index > deny,
    ),
  };
};

const button = (item: Held, choice: Choice, host: PermissionHost) =>
  html`<gw-button
    size="small"
    appearance="filled"
    variant="neutral"
    data-answer=${choice.id}
    ?loading=${loading(choice, host)}
    ?disabled=${disabled(item, choice, host)}
    @click=${() => host.answer({ choice: choice.id })}
    >${choice.label}</gw-button
  >`;

const deny = (item: Held, choice: Choice, host: PermissionHost) =>
  html`<gw-button
    class="apart"
    size="small"
    appearance="outlined"
    variant="danger"
    data-answer=${choice.id}
    ?loading=${loading(choice, host)}
    ?disabled=${disabled(item, choice, host)}
    @click=${() => host.answer({ choice: choice.id })}
    >${choice.label}</gw-button
  >`;

/** A lasting answer, on a line of its own, with what its label leaves out. */
const lasting = (item: Held, choice: Choice, host: PermissionHost) =>
  html`<gw-button
    class="lasting"
    size="small"
    appearance="outlined"
    variant="neutral"
    data-answer=${choice.id}
    ?loading=${loading(choice, host)}
    ?disabled=${disabled(item, choice, host)}
    @click=${() => host.answer({ choice: choice.id })}
    ><span class="label">${spans(choice.label)}</span>${
      choice.detail === undefined
        ? nothing
        : html`<span class="choice-detail">${spans(choice.detail)}</span>`
    }</gw-button
  >`;

/** The answers that sit on one row: every one but the lasting ones. */
export const permissionAnswers = (item: Held, host: PermissionHost) => {
  const groups = permissionGroups(
    item.choices.filter((choice) => !isLasting(choice.id)),
  );

  return html`${groups.allow.map((choice) =>
    choice.id === "allow-for"
      ? html`<gw-menu-button
          size="small"
          data-answer="allow-for"
          label=${choice.label.endsWith("…") ? choice.label : `${choice.label}…`}
          heading="Allow for"
          ?loading=${loading(choice, host)}
          ?disabled=${disabled(item, choice, host)}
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
      : button(item, choice, host),
  )}
  ${groups.other.map((choice) => button(item, choice, host))}
  ${groups.deny.map((choice) => deny(item, choice, host))}`;
};

/**
 * A card's lasting answers, each on its own line: those for this project and
 * this work, then, set apart, the widest, which the server puts below Deny.
 */
export const lastingAnswers = (item: Held, host: PermissionHost) => {
  const { near, wide } = lastingGroups(item);

  return html`${near.map((choice) => lasting(item, choice, host))}
  ${wide.length === 0 ? nothing : html`<gw-divider></gw-divider>`}
  ${wide.map((choice) => lasting(item, choice, host))}`;
};
