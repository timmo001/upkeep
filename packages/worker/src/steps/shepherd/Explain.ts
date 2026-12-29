/**
 * A held fix explained for its review, a pure module. The fixing agent sends
 * chapters and line notes in a `guide` block of its own; Upkeep checks every
 * file and line of it against the real diff, adds who asked, a short quote
 * and the link, and writes the Inbox message. Whatever the agent sends, the
 * result places each changed file once and each note inside a hunk: a note
 * that doesn't fit moves to its file's or chapter's text, and with no usable
 * block the notes come from the review threads' own files and lines.
 */
import { filesOf } from "@upkeep/api/held/patch";
import {
  sourceLinkWords,
  type ReviewExplanation,
  type ReviewNote,
  type ReviewSource,
} from "@upkeep/api/held/Schema";
import type { ShepherdSetting } from "@upkeep/api/github/Schema";
import { Option, Schema, Struct } from "effect";
import { countsSummary, noteMarkdown } from "../../door/Guide.ts";
import {
  clip,
  code,
  link,
  literal,
  oneLine,
  prose,
} from "../../door/Markdown.ts";
import { displayName, partsOf, type Noticed } from "./PullRequests.ts";
import * as Talk from "./Talk.ts";

/** What a fix the user sent back with no note is given as its item. */
export const noNote =
  "Sent back with no note: look at the fix again and improve it";

const maxQuote = 160;
const maxText = 600;
const maxTitle = 100;

/** A comment's own words in short: without its code, pictures, HTML and the lines it quotes back. */
export const quoteOf = (body: string) => {
  const said = body
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/(```|~~~)[\s\S]*?(\1|$)/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    // Code keeps its angle brackets: only what's outside it can be HTML
    .replace(/(`[^`\n]*`)|<\/?[a-zA-Z][^>]*>/g, (_, span) => span ?? " ")
    .replace(/^\s*>.*$/gm, " ")
    .replace(/\s+/g, " ")
    .trim();

  return said === "" ? undefined : clip(said, maxQuote);
};

/** An event as the item the agent is given, with what its explanation says of it. */
export const itemOf = (event: Noticed): Talk.Item => {
  const asked = event.asked;
  const url = asked?.url ?? event.url ?? undefined;

  const quote =
    event.kind === "check"
      ? clip(oneLine(event.title).replace(/ failed$/, ""), maxQuote)
      : event.kind === "conflict" || event.title === noNote
        ? undefined
        : quoteOf(asked?.body ?? event.title);

  const login = asked?.author ?? event.author;

  const by =
    event.kind === "feedback" || asked?.mine === true
      ? "You"
      : login === null
        ? undefined
        : displayName(login);

  return {
    key: event.key,
    title: event.title,
    author: event.author,
    ...(by !== undefined && { by }),
    ...(quote !== undefined && { quote }),
    ...(url !== undefined && { url }),
    ...(event.path !== undefined && { path: event.path }),
    ...(event.line !== undefined && { line: event.line }),
  };
};

const Block = Schema.Struct({
  chapters: Schema.optionalKey(Schema.Array(Schema.Json)),
  unchanged: Schema.optionalKey(Schema.Array(Schema.Json)),
});

const Chapter = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  overview: Schema.optionalKey(Schema.String),
  files: Schema.optionalKey(Schema.Array(Schema.Json)),
});

const File = Schema.Struct({
  file: Schema.String,
  summary: Schema.optionalKey(Schema.String),
  notes: Schema.optionalKey(Schema.Array(Schema.Json)),
});

const Note = Schema.Struct({
  lineStart: Schema.optionalKey(Schema.Number),
  lineEnd: Schema.optionalKey(Schema.Number),
  side: Schema.optionalKey(Schema.String),
  item: Schema.optionalKey(
    Schema.Union([Schema.Number, Schema.Array(Schema.Number)]),
  ),
  text: Schema.optionalKey(Schema.String),
});

const Unchanged = Schema.Struct({
  item: Schema.Number,
  why: Schema.String,
});

