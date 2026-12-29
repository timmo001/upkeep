/**
 * The Daily summary as it reads, a pure module: the message, one line per
 * entry with a link to GitHub and to Upkeep's own diff, and the page attached
 * to it, with the changes per commit. An entry is a push, or every push of one
 * repository that says the same. Fixes are listed by repository; dependency
 * updates, other upkeep and each bump of many repositories are folded.
 */
import type { Push } from "@upkeep/api/summary/Schema";
import { DateTime } from "effect";

export interface File {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
  /** Missing for a binary file, or one GitHub finds too large. */
  readonly patch?: string | undefined;
}

export interface Commit {
  readonly sha: string;
  readonly subject: string;
  readonly message: string;
  readonly merge: boolean;
  readonly files: ReadonlyArray<File>;
}

export interface Change {
  readonly push: Push;
  /** The push's own commits, oldest first, its head last; none when it only brought in its base, or GitHub had none of them. */
  readonly commits: ReadonlyArray<Commit>;
  /** The commit the push went on top of, when it was read. */
  readonly base?: string | undefined;
  /** Set when the push only brought a pull request or branch up to date with its base: that's all that's said of it. */
  readonly update?: { readonly name: string; readonly base: string };
}

export interface Summary {
  readonly title: string;
  readonly message: string;
  readonly page: string;
}

export type Kind = "fix" | "dependency" | "bump" | "upkeep";

// Any other automation, a session's own line and a change marked as one people see is a fix: never folded, as it may show
const routine = new Map<string, Kind>([
  ["deps", "dependency"],
  ["stalled-updates", "dependency"],
  ["bump", "bump"],
  ["sync", "upkeep"],
  ["drift-branches", "upkeep"],
  ["labels", "upkeep"],
  ["skill-consumers", "upkeep"],
]);

export const kindOf = (
  push: Pick<Push, "line" | "automation" | "visible">,
): Kind =>
  push.line !== undefined || push.visible === true
    ? "fix"
    : (routine.get(push.automation ?? "") ?? "fix");

/** How many repositories the same bump takes to have a fold of its own. */
const manyRepositories = 3;

const generated =
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|bun\.lockb?|go\.sum)$|\.lock$|(^|\/)(dist|generated|__generated__|__snapshots__)\/|\.generated\.|\.min\.(js|css)$|\.snap$/;

/** The most patch text one file, and then the whole page, shows before linking to the commit instead. */
const fileLimit = 12_000;

const pageLimit = 400_000;

const short = (sha: string) => sha.slice(0, 7);

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

/** Commit text as Markdown: code spans stay, a bare `#1` names its repository, and nothing else is markup. */
const plain = (repo: string, text: string) =>
  text
    .split(/(`[^`]*`)/)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part
            .replace(/[\\<>[\]*_]/g, "\\$&")
            .replace(/(^|[\s(])#(\d+)\b/g, `$1${repo}#$2`),
    )
    .join("");

/** `a`, `a and b`, `a, b and c`, then `a, b and 4 more`. */
const named = (names: ReadonlyArray<string>, more: number) => {
  const total = names.length + more;
  const shown = total <= 3 ? names : names.slice(0, 2);
  const rest = total - shown.length;

  if (rest > 0) return `${shown.join(", ")} and ${rest} more`;

  return shown.length < 2
    ? shown.join("")
    : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
};

const update = "Update ";

const lineOf = ({ push, commits, update: brought }: Change) => {
  if (brought !== undefined)
    return `Brought ${plain(push.repo, brought.name)} up to date with ${plain(push.repo, brought.base)}`;

  if (push.line !== undefined) return plain(push.repo, push.line);

  const subjects = [
    ...new Set(commits.map((commit) => plain(push.repo, commit.subject))),
  ];

  if (subjects.length === 0) return `Commit ${short(push.commit)}`;

  // Several updates name what they updated; anything else among them is only counted
  const updated = subjects.flatMap((subject) =>
    subject.startsWith(update) ? [subject.slice(update.length)] : [],
  );

  if (subjects.length > 1 && updated.length > 1)
    return `${update}${named(updated, subjects.length - updated.length)}`;

  return subjects.length === 1
    ? subjects.join("")
    : `${subjects.slice(0, 2).join("; ")}${subjects.length > 2 ? `; and ${subjects.length - 2} more` : ""}`;
};

/** One listed line: the pushes of one repository that say the same, oldest first. */
interface Entry {
  readonly repo: string;
  readonly kind: Kind;
  readonly line: string;
  readonly changes: ReadonlyArray<Change>;
}

