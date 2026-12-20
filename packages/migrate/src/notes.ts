/**
 * Where the old Upkeep's standing notes go in the wiki, as pure functions: each
 * note's coordinator page and `###` entry, the entry's text as a list, and
 * the escaping that keeps it clean under the vault's markdownlint (bare
 * `<word>` into a code span, bare URLs into autolinks). The decision they
 * follow is that notes live on their coordinator's page under
 * `## Standing notes`, one entry per repository, not on repository pages.
 */

/** The entry for notes that aren't about one repository, on General's page or Upkeep's own. */
export const coordination = "Coordination";

/** Splits text into its code spans (odd entries) and what's between them (even entries). */
const spans = (text: string) => text.split(/(`[^`\n]*`)/);

const bareUrls = (text: string) =>
  text.replaceAll(/(?<![<(\w])https?:\/\/[^\s<>`)\]]+/g, (url) => {
    const trailing = /[.,;:!?]+$/.exec(url)?.[0] ?? "";

    return `<${url.slice(0, url.length - trailing.length)}>${trailing}`;
  });

/** A run of tags, such as `<pkg>@<version>`, stays one code span; an autolink isn't a tag. */
const bareTags = (text: string) =>
  text.replaceAll(
    /(?:<\/?(?![A-Za-z][A-Za-z0-9+.-]*:)[A-Za-z][^<>\n]*>)(?:[^\s<>`]*<\/?(?![A-Za-z][A-Za-z0-9+.-]*:)[A-Za-z][^<>\n]*>)*/g,
    (tags) => `\`${tags}\``,
  );

/** The text with bare `<word>` and bare URLs made safe, code spans left alone. */
export const escapeNote = (text: string): string =>
  spans(text)
    .map((part, index) => (index % 2 === 1 ? part : bareTags(bareUrls(part))))
    .join("");

const capitalised = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);

/** One note as a list item; a note that runs over lines indents the rest under it. */
export const noteItem = (text: string): string =>
  `- ${escapeNote(capitalised(text.trim())).split(/\r?\n/).join("\n  ")}`;

/** A repository's entry: its notes, oldest first, as a list. */
export const noteList = (texts: ReadonlyArray<string>): string =>
  texts.map(noteItem).join("\n");

export interface Placed {
  /** The coordinator whose page it is: `coordinators/<coordinator>`. */
  readonly coordinator: string;
  /** The `###` entry: `owner/name`, or `Coordination`. */
  readonly heading: string;
}

/**
 * Where a note about `scope` goes. A repository's notes go on its owner's page
 * (`repoOwner`, from the routing) under its slug; `upkeep` is about Upkeep
 * itself and goes on its page under Coordination, and every other scope
 * (`coordinator`, `attention`) on General's.
 */
export const placeNote = (
  scope: string,
  repo: string | undefined,
  repoOwner: string,
): Placed =>
  repo !== undefined
    ? { coordinator: repoOwner, heading: repo }
    : scope === "upkeep"
      ? { coordinator: "upkeep", heading: coordination }
      : { coordinator: "general", heading: coordination };
