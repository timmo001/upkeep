/**
 * The menu of one thing waiting on the user: what its card and its row in the
 * Decisions list both offer, as one list with what choosing each does. Each
 * host says how an answer, a link and Send to Inbox go, so a choice from the
 * menu goes the same way as its button. An entry is here only where the card
 * can do it.
 */
import type { MenuItem } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import type { Choice, Held } from "@upkeep/api/held/Schema";
import type { CardAnswer } from "./card.ts";
import {
  asksQuestion,
  choicesOf,
  type Link,
  linksOf,
  permissionGroups,
  reviewOf,
  scopes,
} from "./view.ts";

export type HeldAction = MenuItem & { readonly run: () => void };

export interface HeldMenuHost {
  /** The coordinator's name, for a handover's chat. */
  readonly name: string;
  readonly sent: Held["sent"];
  readonly answer: (answer: CardAnswer) => void;
  readonly open: (link: Link) => void;
  readonly openChat: () => void;
  readonly preview: () => void;
}

const answersOf = (
  item: Held,
  host: HeldMenuHost,
): ReadonlyArray<HeldAction> => {
  const choose = (choice: Choice): HeldAction => {
    const action = {
      value: `answer:${choice.id}`,
      label: choice.label,
      run: () => host.answer({ choice: choice.id }),
    };

    return item.recommendation === choice.id
      ? { ...action, description: "Recommended" }
      : action;
  };

  if (item.kind !== "permission") return choicesOf(item).map(choose);

  const groups = permissionGroups(item.choices);

  // A group ends with a line of its own, so Deny right after one asks for none
  const afterGroup =
    groups.other.length === 0 && groups.allow.at(-1)?.id === "allow-for";

  return [
    ...groups.allow.flatMap((choice): ReadonlyArray<HeldAction> =>
      choice.id === "allow-for"
        ? scopes.map((scope) => ({
            value: `allow-for:${scope.id}`,
            label: scope.label,
            group: choice.label,
            run: () => host.answer({ choice: choice.id, scope: scope.id }),
          }))
        : [choose(choice)],
    ),
    ...groups.other.map(choose),
    ...groups.deny.map((choice) => ({
      ...choose(choice),
      separator: !afterGroup,
      danger: true,
    })),
  ];
};

/** The menu of a held item, or with none of a handover, which only opens its chat. */
export const heldActions = (
  item: Held | undefined,
  host: HeldMenuHost,
): ReadonlyArray<HeldAction> => {
  if (item === undefined)
    return [
      { value: "chat", label: `Open ${host.name}'s chat`, run: host.openChat },
    ];

  // A card with a question to type into draws no Review and no links
  const plain = item.choices.length === 0 && !asksQuestion(item);
  const review = item.choices.length > 0 || plain ? reviewOf(item) : undefined;

  const links = [
    ...(review === undefined ? [] : [review]),
    ...(plain ? linksOf(item.about) : []),
  ].map((link, at) => ({
    value: `open:${at}`,
    label: link.label,
    run: () => host.open(link),
  }));

  return [
    ...answersOf(item, host),
    ...links,
    host.sent === undefined
      ? { value: "send", label: "Send to Inbox", run: host.preview }
      : {
          value: "sent",
          label: `In the Inbox: ${host.sent.thread}`,
          disabled: true,
          run: () => {},
        },
    ...(item.choices.length === 0
      ? [
          {
            value: "dismiss",
            label: "Dismiss",
            separator: true,
            danger: true,
            run: () => host.answer({ dismiss: true }),
          },
        ]
      : []),
  ];
};
