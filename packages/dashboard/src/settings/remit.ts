/**
 * A coordinator's remit as he edits it, and what editing it means, as pure
 * functions: the remit as one entry per line and back, the entries another
 * active coordinator already claims (the same rule as the server's, so the
 * sheet can warn before a save), and the sample subjects a routing preview
 * asks about. The server stays the authority: it refuses a clash with
 * `RemitClash` whatever this says.
 */
import type {
  Coordinator,
  Remit,
  RouteSubject,
} from "@upkeep/api/coordinators/Schema";
import type { CoordinatorId } from "@upkeep/api/ids";
import { MachineId, RepoSlug } from "@upkeep/api/ids";
import { Option, Schema } from "effect";

/** The remit's five lists, each as text with an entry per line. */
export interface RemitTexts {
  readonly repos: string;
  readonly ownerGlobs: string;
  /** `owner/repo:path`. */
  readonly paths: string;
  readonly machines: string;
  readonly topics: string;
}

export const remitTexts = (remit: Remit): RemitTexts => ({
  repos: remit.repos.join("\n"),
  ownerGlobs: remit.ownerGlobs.join("\n"),
  paths: remit.paths.map((entry) => `${entry.repo}:${entry.path}`).join("\n"),
  machines: remit.machines.join("\n"),
  topics: remit.topics.join("\n"),
});

export const lines = (text: string): ReadonlyArray<string> =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

const repo = Schema.decodeUnknownOption(RepoSlug);
const machine = Schema.decodeUnknownOption(MachineId);

export type Parsed =
  | { readonly remit: Remit; readonly error: undefined }
  | { readonly remit: undefined; readonly error: string };

/** The remit the text says, or the first line that isn't an entry of its list. */
export const parseRemit = (texts: RemitTexts): Parsed => {
  const repos = lines(texts.repos).map((line) => [line, repo(line)] as const);

  const machines = lines(texts.machines).map(
    (line) => [line, machine(line)] as const,
  );

  const paths = lines(texts.paths).map((line) => {
    const at = line.indexOf(":");

    return [
      line,
      at < 1 || at === line.length - 1
        ? Option.none()
        : Option.map(repo(line.slice(0, at)), (slug) => ({
            repo: slug,
            path: line.slice(at + 1),
          })),
    ] as const;
  });

  const bad =
    repos.find(([, found]) => Option.isNone(found)) ??
    machines.find(([, found]) => Option.isNone(found)) ??
    paths.find(([, found]) => Option.isNone(found));

  if (bad !== undefined)
    return { remit: undefined, error: `"${bad[0]}" isn't a valid entry.` };

  return {
    error: undefined,
    remit: {
      repos: repos.flatMap(([, found]) => Option.toArray(found)),
      ownerGlobs: lines(texts.ownerGlobs),
      paths: paths.flatMap(([, found]) => Option.toArray(found)),
      machines: machines.flatMap(([, found]) => Option.toArray(found)),
      topics: lines(texts.topics),
    },
  };
};

const keys = (remit: Remit): ReadonlyArray<{ key: string; entry: string }> => [
  ...remit.repos.map((item) => ({
    key: `repo:${item.toLowerCase()}`,
    entry: item,
  })),
  ...remit.ownerGlobs.map((glob) => ({
    key: `glob:${glob.toLowerCase()}`,
    entry: glob,
  })),
  ...remit.paths.map((item) => ({
    key: `path:${item.repo.toLowerCase()}:${item.path}`,
    entry: `${item.repo} ${item.path}`,
  })),
  ...remit.machines.map((item) => ({ key: `machine:${item}`, entry: item })),
];

/** Every entry of `remit` another active coordinator already claims, naming it. */
export const clashes = (
  coordinator: CoordinatorId,
  remit: Remit,
  others: ReadonlyArray<Coordinator>,
): ReadonlyArray<{ readonly other: CoordinatorId; readonly entry: string }> =>
  others
    .filter((other) => other.id !== coordinator && other.state === "active")
    .flatMap((other) => {
      const claimed = new Set(keys(other.remit).map((item) => item.key));

      return keys(remit)
        .filter((item) => claimed.has(item.key))
        .map((item) => ({ other: other.id, entry: item.entry }));
    });

export const sameRemit = (a: Remit, b: Remit) =>
  JSON.stringify(remitTexts(a)) === JSON.stringify(remitTexts(b));

const most = 8;

/**
 * What a routing preview asks about: every repository, path and machine in
 * either remit, then the repositories Upkeep follows, up to a handful. The
 * entries that change are the ones listed first, so they are never cut.
 */
export const samples = (
  before: Remit,
  after: Remit,
  followed: ReadonlyArray<RepoSlug>,
): ReadonlyArray<RouteSubject> => {
  const subjects: Array<RouteSubject> = [];
  const seen = new Set<string>();

  const add = (key: string, subject: RouteSubject) => {
    if (seen.has(key) || subjects.length >= most) return;

    seen.add(key);
    subjects.push(subject);
  };

  for (const remit of [after, before]) {
    for (const item of remit.repos) add(`repo:${item}`, { repo: item });

    for (const item of remit.paths)
      add(`path:${item.repo}:${item.path}`, {
        repo: item.repo,
        path: item.path,
      });

    for (const item of remit.machines)
      add(`machine:${item}`, { machine: item });
  }

  for (const item of followed) add(`repo:${item}`, { repo: item });

  return subjects;
};

export const subjectText = (subject: RouteSubject) =>
  subject.path !== undefined
    ? `${subject.repo ?? ""} ${subject.path}`
    : (subject.repo ?? subject.machine ?? subject.topic ?? "");
