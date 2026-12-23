/**
 * How a permission's "Allow for" answer goes through the Inbox: a question
 * there is a list of choices with nowhere to pick a scope, so "Allow for"
 * is offered as one choice per scope, and a reply that picks one becomes the
 * `allow-for` answer with that scope.
 */
import {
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

  if (answer.choice === "allow-for" && answer.scope !== undefined)
    return scopeLabels[answer.scope];

  return (
    item.choices.find((choice) => choice.id === answer.choice)?.label ??
    answer.text ??
    answer.choice
  );
};

interface Reaching {
  readonly choice?: string | undefined;
  readonly scope?: PermissionScope | undefined;
}

/** A permission answer's reach, in the order of the Inbox's choices: once, always, these repos, all repos, globally. Deny, text and anything else reach nothing. */
const reach = (answer: Reaching) => {
  if (answer.choice === "allow-once") return 1;

  if (answer.choice === "allow-always") return 2;

  if (answer.choice === "allow-for")
    return (
      3 +
      Math.max(
        0,
        PermissionScope.literals.indexOf(answer.scope ?? "these-repos"),
      )
    );

  return 0;
};

/**
 * Whether a late answer is a standing rule to set up: an "always" or an
 * "Allow for" choice that is strictly wider than the one that stood. A choice
 * as wide or narrower is only late.
 */
export const isStanding = (late: Reaching, stood: Reaching) =>
  reach(late) >= 2 && reach(late) > reach(stood);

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