const decodeBlock = Schema.decodeUnknownOption(Schema.fromJsonString(Block));
const decodeChapter = Schema.decodeUnknownOption(Chapter);
const decodeFile = Schema.decodeUnknownOption(File);
const decodeNote = Schema.decodeUnknownOption(Note);
const decodeUnchanged = Schema.decodeUnknownOption(Unchanged);

/** The entries of a list that read, so one malformed entry loses only itself. */
const each = <A>(
  values: ReadonlyArray<Schema.Json> | undefined,
  decode: (value: Schema.Json) => Option.Option<A>,
) => (values ?? []).flatMap((value) => Option.toArray(decode(value)));

/** The agent's last closed `guide` block, when it holds JSON of the shape asked for. */
export const blockOf = (said: string) => {
  let last: string | undefined;
  let open: Array<string> | undefined;

  for (const line of said.split(/\r?\n/)) {
    if (open === undefined) {
      if (/^\s*```guide\s*$/.test(line)) open = [];
    } else if (/^\s*```\s*$/.test(line)) {
      last = open.join("\n");
      open = undefined;
    } else open.push(line);
  }

  return last === undefined
    ? undefined
    : Option.getOrUndefined(decodeBlock(last));
};

/** The lines of one side of a diff file, by their numbers there. */
interface Hunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  /** The added lines, with the line of the old file each sits before. */
  readonly added: ReadonlyArray<{
    readonly line: number;
    readonly old: number;
  }>;
  readonly removed: ReadonlyArray<number>;
}

export const hunksOf = (patch: string): ReadonlyArray<Hunk> => {
  const hunks: Array<{
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    added: Array<{ line: number; old: number }>;
    removed: Array<number>;
  }> = [];

  let oldAt = 0;
  let newAt = 0;

  for (const line of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);

    if (header !== null) {
      oldAt = Number(header[1]);
      newAt = Number(header[3]);
      hunks.push({
        oldStart: oldAt,
        oldLines: Number(header[2] ?? 1),
        newStart: newAt,
        newLines: Number(header[4] ?? 1),
        added: [],
        removed: [],
      });

      continue;
    }

    const hunk = hunks.at(-1);

    if (hunk === undefined) continue;

    if (line.startsWith("+")) {
      hunk.added.push({ line: newAt, old: oldAt });
      newAt += 1;
    } else if (line.startsWith("-")) {
      hunk.removed.push(oldAt);
      oldAt += 1;
    } else if (line.startsWith(" ")) {
      oldAt += 1;
      newAt += 1;
    }
  }

  return hunks;
};

/** Whether a note on these lines sits inside one hunk. */
export const inHunk = (
  hunks: ReadonlyArray<Hunk>,
  side: "new" | "old",
  from: number,
  to: number,
) =>
  Number.isInteger(from) &&
  Number.isInteger(to) &&
  from >= 1 &&
  to >= from &&
  hunks.some((hunk) => {
    const start = side === "new" ? hunk.newStart : hunk.oldStart;
    const count = side === "new" ? hunk.newLines : hunk.oldLines;

    return count > 0 && from >= start && to <= start + count - 1;
  });

/** The changed lines nearest a line of the old file: where a comment on it is answered, as far as the diff says. */
const nearest = (hunks: ReadonlyArray<Hunk>, line: number | undefined) => {
  const distance = (hunk: Hunk) => {
    if (line === undefined) return 0;

    const end = hunk.oldStart + Math.max(1, hunk.oldLines) - 1;

    return line < hunk.oldStart
      ? hunk.oldStart - line
      : Math.max(0, line - end);
  };

  const hunk = [...hunks].sort((a, b) => distance(a) - distance(b))[0];

  if (hunk === undefined) return undefined;

  const target = line ?? hunk.oldStart;

  const closest = <A>(values: ReadonlyArray<A>, at: (value: A) => number) =>
    [...values].sort(
      (a, b) => Math.abs(at(a) - target) - Math.abs(at(b) - target),
    )[0];

  const added = closest(hunk.added, (one) => one.old);

  if (added !== undefined) {
    const lines = new Set(hunk.added.map((one) => one.line));
    let from = added.line;
    let to = added.line;

    while (lines.has(from - 1)) from -= 1;

    while (lines.has(to + 1)) to += 1;

    return { side: "new" as const, lineStart: from, lineEnd: to };
  }

  const removed = closest(hunk.removed, (one) => one);

  return removed === undefined
    ? undefined
    : { side: "old" as const, lineStart: removed, lineEnd: removed };
};

