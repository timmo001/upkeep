/**
 * How a permission's "Allow for" answer goes through the Inbox: a question
 * there is a list of choices with nowhere to pick a scope, so "Allow for"
 * is offered as one choice per scope, and a reply that picks one becomes the
 * `allow-for` answer with that scope.
 */
import {
  coveredByScript,
  isLasting,
  isScriptStanding,
  PermissionScope,
  type Choice,
  type Held,
} from "@upkeep/api/held/Schema";

export const scopeLabels: Readonly<Record<PermissionScope, string>> = {
  "these-repos": "Allow for these repositories",
  "all-repos": "Allow for all repositories",
  globally: "Allow everywhere",
};

/** The words a card still open from before may carry. */
const oldScopeLabels: Readonly<Record<PermissionScope, string>> = {
  "these-repos": "Allow for these repos",
  "all-repos": "Allow for all repos",
  globally: "Allow for globally",
};

/** What an answered permission was answered with, in the words of its Inbox card. */
export const answerLabel = (item: Held) => {
  const answer = item.answer;

  if (answer === undefined) return undefined;

  if (answer.standing !== undefined)
    return isScriptStanding(answer.standing)
      ? coveredByScript
      : "Allowed by your lasting answer";

  if (answer.choice === "allow-for" && answer.scope !== undefined)
    return scopeLabels[answer.scope];

  return (
    item.choices.find((choice) => choice.id === pickOf(answer))?.label ??
    answer.text ??
    answer.choice
  );
};

interface Reaching {
  readonly choice?: string | undefined;
  readonly picked?: string | undefined;
  readonly scope?: PermissionScope | undefined;
}

/** A permission answer's choice as it was picked, whatever OpenCode was told. */
const pickOf = (answer: Reaching) => answer.picked ?? answer.choice;

/** The answers from narrowest to widest; `allow-always` is a card's from before. */
const widths = [
  "allow-once",
  "allow-always",
  "allow-folder",
  "allow-exact",
  "allow-agent",
  "allow-until-done",
  "allow-project",
  "allow-work",
  "allow-owner",
  "allow-everywhere",
];

/** A permission answer's reach. Deny, text and anything else reach nothing. */
const reach = (answer: Reaching) => {
  const pick = pickOf(answer);

  // `allow-for`'s scopes stand beside work, owner and everywhere
  if (pick === "allow-for")
    return (
      widths.indexOf("allow-work") +
      1 +
      Math.max(
        0,
        PermissionScope.literals.indexOf(answer.scope ?? "these-repos"),
      )
    );

  return widths.indexOf(pick ?? "") + 1;
};

/**
 * Whether a late answer is still to be acted on: a lasting one or an "Allow
 * for" that is strictly wider than the one that stood. A choice as wide or
 * narrower is only late, and so is anything after a Deny.
 */
export const isStanding = (late: Reaching, stood: Reaching) =>
  pickOf(stood) !== "deny" &&
  (pickOf(late) === "allow-for" || isLasting(pickOf(late))) &&
  reach(late) > reach(stood);

/** The scope whose Inbox choice the text is, if it is one. */
export const scopeOfLabel = (text: string): PermissionScope | undefined => {
  const trimmed = text.trim();

  return PermissionScope.literals.find(
    (scope) =>
      scopeLabels[scope] === trimmed || oldScopeLabels[scope] === trimmed,
  );
};

/** A permission's choices for the Inbox: `allow-for` once for each scope. */
export const inboxChoices = (
  choices: ReadonlyArray<Choice>,
): ReadonlyArray<Choice> =>
  choices.flatMap((choice) =>
    choice.id === "allow-for"
      ? PermissionScope.literals.map((scope): Choice => ({
          id: choice.id,
          label: scopeLabels[scope],
          ...(choice.detail !== undefined && { detail: choice.detail }),
        }))
      : [choice],
  );
