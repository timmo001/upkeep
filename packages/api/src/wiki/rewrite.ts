/**
 * Rewriting a wiki page to say what's true now. A change replaces its entry
 * (a `###` section) or, with no heading, the page's body after its title; it
 * never stacks history, which is git's. Everything else in the page stays
 * byte for byte, and applying the same text twice gives the same page.
 *
 * An entry the page doesn't have yet goes at the end of the `##` section the
 * change names, before the next `##`, so a decision lands under `Decisions` and
 * not under whatever the page happens to end with (`Recently`). The end of the
 * page is only for a section the page doesn't have.
 */
import { named } from "./landing.ts";
import { frontMatterEnd, headingsOf, linesOf, sectionEnd } from "./sections.ts";

/** The text without leading blank lines or trailing space. */
const clean = (text: string) => text.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();

/** What a change says about where its entry goes. */
export interface Placed {
  readonly kind: string;
  readonly section?: string | null | undefined;
}

/**
 * The `##` section a new entry goes in: the one the change names, or for a
 * decision the page's `Decisions` section, which a page without one ignores.
 */
export const sectionOf = (change: Placed) =>
  change.section ?? (change.kind === "decision" ? "Decisions" : undefined);

/**
 * Why a change means one entry but, with no heading, would replace its whole
 * page, and what to pass instead; `undefined` when it wouldn't. `rewrite`
 * ignores the section without a heading, so only a fix with neither means the
 * whole page, and a new page is one.
 */
export const headingProblem = (
  change: Placed & { readonly heading?: string | null | undefined },
) => {
  if (change.kind === "new-page" || (change.heading ?? undefined) !== undefined)
    return undefined;

  if (change.kind === "decision")
    return "A decision with no heading would replace the whole page: pass heading, the name of the `###` entry it writes (section is the `##` it goes in when it's new, `Decisions` unless you say). To rewrite the whole page, propose a fix with neither heading nor section.";

  return (change.section ?? undefined) === undefined
    ? undefined
    : "A fix with a section but no heading would replace the whole page: pass heading, the name of the `###` entry it writes in that section, or leave section out too when the text is the whole page.";
};

/** The page with `text` as its `### <heading>` entry, or as its body when there's no heading. */
export const rewrite = (
  markdown: string,
  heading: string | undefined,
  text: string,
  section?: string,
): string => {
  const body = clean(text);
  const lines = linesOf(markdown);

  if (heading === undefined) {
    const title = headingsOf(lines).find((found) => found.level === 1);
    const end = frontMatterEnd(lines);

    const prefix = (
      title === undefined
        ? lines.slice(0, end + 1)
        : lines.slice(0, title.line + 1)
    ).join("\n");

    if (prefix === "") return body === "" ? "" : `${body}\n`;

    return body === "" ? `${prefix}\n` : `${prefix}\n\n${body}\n`;
  }

  const name = named(heading);
  const headings = headingsOf(lines);

  const index = headings.findIndex(
    (found) => found.level === 3 && found.text === name,
  );

  const entry = headings[index];

  const written = [
    `### ${name}`,
    ...(body === "" ? [] : ["", ...body.split("\n")]),
    "",
  ];

  if (entry === undefined) {
    const parent = headings.findIndex(
      (found) =>
        found.level === 2 &&
        section !== undefined &&
        found.text === named(section),
    );

    const owner = headings[parent];

    if (owner !== undefined) {
      const end = sectionEnd(headings, parent, lines.length);
      let last = end - 1;

      while (last > owner.line && (lines[last] ?? "").trim() === "") last--;

      return [
        ...lines.slice(0, last + 1),
        "",
        ...written,
        ...lines.slice(end),
      ].join("\n");
    }

    const separated = markdown === "" || markdown.endsWith("\n\n");
    const ended = markdown === "" || markdown.endsWith("\n");

    return `${markdown}${ended ? "" : "\n"}${separated ? "" : "\n"}${written.join("\n")}`;
  }

  return [
    ...lines.slice(0, entry.line),
    ...written,
    ...lines.slice(sectionEnd(headings, index, lines.length)),
  ].join("\n");
};
