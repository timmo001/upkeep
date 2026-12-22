/**
 * A review item's stored change, a pure module. Held keeps at most
 * `maxPatchBytes` of `git format-patch` text per item: a binary file, or one
 * that wouldn't fit, is replaced by its `diff --git` line and a note naming
 * its size, and the result is marked partial, so landing uses the kept
 * worktree instead of the stored patch.
 *
 * It also splits the patch into its files (`filesOf`), the one way anything
 * reads what a patch holds: the sheet draws a panel for each, and landing
 * counts them before it applies the patch, so what he sees and what lands
 * can't differ. A file whose header can't be read still gets a panel.
 */
import { maxPatchBytes } from "./Schema.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const bytesOf = (text: string) => encoder.encode(text).length;

/** Each commit's mail header and each file's diff start a segment. */
const boundary = /(?=^(?:diff --git |From [0-9a-f]{40} ))/m;

const isFile = (segment: string) => segment.startsWith("diff --git ");

const isBinary = (segment: string) =>
  /^(?:GIT binary patch|Binary files )/m.test(segment);

/** A file's `diff --git` line and why none of it follows, in place of its section; `filesOf` reads the reason back. */
export const leftOut = (header: string, why: string) =>
  `${header}\n# Upkeep kept none of this file: ${why}\n`;

const note = (segment: string, size: number, why: string) =>
  leftOut(segment.split("\n", 1)[0] ?? "", `${size} bytes, ${why}`);

/** The longest whole-character prefix of `text` that fits in `limit` bytes. */
const truncate = (text: string, limit: number) =>
  decoder.decode(encoder.encode(text).slice(0, Math.max(0, limit - 3)));

export interface CappedPatch {
  readonly patch: string;
  readonly partial: boolean;
}

export const capPatch = (
  patch: string,
  limit: number = maxPatchBytes,
): CappedPatch => {
  const segments = patch.split(boundary);

  let room =
    limit -
    segments.reduce(
      (total, segment) => (isFile(segment) ? total : total + bytesOf(segment)),
      0,
    );

  let partial = false;

  const kept = segments.map((segment) => {
    if (!isFile(segment)) return segment;

    const size = bytesOf(segment);

    if (isBinary(segment)) {
      partial = true;

      return note(segment, size, "binary");
    }

    if (size > room) {
      partial = true;

      return note(segment, size, `over the ${limit} byte cap`);
    }

    room -= size;

    return segment;
  });

  const capped = kept.join("");

  if (bytesOf(capped) <= limit) return { patch: capped, partial };

  return { patch: truncate(capped, limit), partial: true };
};

/** One file's panel: its path, the diff text for `gw-code`, and its counted lines. */
export interface FileChange {
  readonly path: string;
  /** Where the file is after the change, when its name could be read: `path` is `old → new` for a rename. */
  readonly to?: string;
  readonly patch: string;
  readonly added: number;
  readonly removed: number;
  /** Why the cap kept none of the file, when it didn't. */
  readonly note?: string;
  /** Set when the file's name couldn't be read: `path` is then its `diff --git` line as git wrote it. */
  readonly warning?: string;
}

const unreadable =
  "Upkeep couldn't read this file's name from the patch, so it's shown as git wrote it. It's part of the change, and landing it is refused until it can be read.";

const strict = new TextDecoder("utf-8", { fatal: true });

const quotedToken = /^"(?:[^"\\]|\\.)*"/s;

