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

/** The scope whose Inbox choice the text is, if it is one. */
export const scopeOfLabel = (text: string): PermissionScope | undefined => {
  const trimmed = text.trim();

  return PermissionScope.literals.find(
    (scope) => scopeLabels[scope] === trimmed,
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