const words = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];

const word = (count: number) => words[count] ?? String(count);

const some = (count: number, one: string, many: string) =>
  count === 1 ? `a ${one}` : `${word(count)} ${many}`;

const counted = (count: number, one: string) =>
  `${count} ${count === 1 ? one : `${one}s`}`;

const possessive = (name: string) =>
  name === "You" ? "your" : name.endsWith("s") ? `${name}'` : `${name}'s`;

const joined = (parts: ReadonlyArray<string>) =>
  parts.length < 3
    ? parts.join(" and ")
    : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

const kindOf = (item: Talk.Item) => partsOf(item.key)?.kind ?? "comment";

const whatOf = {
  thread: "comment",
  comment: "comment",
  review: "review",
  check: "failed check",
  conflict: "conflict",
  feedback: "feedback",
} as const satisfies Record<string, ReviewSource["what"]>;

const sourceOf = (item: Talk.Item): ReviewSource => ({
  author: item.by ?? item.author ?? "Someone",
  what: whatOf[kindOf(item)],
  ...(item.quote !== undefined && { quote: item.quote }),
  ...(item.url !== undefined && { url: item.url }),
});

/** What the fix answers, such as "wendevlin's five comments and a failed check", with names or without. */
const asked = (items: ReadonlyArray<Talk.Item>, names: boolean) => {
  const written = items.filter((item) =>
    ["thread", "comment", "review"].includes(kindOf(item)),
  );

  const authors = [...new Set(written.map((item) => sourceOf(item).author))];
  const checks = items.filter((item) => kindOf(item) === "check").length;
  const conflict = items.some((item) => kindOf(item) === "conflict");

  const comments =
    names && authors.length === 1
      ? `${possessive(authors[0] ?? "")} ${written.length === 1 ? "comment" : `${word(written.length)} comments`}`
      : some(written.length, "comment", "comments");

  const parts = [
    ...(written.length === 0 ? [] : [comments]),
    ...(checks === 0 ? [] : [some(checks, "failed check", "failed checks")]),
    ...(conflict ? ["a conflict"] : []),
  ];

  if (parts.length > 0) return joined(parts);

  // With nothing raised, only a restack brought the agent in
  return items.length === 0 ? "the restacked stack" : "your notes";
};

const afterFeedback = (items: ReadonlyArray<Talk.Item>) =>
  items.some((item) => kindOf(item) === "feedback") &&
  items.some((item) => kindOf(item) !== "feedback")
    ? ", after your feedback"
    : "";

/** The review's title in plain words, never cut inside one. */
export const titleOf = (
  repo: string,
  number: number,
  items: ReadonlyArray<Talk.Item>,
) => {
  const fixes = items.length === 1 ? "Fix" : "Fixes";

  const titles = [true, false].map(
    (names) =>
      `${fixes} for ${asked(items, names)} on ${repo}#${number}${afterFeedback(items)}`,
  );

  return (
    titles.find((title) => title.length <= maxTitle) ??
    `${fixes} on ${repo}#${number}`
  );
};