const quotedPiece = /\\(?:([0-7]{3})|([abfnrtv\\"]))|([^\\])/gsu;

const escaped = new Map([
  ["a", 7],
  ["b", 8],
  ["f", 12],
  ["n", 10],
  ["r", 13],
  ["t", 9],
  ["v", 11],
  ["\\", 92],
  ['"', 34],
]);

/** git's C-style quoted path, `"caf\303\251.txt"`, as text; undefined when it isn't one that reads as UTF-8. */
const unquote = (token: string) => {
  if (quotedToken.exec(token)?.[0] !== token) return undefined;

  const body = token.slice(1, -1);
  const bytes: Array<number> = [];
  let read = 0;

  for (const [piece, octal, named, plain] of body.matchAll(quotedPiece)) {
    read += piece.length;

    if (octal !== undefined) bytes.push(Number.parseInt(octal, 8) & 0xff);
    else if (named !== undefined) bytes.push(escaped.get(named) ?? 0);
    else bytes.push(...encoder.encode(plain ?? ""));
  }

  if (read !== body.length) return undefined;

  try {
    return strict.decode(Uint8Array.from(bytes));
  } catch {
    return undefined;
  }
};

const unquoted = (value: string) =>
  value.startsWith('"') ? unquote(value) : value;

const pair = (
  from: string | undefined,
  to: string | undefined,
): { from: string; to: string } | undefined =>
  from?.startsWith("a/") === true && to?.startsWith("b/") === true
    ? { from: from.slice(2), to: to.slice(2) }
    : undefined;

/** The two paths of a `diff --git` line, which is ambiguous for a name holding " b/" unless both are the same. */
const fromHeader = (line: string) => {
  const rest = line.slice("diff --git ".length);

  if (rest.startsWith('"')) {
    const first = quotedToken.exec(rest)?.[0] ?? "";

    return rest[first.length] === " "
      ? pair(unquote(first), unquoted(rest.slice(first.length + 1)))
      : undefined;
  }

  const middle = (rest.length - 1) / 2;

  if (Number.isInteger(middle) && rest.startsWith(" b/", middle)) {
    const from = rest.slice(0, middle);
    const to = rest.slice(middle + 1);

    if (from.slice(2) === to.slice(2)) return pair(from, to);
  }

  const quoted = rest.indexOf(' "b/');

  return quoted === -1
    ? undefined
    : pair(rest.slice(0, quoted), unquote(rest.slice(quoted + 1)));
};

const endOfExtended = /^(?:--- |\+\+\+ |@@ |GIT binary patch|Binary files )/;

/** The paths of a file's section: a rename or copy's own lines first, as they never need guessing, then its header. */
const pathsOf = (section: string) => {
  const lines = section.split("\n");
  const found = new Map<string, string>();

  for (const line of lines.slice(1)) {
    if (endOfExtended.test(line)) break;

    const match = /^(rename|copy) (from|to) (.*)$/.exec(line);

    if (match !== null) found.set(`${match[1]} ${match[2]}`, match[3] ?? "");
  }

  for (const kind of ["rename", "copy"]) {
    const from = found.get(`${kind} from`);
    const to = found.get(`${kind} to`);

    if (from === undefined || to === undefined) continue;

    const paths = { from: unquoted(from), to: unquoted(to) };

    if (paths.from !== undefined && paths.to !== undefined)
      return { from: paths.from, to: paths.to };
  }

  return fromHeader(lines[0] ?? "");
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

/** The text the cap leaves in place of a file it didn't keep. */
const keptNone = /^# Upkeep kept none of this file: (.*)$/m;

/** git's mail signature, which ends a commit's last file section. */
const signature = /\n-- \n[^\n]*\n?(?:\n)?$/;

/**
 * Splits `git format-patch --stdout` output into the files it changes, in the
 * order they first appear. The mail headers and signatures are dropped, and a
 * file that several commits touch is one entry holding each commit's section
 * of it, in order. Every `diff --git` section is a file: one whose name can't
 * be read is an entry of its own, titled with its header line and carrying a
 * warning, never left out.
 */
export const filesOf = (patch: string): ReadonlyArray<FileChange> => {
  const files = new Map<
    string,
    {
      text: Array<string>;
      added: number;
      removed: number;
      to: string | undefined;
      warning: string | undefined;
    }
  >();

  for (const segment of patch.split(boundary)) {
    if (!isFile(segment)) continue;

    // Only newlines: a trailing " " is the hunk's last, blank, context line
    const text = segment.replace(signature, "\n").replace(/\n+$/, "");
    const paths = pathsOf(text);

    const path =
      paths === undefined
        ? (text.split("\n", 1)[0] ?? "")
        : paths.from === paths.to
          ? paths.to
          : `${paths.from} \u2192 ${paths.to}`;

    const { added, removed } = countsOf(text);
    const known = files.get(path);

    if (known === undefined) {
      files.set(path, {
        text: [text],
        added,
        removed,
        to: paths?.to,
        warning: paths === undefined ? unreadable : undefined,
      });
    } else {
      known.text.push(text);
      known.added += added;
      known.removed += removed;
    }
  }

  return [...files].map(([path, file]): FileChange => {
    const joined = `${file.text.join("\n")}\n`;
    const note = keptNone.exec(joined)?.[1];

    return {
      path,
      patch: joined,
      added: file.added,
      removed: file.removed,
      ...(file.to !== undefined && { to: file.to }),
      ...(note !== undefined && { note }),
      ...(file.warning !== undefined && { warning: file.warning }),
    };
  });
};
