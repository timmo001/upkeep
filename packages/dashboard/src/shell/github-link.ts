/** The one reading of GitHub's addresses: which the app has a page for, and the press that opens it there. */
import { RepoSlug } from "@upkeep/api/ids";
import { isRef } from "@upkeep/api/sidebar";
import { Option, Schema } from "effect";
import { type CommitRef, keyOf, type RangeRef } from "../commits/view.ts";
import { isPlainClick } from "./plain-click.ts";

/** Where the app shows what a GitHub address is of. */
export type GithubTarget =
  | {
      readonly area: "commits";
      readonly params: { readonly commit: CommitRef };
    }
  | { readonly area: "commits"; readonly params: { readonly range: RangeRef } }
  | {
      readonly area: "pull-requests";
      readonly params: { readonly item: string };
    };

/** The dashboard's own address of one, for a page drawn outside it. */
export const addressOf = (target: GithubTarget) => {
  const picked: Record<string, string> =
    target.area === "pull-requests"
      ? { item: target.params.item }
      : {
          commit: keyOf(
            "commit" in target.params
              ? target.params.commit
              : target.params.range,
          ),
        };

  return `./?${new URLSearchParams({ sheet: target.area, ...picked })}`;
};

const repositoryAddress =
  /^https?:\/\/(?:www\.)?github\.com\/([^/\s?#]+)\/([^/\s?#]+?)(?:\.git)?([/?#]\S*)?$/i;

const itemTail = /^\/(pull|issues)\/(\d+)(?:[/?#]|$)/i;

const commitTail = /^\/commit\/([0-9a-f]{7,40})\/?(?:[?#]|$)/i;

const compareTail = /^\/compare\/([^?#]+)(?:\?([^#]*))?(?:#|$)/i;

const decodeRepo = Schema.decodeUnknownOption(RepoSlug);

const decodePart = Option.liftThrowable(decodeURIComponent);

/** The repository an address is of or under, and what follows its name. */
export const repoLinkOf = (address: string) => {
  const [, owner, name, tail = ""] = repositoryAddress.exec(address) ?? [];

  return owner === undefined || name === undefined
    ? undefined
    : { owner, name, tail };
};

/** The address of a pull request's or issue's own page, from any address under it, such as its files or one comment; undefined for any other. */
export const itemUrlOf = (address: string) => {
  const link = repoLinkOf(address);
  const [, kind, number] = itemTail.exec(link?.tail ?? "") ?? [];

  return link === undefined || kind === undefined
    ? undefined
    : `https://github.com/${link.owner}/${link.name}/${kind}/${number}`;
};

const rangeOf = (
  repo: RepoSlug,
  spec: string,
  query: string | undefined,
): RangeRef | undefined => {
  const asked = new URLSearchParams(query);

  // GitHub's form for a new pull request, which the app has no page for
  if (asked.has("expand") || asked.has("quick_pull")) return undefined;

  const [base, head, ...more] = Option.getOrElse(decodePart(spec), () => "")
    .replace(/\/$/, "")
    .split("...");

  // `.diff` and `.patch` are GitHub's raw text of the comparison
  return !base ||
    !head ||
    more.length > 0 ||
    !isRef(base) ||
    !isRef(head) ||
    /\.(?:diff|patch)$/.test(head)
    ? undefined
    : { repo, base, head };
};

/** The page the app has for an address: a commit, a comparison of two refs of one repository, a pull request or an issue; undefined for any other. */
export const githubTargetOf = (address: string): GithubTarget | undefined => {
  const item = itemUrlOf(address);

  if (item !== undefined) return { area: "pull-requests", params: { item } };

  const link = repoLinkOf(address);

  if (link === undefined) return undefined;

  const repo = Option.getOrUndefined(decodeRepo(`${link.owner}/${link.name}`));

  if (repo === undefined) return undefined;

  const [, sha] = commitTail.exec(link.tail) ?? [];

  if (sha !== undefined)
    return {
      area: "commits",
      params: { commit: { repo, sha: sha.toLowerCase() } },
    };

  const [, spec, query] = compareTail.exec(link.tail) ?? [];
  const range = spec === undefined ? undefined : rangeOf(repo, spec, query);

  return range === undefined
    ? undefined
    : { area: "commits", params: { range } };
};

/**
 * A click listener for whatever holds links, gw-markdown's included: a plain
 * press on one the app has a page for opens it there, and any other is left to
 * the browser, as are a link marked `data-outside` and one to the item already
 * `shown`.
 */
export const followGithubLink = (
  event: Event,
  open: { readonly open: (to: GithubTarget) => void } | undefined,
  shown?: string,
) => {
  if (
    !(event instanceof MouseEvent) ||
    event.defaultPrevented ||
    !isPlainClick(event)
  )
    return;

  const link = event
    .composedPath()
    .find((target) => target instanceof HTMLAnchorElement);

  if (!(link instanceof HTMLAnchorElement) || "outside" in link.dataset) return;

  const target = githubTargetOf(link.href);

  if (
    target === undefined ||
    open === undefined ||
    (target.area === "pull-requests" && target.params.item === shown)
  )
    return;

  event.preventDefault();
  open.open(target);
};
