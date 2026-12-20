/**
 * What a coordinator's page says to remember about a repository, a pure
 * module: the `### <owner/name>` entry and the `### Coordination` entry under
 * the page's `## Standing notes`, so a heal investigator or a Shepherd fix
 * starts from them rather than finding out again. Cut at a limit so one long
 * page can't crowd the prompt out; with no section or no entry it's empty.
 */
export const standingLimit = 6000;

const section = (markdown: string, heading: string) => {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.trim() === heading);

  if (start === -1) return [];

  const end = lines.findIndex(
    (line, index) => index > start && line.startsWith("## "),
  );

  return lines.slice(start + 1, end === -1 ? undefined : end);
};

/** The entries of a section, by the text of their `###` heading. */
const entries = (lines: ReadonlyArray<string>) => {
  const found = new Map<string, Array<string>>();
  let open: Array<string> | undefined;

  for (const line of lines) {
    const heading = /^### (.+?)\s*$/.exec(line);

    if (heading?.[1] !== undefined) {
      open = [];
      found.set(heading[1], open);
    } else open?.push(line);
  }

  return found;
};

/** The entries for `repo` and for coordination, each under its heading, or "" when the page has neither. */
export const standingNotes = (markdown: string, repo: string | undefined) => {
  const all = entries(section(markdown, "## Standing notes"));

  const text = [repo, "Coordination"]
    .flatMap((name) => {
      const body = name === undefined ? undefined : all.get(name);

      return name === undefined || body === undefined
        ? []
        : [`### ${name}\n${body.join("\n").trim()}`];
    })
    .join("\n\n")
    .trim();

  return text.length > standingLimit
    ? `${text.slice(0, standingLimit).trimEnd()}\n(cut: the rest is on the page)`
    : text;
};