const entriesOf = (changes: ReadonlyArray<Change>): ReadonlyArray<Entry> => {
  const entries = new Map<string, Entry>();

  for (const change of changes.toSorted(
    (a, b) =>
      a.push.repo.localeCompare(b.push.repo) ||
      DateTime.toEpochMillis(a.push.at) - DateTime.toEpochMillis(b.push.at),
  )) {
    const kind =
      change.update === undefined ? kindOf(change.push) : ("upkeep" as const);

    const line = lineOf(change);
    const key = `${kind}\0${change.push.repo}\0${line}`;

    entries.set(key, {
      repo: change.push.repo,
      kind,
      line,
      changes: [...(entries.get(key)?.changes ?? []), change],
    });
  }

  return [...entries.values()];
};

const link = (
  publicUrl: string,
  repo: string,
  commit: string,
  base: string | undefined,
) => {
  const range =
    base === undefined ? undefined : `${short(base)}...${short(commit)}`;

  const github = `https://github.com/${repo}/${range === undefined ? `commit/${commit}` : `compare/${range}`}`;

  const sheet =
    publicUrl === ""
      ? ""
      : ` · [diff](${publicUrl.replace(/\/$/, "")}/?sheet=commits&commit=${encodeURIComponent(`${repo}@${base === undefined ? commit : `${base}...${commit}`}`)})`;

  return `[${range ?? short(commit)}](${github})${sheet}`;
};

/** One link to everything an entry covers: a range when each push sits directly on the one before, on one branch, else each push's own. */
const links = (publicUrl: string, { repo, changes }: Entry) => {
  const [first] = changes;
  const last = changes.at(-1);

  if (first === undefined || last === undefined) return "";

  // A range over pushes with other commits between them would take those in
  const followOn = changes.every((change, index) => {
    const before = changes[index - 1]?.push;

    return (
      before === undefined ||
      (change.push.branch === before.branch && change.base === before.commit)
    );
  });

  if (changes.length > 1 && (!followOn || first.base === undefined))
    return changes
      .map((change) =>
        link(
          publicUrl,
          repo,
          change.push.commit,
          change.commits.length > 1 ? change.base : undefined,
        ),
      )
      .join(" · ");

  const ranged = changes.length > 1 || first.commits.length > 1;

  return link(
    publicUrl,
    repo,
    last.push.commit,
    ranged ? first.base : undefined,
  );
};

const sizeOf = ({ changes }: Entry) => {
  const files = changes.flatMap((change) =>
    change.commits.flatMap((commit) => commit.files),
  );

  if (files.length === 0) return "";

  const total = (of: (file: File) => number) =>
    files.reduce((sum, file) => sum + of(file), 0);

  return ` (${plural(new Set(files.map((file) => file.path)).size, "file")}, +${total((file) => file.additions)} −${total((file) => file.deletions)})`;
};

const byRepository = (entries: ReadonlyArray<Entry>) => {
  const groups = new Map<string, Array<Entry>>();

  for (const entry of entries.toSorted((a, b) =>
    a.repo.localeCompare(b.repo),
  )) {
    const group = groups.get(entry.repo);

    if (group === undefined) groups.set(entry.repo, [entry]);
    else group.push(entry);
  }

  return [...groups];
};

const repositories = (entries: ReadonlyArray<Entry>) =>
  plural(
    new Set(entries.map((entry) => entry.repo)).size,
    "repository",
    "repositories",
  );

const fold = (summary: string, body: string) =>
  `<details>\n<summary>${summary}</summary>\n\n${body}\n\n</details>`;

const foldedList = (publicUrl: string, entries: ReadonlyArray<Entry>) =>
  byRepository(entries)
    .map(
      ([repo, group]) =>
        `- **${repo}**: ${group.map((entry) => `${entry.line} (${links(publicUrl, entry)})`).join("; ")}`,
    )
    .join("\n");

/** Folded groups in the order they're read: the dependency updates, one per bump of many repositories, then the rest. */
const folded = (entries: ReadonlyArray<Entry>) => {
  const bumps = new Map<string, Array<Entry>>();

  for (const entry of entries)
    if (entry.kind === "bump")
      bumps.set(entry.line, [...(bumps.get(entry.line) ?? []), entry]);

  const wide = [...bumps].filter(
    ([, group]) => group.length >= manyRepositories,
  );

  const taken = new Set(wide.flatMap(([, group]) => group));

  const of = (...kinds: ReadonlyArray<Kind>) =>
    entries.filter((entry) => !taken.has(entry) && kinds.includes(entry.kind));

  return [
    { name: "Dependency updates", entries: of("dependency", "bump") },
    ...wide.map(([name, group]) => ({ name, entries: group })),
    { name: "Other upkeep", entries: of("upkeep") },
  ].filter((group) => group.entries.length > 0);
};