const rowWords: ReadonlyMap<string, string> = new Map(
  Object.entries({
    "Check fixed in tests or fixtures only":
      "it only changes tests or fixtures",
    "Base branch merge, lockfile": "it merges the base branch",
    "Small docs, strings, skill text": "it changes docs or text",
    "Conflict only in lockfiles, generated files or untouched lines":
      "it resolves a conflict",
    "Small fix for a Copilot comment": "it fixes a Copilot comment",
    "Turning down a Copilot comment": "it turns down a Copilot comment",
    "Check fix in real code, behaviour unchanged":
      "it fixes a check in real code",
    "Check fix that changes behaviour":
      "fixing the check changes what the code does",
    "Conflict that needed choices in real code":
      "resolving the conflict needed choices in real code",
    "New state or timing logic, or 60+ lines or 3+ files":
      "it's large (60 or more lines, or 3 or more files) or adds state or timing logic",
    "A maintainer's decision: rename, design, scope":
      "it makes a maintainer's call on a name, the design or the scope",
    "Selectors, types, config or translation keys":
      "it touches selectors, types, config or translation keys",
    "Turning down a person's comment": "it turns down a person's comment",
    "Something that should be separate": "part of it may belong somewhere else",
  }),
);

const settingWords: Readonly<Record<ShepherdSetting, string>> = {
  strict: "Strict",
  standard: "Standard",
  light: "Light",
  "hands-off": "Hands-off",
};

/** Why the fix is held rather than pushed. */
export interface Waits {
  readonly row: string;
  readonly setting: ShepherdSetting;
  readonly stop: string | null;
  readonly failedCheck: boolean;
  readonly openPoints: boolean;
  /** Something that kept a push from happening, such as layers that can't be restacked. */
  readonly blocked?: string;
}

export interface Explained {
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  readonly branch: string;
  /** `git diff` from the pull request's head, which the line numbers are of. */
  readonly diff: string;
  /** The commits' subjects, one per commit Approve pushes. */
  readonly subjects: ReadonlyArray<string>;
  /** The agent's summary of what it did. */
  readonly summary: string;
  /** The agent's last message, which holds its `guide` block. */
  readonly said: string;
  /** The items the agent was given, in the order it numbered them. */
  readonly items: ReadonlyArray<Talk.Item>;
  /** What code dealt with before the agent, and how. */
  readonly handled: ReadonlyArray<{
    readonly item: Talk.Item;
    readonly how: string;
  }>;
  readonly talk: ReadonlyArray<Talk.Say>;
  /** Who's in each written item, with the threads as they are now. */
  readonly voices: Talk.Voices;
  /** The keys of the items whose reply would be posted if approved now. */
  readonly posting: ReadonlySet<string>;
  /** Whether Approve also marks a bot's draft ready for review. */
  readonly readies?: boolean | undefined;
  /** `git diff` of what changed since the user sent the fix back. */
  readonly after?: string | undefined;
  readonly waits: Waits;
  readonly evidence: string | null;
  readonly check?:
    | {
        readonly command: string;
        readonly passed: boolean;
        readonly summary: string;
      }
    | undefined;
  readonly review?:
    { readonly open: boolean; readonly notes: string } | undefined;
}

interface Placed {
  readonly file: string;
  readonly added: number;
  readonly removed: number;
  readonly hunks: ReadonlyArray<Hunk>;
  summary: string;
  readonly notes: Array<ReviewNote>;
  /** What didn't fit on a line, as markdown. */
  readonly moved: Array<string>;
}

interface Chapter {
  title: string;
  overview: string;
  readonly files: Array<Placed>;
}

/** Where a numbered item's notes went: the lines in each file, when they're on lines. */
interface Landing {
  readonly places: Map<string, Array<string>>;
  why: string;
}

/** Such as "`a.ts` lines 1-3 and 9 and `b.ts`". */
const placesOf = ({ places }: Landing) =>
  joined(
    [...places].map(([file, ranges]) => {
      if (ranges.length === 0) return code(file);

      const one = ranges.length === 1 && !ranges[0]?.includes("-");

      return `${code(file)} ${one ? "line" : "lines"} ${joined(ranges)}`;
    }),
  );

const details = (summary: string, body: string) =>
  `<details>\n<summary>${summary}</summary>\n\n${body}\n\n</details>`;

