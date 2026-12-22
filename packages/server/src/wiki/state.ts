/**
 * What a coordinator's state page has to be before the wiki saves it at once,
 * as pure functions so `Wiki.saveState` and the tests read it one way: every
 * required `##` section, and no design decision (those go through
 * `wiki.propose`, which says whose each is and holds what would overturn one
 * of the user's). The page the wiki writes is the text under a title, unless
 * the text brings its own.
 */
import { stateSections } from "@upkeep/api/wiki/Schema";
import { headingsOf, linesOf } from "@upkeep/api/wiki/sections";
import { decisionsOf } from "./parse.ts";

/** Why the text can't be a state page, one reason a line. */
export const stateProblems = (text: string): ReadonlyArray<string> => {
  const present = new Set(
    headingsOf(linesOf(text))
      .filter((heading) => heading.level === 2)
      .map((heading) => heading.text.trim().toLowerCase()),
  );

  return [
    ...stateSections
      .filter((section) => !present.has(section.toLowerCase()))
      .map((section) => `Missing section: ## ${section}`),
    ...decisionsOf(text).map(
      (decision) =>
        `A state page holds no design decisions (${decision.heading}): propose them with wiki.propose`,
    ),
  ];
};

const startsWithTitle = (text: string) => /^#[ \t]+\S/.test(text.trimStart());

/** The page: the text under the coordinator's title, ending in one newline. */
export const stateMarkdown = (name: string, text: string) => {
  const body = text.trim();

  return `${startsWithTitle(body) ? body : `# ${name} state\n\n${body}`}\n`;
};
