/**
 * What the Commits sheet works out before it draws, as pure functions so they
 * can be property-tested: a commit's name in the list and the address, the
 * time and status words, and the next page joined to the rows already drawn.
 */
import { RepoSlug } from "@upkeep/api/ids";
import type { Commit } from "@upkeep/api/sidebar";
import { Option, Schema } from "effect";
import { since } from "../live/support.ts";

/** A commit of a repository, whose sha may be a short one. */
export interface CommitRef {
  readonly repo: RepoSlug;
  readonly sha: string;
}

/** What `head` changes over `base` in a repository, each a sha, branch or tag. */
export interface RangeRef {
  readonly repo: RepoSlug;
  readonly base: string;
  readonly head: string;
}

/** What the sheet's detail can show. */
export type PickRef = CommitRef | RangeRef;

/** Its name in the list and in `?commit=`: `owner/repo@sha` or `owner/repo@base...head`, apart from `?repo=`, which filters the list. */
export const keyOf = (ref: PickRef) =>
  "sha" in ref
    ? `${ref.repo}@${ref.sha}`
    : `${ref.repo}@${ref.base}...${ref.head}`;

/** A full sha cut short; a branch, tag or short sha as it is. */
export const shortRef = (ref: string) =>
  /^[0-9a-f]{40}$/.test(ref) ? ref.slice(0, 7) : ref;

const decodeRepo = Schema.decodeUnknownOption(RepoSlug);

/** What a name is of, when it reads as a commit or a comparison. */
export const refOf = (key: string): PickRef | undefined => {
  const [, name, rest = ""] = /^([^@]+)@(.+)$/.exec(key) ?? [];
  const repo = Option.getOrUndefined(decodeRepo(name));

  if (repo === undefined) return undefined;

  if (/^[0-9a-f]{7,40}$/.test(rest)) return { repo, sha: rest };

  const [base, head, ...more] = rest.split("...");

  return !base || !head || more.length > 0 ? undefined : { repo, base, head };
};

/**
 * Whether a row names its repository: only with more than one to show, the
 * list being of several (`repos`) and the filter (`chosen`) not narrowing it
 * to one.
 */
export const showsRepository = (
  repos: ReadonlyArray<RepoSlug>,
  chosen: RepoSlug | undefined,
) => chosen === undefined && repos.length > 1;

/** The commits with the next page after them; one already listed keeps its place. */
export const appended = (
  commits: ReadonlyArray<Commit>,
  page: ReadonlyArray<Commit>,
): ReadonlyArray<Commit> => {
  const known = new Set(commits.map(keyOf));

  return [...commits, ...page.filter((commit) => !known.has(keyOf(commit)))];
};

const monthMs = 30 * 24 * 60 * 60 * 1000;

/** How long ago a commit was ("4m ago", "3d ago"), or its date once it is over a month old. */
export const timeText = (at: number, now: number) => {
  if (at === 0) return "";

  if (now - at > monthMs)
    return new Date(at).toLocaleDateString([], {
      day: "numeric",
      month: "short",
      year: "numeric",
    });

  const ago = since(at, now);

  return ago === "now" ? "now" : `${ago} ago`;
};

export const standingLabel: Readonly<Record<Commit["standing"], string>> = {
  live: "Live",
  pushed: "Pushed",
  "not-live": "Not live",
};

export const standingTone: Readonly<
  Record<Commit["standing"], "success" | "neutral" | "warning">
> = {
  live: "success",
  pushed: "neutral",
  "not-live": "warning",
};