/** The second agent's result, in words. */
const reviewedLine = (
  review: Explained["review"],
  said: (text: string) => string,
) => {
  if (review === undefined) return "No second agent reviewed it.";

  if (review.open) {
    const points = review.notes.split("\n").flatMap((line) => {
      const point = line.replace(/^- /, "").trim();

      return point === "" ? [] : [`  - ${prose(said(point))}`];
    });

    return `A second agent still has points after one rework:\n${points.join("\n")}`;
  }

  return review.notes.startsWith("Reviewed, reworked")
    ? "A second agent raised points, they were fixed and a second look found nothing."
    : "A second agent reviewed it and raised no points.";
};

/** Why the fix waits, as the end of "It waits for you because". */
const whyOf = (waits: Waits, said: (text: string) => string) => {
  if (waits.stop !== null)
    return `the agent asked Shepherd to stop: ${prose(said(waits.stop))}`;

  if (waits.failedCheck) return "the repository's check failed";

  if (waits.openPoints) return "the second agent still has points";

  return (
    waits.blocked ??
    `${rowWords.get(waits.row) ?? "of the kind of change it is"}, which this pull request's ${settingWords[waits.setting]} setting holds`
  );
};

/**
 * The explanation of a fix over its diff, or nothing when the diff has no
 * file it can name, where the review is drawn as one without.
 */