const fixLine = (publicUrl: string, entry: Entry) =>
  `- ${entry.line}${sizeOf(entry)}${entry.changes.some((change) => change.push.visible === true) ? " · **changes how something looks or works**" : ""} · ${links(publicUrl, entry)}`;

const titleOf = (day: string) =>
  `Daily summary: ${DateTime.formatUtc(DateTime.makeUnsafe(day), {
    locale: "en-GB",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).replace(",", "")}`;

const headline = (entries: ReadonlyArray<Entry>) => {
  const fixes = entries.filter((entry) => entry.kind === "fix").length;
  const rest = entries.length - fixes;
  const routineUpdates = plural(rest, "routine update");
  const where = `in ${repositories(entries)} since the last summary. Reply to change or undo any of them.`;

  if (fixes === 0) return `No small fixes, and ${routineUpdates} ${where}`;

  const small = plural(fixes, "small fix", "small fixes");

  return `${rest === 0 ? small : `${small} and ${routineUpdates}`} landed ${where}`;
};

const unread = (changes: ReadonlyArray<Change>) => {
  const missing = changes.filter(
    (change) => change.commits.length === 0 && change.update === undefined,
  );

  return missing.length === 0
    ? []
    : [
        `:::warning\n${plural(missing.length, "push", "pushes")} couldn't be read from GitHub, so ${missing.length === 1 ? "it has" : "they have"} only a link.\n:::`,
      ];
};

/** One commit's files; `spend` says whether a patch of that length still fits the page. */
const commitSection = (
  repo: string,
  commit: Commit,
  headed: boolean,
  spend: (length: number) => boolean,
) => {
  const url = `https://github.com/${repo}/commit/${commit.sha}`;

  const files = commit.files.map((file) => {
    const name = `<code>${file.path.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</code> +${file.additions} −${file.deletions}`;

    if (generated.test(file.path)) return `- ${name}, lockfile or generated`;

    if (file.patch === undefined) return `- ${name}, no text diff`;

    if (file.patch.length > fileLimit || !spend(file.patch.length))
      return `- ${name}, too long to show here: [on GitHub](${url})`;

    // A fence longer than any in the patch, so none of its lines close it
    const fence = "`".repeat(
      Math.max(
        3,
        ...[...file.patch.matchAll(/`{3,}/g)].map(([run]) => run.length + 1),
      ),
    );

    return fold(name, `${fence}diff\n${file.patch}\n${fence}`);
  });

  return [
    ...(headed
      ? [`**${plain(repo, commit.subject)}** · [${short(commit.sha)}](${url})`]
      : []),
    ...files,
  ].join("\n\n");
};

export const render = (input: {
  readonly day: string;
  readonly publicUrl: string;
  readonly changes: ReadonlyArray<Change>;
}): Summary => {
  const { changes, publicUrl } = input;
  const title = titleOf(input.day);
  const entries = entriesOf(changes);
  const fixes = entries.filter((entry) => entry.kind === "fix");
  const groups = folded(entries);

  const message = [
    headline(entries),
    ...unread(changes),
    ...byRepository(fixes).map(
      ([repo, group]) =>
        `**${repo}**\n\n${group.map((entry) => fixLine(publicUrl, entry)).join("\n")}`,
    ),
    ...groups.map((group) =>
      fold(
        `${group.name}: ${repositories(group.entries)}`,
        foldedList(publicUrl, group.entries),
      ),
    ),
  ].join("\n\n");

  let left = pageLimit;

  const spend = (length: number) => {
    if (length > left) return false;

    left -= length;

    return true;
  };

  const sections = (name: string, group: ReadonlyArray<Entry>) => [
    `## ${name}`,
    ...byRepository(group).flatMap(([repo, listed]) => [
      `### ${repo}`,
      ...listed.flatMap((entry) => {
        const commits = entry.changes.flatMap((change) => change.commits);

        return [
          `${entry.line} · ${links(publicUrl, entry)}`,
          // A single commit is already named by the line above it
          ...commits.map((commit) =>
            commitSection(repo, commit, commits.length > 1, spend),
          ),
        ];
      }),
    ]),
  ];

  const page = [
    headline(entries),
    ...unread(changes),
    ...(fixes.length > 0 ? sections("Fixes", fixes) : []),
    ...groups.flatMap((group) => sections(group.name, group.entries)),
  ].join("\n\n");

  return { title, message, page };
};
