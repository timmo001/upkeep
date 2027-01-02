/**
 * A permission's answers, on its card and on its row in the Decisions list.
 * The card offers every choice the server made, with its words: those that
 * allow as one list, with a button that sends the one picked, and Deny beside
 * it. Only a press answers, and nothing here picks a lasting answer.
 */
import "@timmo001/groundwork-ui/define/gw-button.ts";
import "@timmo001/groundwork-ui/define/gw-choice-group.ts";
import "@timmo001/groundwork-ui/define/gw-menu-button.ts";
import type { ChoiceItem } from "@timmo001/groundwork-ui/gw-choice-group.ts";
import type { MenuItem } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import { codeSpans } from "@upkeep/api/held/code-spans";
import {
  type Choice,
  type Held,
  isLasting,
  scriptChoice,
  replyFor,
} from "@upkeep/api/held/Schema";
import type { Whoami } from "@upkeep/api/infra/Schema";
import { Predicate, Struct } from "effect";
import { html, nothing, type TemplateResult } from "lit";
import { spans } from "../permission/details.ts";
import type { CardAnswer } from "./card.ts";
import { plainLabel, scopes } from "./view.ts";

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
 * the user has said is theirs. An older card's lasting answers are the ones
 * OpenCode is told to keep.
 */
export const barredFrom = (
  item: Held,
  me: Whoami | undefined,
  choice?: Choice,
) =>
  me !== undefined &&
  me.approves !== true &&
  (item.permission?.required === true ||
    isLasting(choice?.id) ||
    choice?.id === scriptChoice ||
    replyFor(choice?.id) === "always");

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

/** Why a lasting answer can't be picked, under it or over it in a menu. */
const lastingBarred = "This sign-in can't give a lasting answer.";

/** The lasting answers as menu items: the server's order and words, the widest apart. */
export const lastingItems = (
  item: Held,
  me: Whoami | undefined,
): ReadonlyArray<MenuItem> => {
  const { near, wide } = lastingGroups(item);

  return [...near, ...wide].map((choice) => {
    const barred = barredFrom(item, me, choice);

    return {
      value: choice.id,
      label: plainLabel(choice.label),
      ...(choice.detail !== undefined && {
        description: plainLabel(choice.detail),
      }),
      ...(barred && { disabled: true, group: lastingBarred }),
      ...(choice === wide[0] && { separator: true }),
    };
  });
};

const scoped = (item: Held, choice: Choice, host: PermissionHost) =>
  html`<gw-menu-button
    size="small"
    data-answer="allow-for"
    label=${choice.label.endsWith("…") ? choice.label : `${choice.label}…`}
    heading="Allow for"
    ?loading=${loading(choice, host)}
    ?disabled=${disabled(item, choice, host)}
    .items=${scopes.map((scope) => ({ value: scope.id, label: scope.label }))}
    @select=${(event: CustomEvent<{ value: string }>) => {
      const scope = scopes.find((each) => each.id === event.detail.value);

      if (scope !== undefined)
        host.answer({ choice: choice.id, scope: scope.id });
    }}
  ></gw-menu-button>`;

/**
 * The answers that sit on one row: every one but the lasting ones and the
 * script's, in the server's order. `before` goes before Deny.
 */
export const permissionAnswers = (
  item: Held,
  host: PermissionHost,
  before: TemplateResult | typeof nothing = nothing,
) =>
  item.choices
    .filter((choice) => !isLasting(choice.id) && choice.id !== scriptChoice)
    .map((choice) => {
      if (choice.id === "deny")
        return html`${before} ${deny(item, choice, host)}`;

      return choice.id === "allow-for"
        ? scoped(item, choice, host)
        : button(item, choice, host);
    });

/** Where the script can't be read first, its answer isn't offered. */
export const withoutScript = (item: Held): Held =>
  Struct.assign(item, {
    choices: item.choices.filter((choice) => choice.id !== scriptChoice),
  });

/** Whether a lasting choice ends by itself, with its agent or its work. */
const ends = (choice: Choice) =>
  choice.id === "allow-agent" || choice.id === "allow-until-done";

/** What a row's menu of lasting answers is called, by what it holds. */
const menuLabel = (item: Held) => {
  const held = item.choices.filter((choice) => isLasting(choice.id));

  if (!held.some(ends)) return "Always allow…";

  return held.every(ends) ? "Allow for…" : "Allow always or for…";
};

/** A row has no room for the lasting answers' words, so one menu holds them. */
export const rowAnswers = (item: Held, host: PermissionHost) =>
  permissionAnswers(
    item,
    host,
    hasLasting(item)
      ? html`<gw-menu-button
          size="small"
          data-answer="always"
          label=${menuLabel(item)}
          ?loading=${host.busy && isLasting(host.pressed)}
          ?disabled=${host.busy && !isLasting(host.pressed)}
          .items=${lastingItems(item, host.me)}
          @select=${(event: CustomEvent<{ value: string }>) =>
            host.answer({ choice: event.detail.value })}
        ></gw-menu-button>`
      : nothing,
  );