export const explain = (input: Explained): ReviewExplanation | undefined => {
  const changed = filesOf(input.diff);

  if (
    changed.length === 0 ||
    changed.some((file) => file.warning !== undefined)
  )
    return undefined;

  const { repo, number, items, talk } = input;

  /** An agent's or a commenter's text with its bare references made whole. */
  const whole = (text: string) =>
    text
      .replace(/(^|[\s(])#(\d+)\b/g, `$1${repo}#$2`)
      .replace(/\s*\u2014\s*/g, ", ")
      .trim();

  const said = (text: string | undefined) => clip(whole(text ?? ""), maxText);

  // A chapter's title is drawn as plain text, so it takes no escaping
  const heading = (text: string) => clip(oneLine(whole(text)), maxTitle);

  const every = [...items, ...input.handled.map((one) => one.item)].map(
    (item): Talk.Item =>
      item.quote === undefined ? item : { ...item, quote: whole(item.quote) },
  );

  const files = new Map<string, Placed>(
    changed.map((file) => [
      file.path,
      {
        file: file.path,
        added: file.added,
        removed: file.removed,
        hunks: hunksOf(file.patch),
        summary: "",
        notes: [],
        moved: [],
      },
    ]),
  );

  const nameOf = (name: string) => {
    const to = name.split(" \u2192 ").at(-1) ?? name;
    const bare = to.trim().replace(/^\.\//, "");

    return [name, bare, bare.replace(/^[ab]\//, "")].find((each) =>
      files.has(each),
    );
  };

  const landed = new Map<number, Landing>();

  const land = (at: number, file: string, why: string, range?: string) => {
    const known = landed.get(at) ?? {
      places: new Map<string, Array<string>>(),
      why: "",
    };

    const ranges = known.places.get(file) ?? [];

    if (range !== undefined && !ranges.includes(range)) ranges.push(range);

    known.places.set(file, ranges);

    if (known.why === "") known.why = why;

    landed.set(at, known);
  };

  const block = blockOf(input.said);
  const chapters: Array<Chapter> = [];
  const orphans: Array<string> = [];
  const placed = new Set<string>();

  for (const raw of each(block?.chapters, decodeChapter)) {
    const chapter: Chapter = {
      title: heading(raw.title ?? ""),
      overview: prose(said(raw.overview)),
      files: [],
    };

    for (const entry of each(raw.files, decodeFile)) {
      const name = nameOf(entry.file);
      const file = name === undefined ? undefined : files.get(name);

      if (file !== undefined && !placed.has(file.file)) {
        placed.add(file.file);
        chapter.files.push(file);
      }

      if (file !== undefined && file.summary === "")
        file.summary = prose(said(entry.summary));

      for (const note of each(entry.notes, decodeNote)) {
        const numbers = [note.item ?? []]
          .flat()
          .filter((n) => Number.isInteger(n) && n >= 1 && n <= items.length);

        const sources = numbers.flatMap((n) => {
          const item = every[n - 1];

          return item === undefined ? [] : [sourceOf(item)];
        });

        const text = said(note.text);

        if (text === "" && sources.length === 0) continue;

        const side = note.side === "old" ? "old" : "new";
        const from = note.lineStart ?? 0;
        const to = note.lineEnd ?? from;

        const made: ReviewNote = {
          lineStart: from,
          lineEnd: to,
          side,
          text,
          sources,
        };

        if (file !== undefined && inHunk(file.hunks, side, from, to)) {
          file.notes.push(made);

          for (const n of numbers)
            land(
              n - 1,
              file.file,
              text,
              `${from === to ? from : `${from}-${to}`}${side === "old" ? " as it was" : ""}`,
            );
        } else if (file !== undefined) {
          file.moved.push(noteMarkdown(made, " "));

          for (const n of numbers) land(n - 1, file.file, text);
        } else orphans.push(`${code(entry.file)}: ${noteMarkdown(made, " ")}`);
      }
    }

    chapters.push(chapter);
  }

  const usable = chapters.some((chapter) => chapter.files.length > 0);

  // A chapter left with no file keeps what it said in the first that has one
  const kept = chapters.filter((chapter) => chapter.files.length > 0);

  orphans.push(
    ...chapters.flatMap((chapter) =>
      chapter.files.length === 0 && chapter.overview !== ""
        ? [chapter.overview]
        : [],
    ),
  );

  const unplaced = [...files.values()].filter((file) => !placed.has(file.file));

  if (unplaced.length > 0)
    kept.push(
      usable
        ? {
            title: "Other changes",
            overview: "Files the fix changed that no chapter above explains.",
            files: unplaced,
          }
        : {
            title: heading(input.subjects.join("; ")) || "The fix",
            overview: prose(said(input.summary)),
            files: unplaced,
          },
    );

  const unchanged = new Map(
    each(block?.unchanged, decodeUnchanged).map(
      (one) => [one.item - 1, said(one.why)] as const,
    ),
  );

  const textsOf = (action: Talk.Say["action"]) =>
    new Map(
      talk.flatMap((say) =>
        say.action === action && say.text !== null
          ? [[say.key, say.text] as const]
          : [],
      ),
    );

  const replies = textsOf("reply");
  const tells = textsOf("tell");

  // What the agent didn't change: a reply turns it down, as does telling the user with nothing to resolve
  const turnedDown = (key: string) =>
    replies.has(key) ||
    (tells.has(key) &&
      !talk.some((say) => say.key === key && say.action === "resolve"));

  // Threads the agent left unmarked are marked from their own file and line
  const marked = new Map<number, string>();

  every.forEach((item, at) => {
    if (
      at >= items.length ||
      kindOf(item) !== "thread" ||
      item.path === undefined ||
      landed.has(at) ||
      unchanged.has(at) ||
      (usable && turnedDown(item.key))
    )
      return;

    const file = files.get(item.path);

    const where =
      file === undefined ? undefined : nearest(file.hunks, item.line);

    if (file === undefined || where === undefined) return;

    file.notes.push({ ...where, text: "", sources: [sourceOf(item)] });
    marked.set(at, `${code(file.file)} line ${where.lineStart}`);
  });

  if (input.after !== undefined) {
    const since = filesOf(input.after);

    for (const file of since) {
      const full = files.get(file.path);

      if (full === undefined) continue;

      const added = new Set(
        full.hunks.flatMap((hunk) => hunk.added.map((one) => one.line)),
      );

      const lines = hunksOf(file.patch)
        .flatMap((hunk) => hunk.added.map((one) => one.line))
        .filter((line) => added.has(line))
        .sort((a, b) => a - b);

      const runs: Array<{ from: number; to: number }> = [];

      for (const line of lines) {
        const run = runs.at(-1);

        if (run !== undefined && line === run.to + 1) run.to = line;
        else runs.push({ from: line, to: line });
      }

      const mark = "Changed after your feedback.";

      for (const run of runs) {
        const at = full.notes.findIndex(
          (note) =>
            note.side === "new" &&
            note.lineStart <= run.to &&
            note.lineEnd >= run.from,
        );

        const note = full.notes[at];

        if (note === undefined)
          full.notes.push({
            lineStart: run.from,
            lineEnd: run.to,
            side: "new",
            text: mark,
            sources: [],
          });
        else if (!note.text.startsWith(mark))
          full.notes[at] = Struct.assign(note, {
            text: `${mark} ${note.text}`.trim(),
          });
      }

      if (runs.length === 0) full.moved.push(mark);
    }

    const touched = new Set(since.map((file) => file.path));

    for (const chapter of kept)
      if (chapter.files.some((file) => touched.has(file.file)))
        chapter.title = `${chapter.title || "Changes"} (changed after your feedback)`;
  }

  const first = kept[0];

  if (first !== undefined && orphans.length > 0)
    first.overview = [first.overview, ...orphans]
      .filter((part) => part !== "")
      .join(" ");

  const label = (item: Talk.Item) => {
    const by = item.by ?? item.author ?? "Someone";
    const kind = kindOf(item);

    if (kind === "check") return `Failed check ${code(item.quote ?? "")}`;

    if (kind === "conflict") return "Conflict with the base branch";

    if (kind === "feedback") return "Your feedback";

    // A login is never capitalised
    return `${by === "You" ? "Your" : literal(possessive(by))} ${kind === "review" ? "review" : "comment"}`;
  };

  const recap = every
    .map((item, at) => {
      const kind = kindOf(item);

      const quote =
        item.quote === undefined || kind === "check"
          ? ""
          : `: \u201c${prose(item.quote)}\u201d`;

      const to =
        item.url === undefined
          ? ""
          : ` (${link(sourceLinkWords[whatOf[kind]], item.url)})`;

      const where = item.path === undefined ? "" : ` on ${code(item.path)}`;

      return `${at + 1}. ${label(item)}${where}${quote}${to}`;
    })
    .join("\n");

  const outcomeOf = (item: Talk.Item, at: number) => {
    const reply = replies.get(item.key);
    const tell = tells.get(item.key);

    const answer = [
      ...(tell === undefined ? [] : [` For you: ${prose(tell)}`]),
      ...(reply === undefined
        ? []
        : [
            ` ${input.posting.has(item.key) ? "The reply" : "A reply was drafted and won't be posted"}: \u201c${literal(reply)}\u201d`,
          ]),
    ].join("");

    const landing = landed.get(at);

    if (landing !== undefined)
      return `Changed ${placesOf(landing)}.${landing.why === "" ? "" : ` ${prose(landing.why)}`}${answer}`;

    const handled = input.handled[at - items.length];

    if (handled !== undefined) return `Upkeep did it in code: ${handled.how}.`;

    const mark = marked.get(at);

    if (mark !== undefined)
      return `The agent didn't say how it dealt with this. It's marked on ${mark}.${answer}`;

    const why = unchanged.get(at);

    const elsewhere =
      item.path !== undefined && !files.has(item.path)
        ? `${code(item.path)} isn't changed by this fix. `
        : "";

    if (why !== undefined && why !== "")
      return `${elsewhere}Not changed: ${prose(why)}${answer}`;

    if (turnedDown(item.key)) return `${elsewhere}Not changed.${answer}`;

    return `${elsewhere}The agent didn't say where this landed.${answer}`;
  };

  const landings = every
    .map((item, at) => `${at + 1}. **${label(item)}:** ${outcomeOf(item, at)}`)
    .join("\n");

  const reviewed = reviewedLine(input.review, said);

  const lastLine = input.check?.summary.trim().split("\n").at(-1) ?? "";

  const checks = [
    input.evidence === null
      ? "The fixing agent didn't say what it checked."
      : `The fixing agent checked: ${prose(said(input.evidence))}`,
    input.check === undefined
      ? "This repository has no check of its own, so none ran."
      : input.check.passed
        ? `${code(input.check.command)} passed.`
        : `${code(input.check.command)} failed${lastLine === "" ? "." : `: ${literal(clip(lastLine, maxQuote))}`}`,
    reviewed,
  ]
    .map((line) => `- ${line}`)
    .join("\n");

  const why = whyOf(input.waits, said);

  const known = new Map(every.map((item) => [item.key, item]));

  const resolved = talk.filter(
    (say) =>
      say.action === "resolve" &&
      known.has(say.key) &&
      Talk.threadOf(say.key) !== null,
  ).length;

  const posted = talk.flatMap((say) => {
    const item = known.get(say.key);

    return say.action === "reply" &&
      say.text !== null &&
      item !== undefined &&
      input.posting.has(say.key)
      ? [
          `On ${label(item).replace(/^Your/, "your")}${item.path === undefined ? "" : ` on ${code(item.path)}`}:\n\n> ${literal(say.text)}`,
        ]
      : [];
  });

  const postedLead = posted.length === 1 ? "this reply:" : "these replies:";

  const approve = `Approve pushes ${counted(input.subjects.length, "commit")} to ${code(input.branch)}, resolves ${resolved === 0 ? "no review threads" : counted(resolved, "review thread")} and posts ${posted.length === 0 ? "no reply." : postedLead}`;

  // What people raised, which approving never answers
  const forYou = every.flatMap((item) => {
    if (!Talk.personal(input.voices, item.key)) return [];

    const tell = tells.get(item.key);

    const closes = talk.some(
      (say) => say.key === item.key && say.action === "resolve",
    );

    return [
      `- ${label(item)}${item.path === undefined ? "" : ` on ${code(item.path)}`}${item.url === undefined ? "" : ` (${link(sourceLinkWords[whatOf[kindOf(item)]], item.url)})`}: ${tell === undefined ? "The agent left no note on it." : prose(tell)}${kindOf(item) !== "thread" ? "" : closes ? " Approve resolves the thread." : " The thread stays open."}`,
    ];
  });

  const answered = `${asked(every, true)} on ${link(`${repo}#${number}`, input.url)}${afterFeedback(every)}`;
  const added = changed.reduce((sum, file) => sum + file.added, 0);
  const removed = changed.reduce((sum, file) => sum + file.removed, 0);

  const message = [
    `Ready to push: ${every.length === 1 ? "a fix" : "fixes"} for ${answered}.`,
    [
      "| Repository | Files | Lines |",
      "| --- | --- | --- |",
      `| ${repo} | ${changed.length} | +${added} / -${removed} |`,
    ].join("\n"),
    ...(every.length === 0
      ? []
      : [
          details("Recap", recap),
          details("Where each comment landed", landings),
        ]),
    details("Checks", checks),
    `It waits for you because ${why.replace(/\.$/, "")}.`,
    approve,
    ...posted,
    ...(forYou.length === 0
      ? []
      : [
          "Yours to answer on GitHub, as nothing is posted to people:",
          forYou.join("\n"),
        ]),
    ...(input.readies === true
      ? ["Approve also marks it ready for review."]
      : []),
    "Send feedback sends it back with your comments. To drop it, use Decisions in the dashboard.",
  ].join("\n\n");

  return {
    title: titleOf(repo, number, every),
    // The Inbox draws this as the page's headline, so it's one short sentence
    intent: `This deals with ${asked(every, true)} on ${link(`${repo}#${number}`, input.url)}.`,
    checks,
    message,
    chapters: kept.map((chapter) => ({
      title: chapter.title || "Changes",
      overview:
        chapter.overview ||
        `Changes to ${counted(chapter.files.length, "file")}.`,
      files: chapter.files.map((file) => ({
        file: file.file,
        summary: [
          file.summary || countsSummary(file.added, file.removed),
          ...file.moved,
        ].join(" "),
        notes: [...file.notes].sort((a, b) => a.lineStart - b.lineStart),
      })),
    })),
  };
};
