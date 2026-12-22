/**
 * A unified diff split into the files it changes, for `<upkeep-diff>`: each
 * file's name, counted lines and text, and whether its fold starts open. A
 * `git diff` or `git format-patch` is split by `filesOf`, the one reading of
 * a patch that landing uses too; a diff without `diff --git` headers (a
 * wiki page's change, or what an agent's edit tool kept) is split at its
 * `---` and `+++` pairs.
 */
import { filesOf } from "@upkeep/api/held/patch";

/** Files with more changed lines than this start folded. */
export const openUpTo = 150;

/** Files that are generated, which start folded however small. */
const generated =
  /(^|\/)(bun\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|.*\.lock|.*\.snap)$/;

/** One file of a diff, as its fold shows it before it's drawn. */
export interface Part {
  /** The path as the fold names it: a rename reads `old → new`. */
  readonly name: string;
  /** The file's path after the change, which is what a semantic diff is found by: a rename's new path, else `name`. */
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
  /** Whether its fold starts open. */
  readonly open: boolean;
  /** The text pierre draws, one or more `diff --git` sections of the one file. */
  readonly patch: string;
  /** Why none of the file was kept, when it wasn't. */
  readonly note?: string;
  /** What is wrong with how the file's name was read, when something is. */
  readonly warning?: string;
}

const isOpen = (name: string, changed: number) =>
  changed <= openUpTo && !generated.test(name);

/** The added and removed lines of a section, counted past its first hunk header. */
const counts = (lines: ReadonlyArray<string>) => {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;

  for (const line of lines) {
    if (line.startsWith("@@")) inHunk = true;
    else if (inHunk && line.startsWith("+")) additions += 1;
    else if (inHunk && line.startsWith("-")) deletions += 1;
  }

  return { additions, deletions };
};

/** A headerless diff's file name: its `+++` line, or its `---` line for a deleted file. */
const nameOf = (lines: ReadonlyArray<string>, fallback: string) => {
  const to = lines.find((line) => line.startsWith("+++ "))?.slice(4) ?? "";
  const from = lines.find((line) => line.startsWith("--- "))?.slice(4) ?? "";

  const name = (to === "/dev/null" || to === "" ? from : to)
    .replace(/\t.*$/, "")
    .replace(/^[ab]\//, "");

  return name === "" || name === "/dev/null" ? fallback : name;
};

/** Where each file of a headerless diff starts: a `---` line followed by a `+++` one, after the last file's first hunk. */
const sections = (lines: ReadonlyArray<string>) => {
  const sections: Array<Array<string>> = [[]];
  let hunks = false;

  lines.forEach((line, at) => {
    if (line.startsWith("@@")) hunks = true;

    const starts =
      line.startsWith("--- ") && lines[at + 1]?.startsWith("+++ ") === true;

    if (starts && hunks) {
      sections.push([]);
      hunks = false;
    }

    sections.at(-1)?.push(line);
  });

  return sections.filter((section) => section.some((line) => line !== ""));
};

/**
 * A `git format-patch` without its mail: each commit ends in a `-- ` line and
 * the git version, then the next commit's headers, message and diffstat run
 * on to its first `diff --git`. Left in, they would read as removed lines at
 * the end of the file's last hunk.
 */
export const withoutMail = (patch: string) =>
  patch
    .replace(
      /\n-- \n[^\n]*\n\n?From [0-9a-f]{40} [\s\S]*?(?=^diff --git )/gm,
      "\n",
    )
    .replace(/\n-- \n[^\n]*\n*$/, "\n");

/**
 * The files a diff changes, in the order they first appear. A diff with no
 * file header is named `fallback` when nothing in it says otherwise.
 */
export const partsOf = (
  patch: string,
  fallback = "the change",
): ReadonlyArray<Part> => {
  if (/^diff --git /m.test(patch))
    return filesOf(withoutMail(patch)).map((file): Part => ({
      name: file.path,
      path: file.to ?? file.path,
      additions: file.added,
      deletions: file.removed,
      open:
        file.note !== undefined ||
        file.warning !== undefined ||
        isOpen(file.path, file.added + file.removed),
      patch: file.patch,
      ...(file.note !== undefined && { note: file.note }),
      ...(file.warning !== undefined && { warning: file.warning }),
    }));

  return sections(patch.split("\n")).map((lines): Part => {
    const name = nameOf(lines, fallback);
    const { additions, deletions } = counts(lines);

    return {
      name,
      path: name,
      additions,
      deletions,
      open: isOpen(name, additions + deletions),
      patch: `${lines.join("\n").replace(/\n+$/, "")}\n`,
    };
  });
};