/** Words as gw-choice-group takes them from its next release: plain, or parts with code among them. */
type Words = string | ReadonlyArray<string | { readonly code: string }>;

/** One answer that allows, as the card's list shows it and its button sends it. */
export interface Allowance {
  readonly value: string;
  readonly label: Words;
  readonly description?: Words;
  readonly disabled?: boolean;
  readonly reason?: Words;
  /** A line above it, where the answers that reach further start. */
  readonly separator?: boolean;
  readonly answer: CardAnswer;
  /** The button's words while this is picked: the kind of answer. */
  readonly kind: string;
}

const parts = (text: string): Words => {
  const found = [...text.matchAll(codeSpans)];

  if (found.length === 0) return text;

  let read = 0;

  return [
    ...found.flatMap((match) => {
      const ticks = match[1]?.length ?? 0;
      const before = text.slice(read, match.index);

      read = match.index + match[0].length;

      return [before, { code: match[0].slice(ticks, -ticks).trim() }];
    }),
    text.slice(read),
  ];
};

const plain = (words: Words) =>
  Predicate.isString(words)
    ? words
    : words
        .map((part) => (Predicate.isString(part) ? part : part.code))
        .join("");

/** The list's choices while gw-choice-group takes only strings, which also draws no `separator`. */
export const allowanceOptions = (
  allowances: ReadonlyArray<Allowance>,
): ReadonlyArray<ChoiceItem> =>
  allowances.map(
    ({ value, label, description, disabled, reason, separator }) => {
      const choice = {
        value,
        label: plain(label),
        ...(disabled === true && { disabled }),
        ...(separator === true && { separator }),
      };

      return Object.assign(
        choice,
        description === undefined ? {} : { description: plain(description) },
        reason === undefined ? {} : { reason: plain(reason) },
      );
    },
  );

const kindOf = (choice: string) => {
  if (choice === "allow-once") return "Allow once";

  if (choice === "allow-agent" || choice === scriptChoice)
    return "Allow until it ends";

  if (choice === "allow-until-done") return "Allow until done";

  return "Always allow";
};

const barredReason = (item: Held, choice: Choice) => {
  if (item.permission?.required === true)
    return "This sign-in can't answer this one.";

  return choice.id === scriptChoice
    ? "This sign-in can't allow a tool for the rest of a script."
    : lastingBarred;
};

/** An older card's "Allow for", which the list holds once for each scope. */
const scopeWords = {
  "these-repos": "Allow for these repositories",
  "all-repos": "Allow for all repositories",
  globally: "Allow everywhere",
} as const;

/** Every answer that allows: once, the rest of a script, then the lasting ones, the widest last. */
export const allowances = (
  item: Held,
  me: Whoami | undefined,
): ReadonlyArray<Allowance> => {
  const { near, wide } = lastingGroups(item);
  const script = item.choices.filter((choice) => choice.id === scriptChoice);

  const rest = item.choices.filter(
    (choice) =>
      choice.id !== "deny" &&
      choice.id !== scriptChoice &&
      !isLasting(choice.id),
  );

  return [
    ...rest.slice(0, 1),
    ...script,
    ...rest.slice(1),
    ...near,
    ...wide,
  ].flatMap((choice) => {
    const barred = barredFrom(item, me, choice);

    const shared = {
      value: choice.id,
      label: parts(choice.label),
      ...(choice.detail !== undefined && {
        description: parts(choice.detail.split("\n")[0] ?? ""),
      }),
      ...(barred && { disabled: true, reason: barredReason(item, choice) }),
      ...(choice === wide[0] && { separator: true }),
      answer: { choice: choice.id },
      kind: kindOf(choice.id),
    };

    return choice.id === "allow-for"
      ? scopes.map((scope) => ({
          ...shared,
          value: `${choice.id}:${scope.id}`,
          label: scopeWords[scope.id],
          answer: { choice: choice.id, scope: scope.id },
        }))
      : [shared];
  });
};

/**
 * A detail's lines after its first, which are too long to sit in a choice:
 * said below them all, and once where two choices say the same.
 */
export const afterwards = (item: Held) =>
  [
    ...new Set(
      item.choices.flatMap(
        (choice) => choice.detail?.split("\n").slice(1) ?? [],
      ),
    ),
  ].map((line) => html`<p class="scope">${spans(line)}</p>`);

/** The button that sends the answer picked in the list, and Deny beside it. */
export const pickedAnswers = (
  item: Held,
  picked: Allowance,
  host: PermissionHost,
) => {
  const sending = host.busy && host.pressed === picked.answer.choice;

  return html`<gw-button
      size="small"
      appearance="filled"
      variant="neutral"
      data-allow=${picked.value}
      ?loading=${sending}
      ?disabled=${picked.disabled === true || (host.busy && !sending)}
      @click=${() => host.answer(picked.answer)}
      >${picked.kind}</gw-button
    >
    ${item.choices
      .filter((choice) => choice.id === "deny")
      .map((choice) => deny(item, choice, host))}`;
};
