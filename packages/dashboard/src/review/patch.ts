/**
 * Splitting a review's stored change into its files, a pure module. The
 * patch is `git format-patch --stdout` output: a mail header per commit, then
 * a `diff --git` section per file, then git's signature. The sheet draws one
 * folded panel per file, so the mail headers and signatures are dropped and a
 * file that several commits touch is one panel holding each commit's section
 * of it, in order. A file the server's cap left out (binary, or over the
 * cap) has only its `diff --git` line and a note, which the panel shows as
 * text.
 */

/** One file's panel: its path, the diff text for `gw-code`, and its counted lines. */
export interface FileChange {
  readonly path: string;
  readonly patch: string;
  readonly added: number;
  readonly removed: number;
  /** Why the server kept none of the file, when it didn't. */
  readonly note?: string;
}

/** Each file's section and each commit's mail header start a segment. */
const boundary = /(?=^(?:diff --git |From [0-9a-f]{40} ))/m;

const header = /^diff --git a\/(.+?) b\/(.+)$/;

/** The text the server's cap leaves in place of a file it didn't keep. */
const kept = /^# Upkeep kept none of this file: (.*)$/m;

/** git's mail signature, which ends a commit's last file section. */
const signature = /\n-- \n[^\n]*\n?(?:\n)?$/;

const pathOf = (section: string) => {
  const match = header.exec(section.split("\n", 1)[0] ?? "");

  if (match === null) return undefined;

  const [, before = "", after = ""] = match;

  return before === after ? after : `${before} \u2192 ${after}`;
};

/** The added and removed lines of a section, counted past its first hunk header only. */
const countsOf = (section: string) => {
  let added = 0;
  let removed = 0;
  let inHunk = false;

  for (const line of section.split("\n")) {
    if (line.startsWith("@@")) {
      inHunk = true;
    } else if (inHunk) {
      if (line.startsWith("+")) added += 1;
      else if (line.startsWith("-")) removed += 1;
    }
  }

  return { added, removed };
};

export const filesOf = (patch: string): ReadonlyArray<FileChange> => {
  const files = new Map<
    string,
    { text: Array<string>; added: number; removed: number }
  >();

  for (const segment of patch.split(boundary)) {
    const path = pathOf(segment);

    if (path === undefined) continue;

    const text = segment.replace(signature, "\n").trimEnd();
    const { added, removed } = countsOf(text);
    const known = files.get(path);

    if (known === undefined) {
      files.set(path, { text: [text], added, removed });
    } else {
      known.text.push(text);
      known.added += added;
      known.removed += removed;
    }
  }

  return [...files].map(([path, file]): FileChange => {
    const joined = `${file.text.join("\n")}\n`;
    const note = kept.exec(joined)?.[1];

    return {
      path,
      patch: joined,
      added: file.added,
      removed: file.removed,
      ...(note !== undefined && { note }),
    };
  });
};

/** Lock and generated files start closed, as do the big ones: a change of a few lines starts open. */
export const startsOpen = (file: FileChange, index: number) =>
  index < 5 &&
  file.note === undefined &&
  file.added + file.removed <= 150 &&
  !/(?:^|\/)(?:bun\.lock|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|mise\.lock|[^/]+\.lock)$/.test(
    file.path,
  );
