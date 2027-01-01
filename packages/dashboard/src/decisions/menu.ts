/**
 * The menu of one thing waiting on the user: what its card and its row in the
 * Decisions list both offer, as one list with what choosing each does. Each
 * host says how an answer, a link and Send to Inbox go, so a choice from the
 * menu goes the same way as its button. An entry is here only where the card
 * can do it.
 */
import type { MenuItem } from "@timmo001/groundwork-ui/gw-menu-button.ts";
import type { Choice, Held } from "@upkeep/api/held/Schema";
import type { Whoami } from "@upkeep/api/infra/Schema";
import {
  barredFrom,
  lastingGroups,
  lastingItems,
  withoutScript,
} from "./actions.ts";
import type { CardAnswer } from "./card.ts";
import {
  asksQuestion,
  choicesOf,
  isPullCall,
  type Link,
  linksOf,
  reviewOf,
  scopes,
} from "./view.ts";

export type HeldAction = MenuItem & { readonly run: () => void };

export interface HeldMenuHost {
  /** The coordinator's name, for a handover's chat. */
  readonly name: string;
  readonly sent: Held["sent"];
  /** Who is signed in, when known. */
  readonly me: Whoami | undefined;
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

  if (item.kind !== "permission" || isPullCall(item))
    return choicesOf(item).map(choose);

  const lasting = new Map(
    lastingItems(item, host.me).map((each) => [each.value, each]),
  );

  const { near, wide } = lastingGroups(item);

  const offered = withoutScript(item).choices;

  // The server's order, with a line before Deny. A menu opens with no script
  // in sight, so the script's answer is left to its card
  return offered.flatMap((choice, index): ReadonlyArray<HeldAction> => {
    if (choice.id === "allow-for")
      return scopes.map((scope) => ({
        value: `allow-for:${scope.id}`,
        label: scope.label,
        group: choice.label,
        run: () => host.answer({ choice: choice.id, scope: scope.id }),
      }));

    const action = choose(choice);
    const widened = lasting.get(choice.id);

    if (widened !== undefined) {
      const lastingAction = { ...action, ...widened, value: action.value };

      // Deny splits them in two, and the words over the first stand for both
      if (near.length === 0 || !wide.includes(choice)) return [lastingAction];

      const { group: _said, ...unheaded } = lastingAction;

      return [unheaded];
    }

    const barred = barredFrom(item, host.me, choice) && { disabled: true };

    return choice.id === "deny"
      ? [
          {
            ...action,
            ...barred,
            // A group ends with a line of its own, so Deny right after one asks for none
            separator: offered[index - 1]?.id !== "allow-for",
            danger: true,
          },
        ]
      : [{ ...action, ...barred }];
  });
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
    // The server posts a pull request's own Inbox message and refuses another
    ...(host.sent !== undefined
      ? [
          {
            value: "sent",
            label: "In the Inbox",
            disabled: true,
            separator: true,
            run: () => {},
          },
        ]
      : isPullCall(item)
        ? []
        : [
            {
              value: "send",
              label: "Send to Inbox",
              separator: true,
              run: host.preview,
            },
          ]),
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
