/**
 * How a link on a piece of work reads, and how what he types becomes one:
 * `owner/repo#12` for an issue or pull request, `owner/repo@branch` for a
 * branch, any address for a URL. Pure, so the sheet only draws.
 */
import { RepoSlug } from "@upkeep/api/ids";
import { Link } from "@upkeep/api/work/Schema";
import { Option, Schema } from "effect";
import { itemUrlOf } from "../shell/github-link.ts";

export type LinkKind = "issue" | "pull-request" | "branch" | "url";

export const linkKinds: ReadonlyArray<{
  readonly id: LinkKind;
  readonly label: string;
  readonly hint: string;
}> = [
  { id: "issue", label: "Issue", hint: "owner/repo#12" },
  { id: "pull-request", label: "Pull request", hint: "owner/repo#12" },
  { id: "branch", label: "Branch", hint: "owner/repo@branch" },
  { id: "url", label: "Address", hint: "https://..." },
];

const slug = Schema.decodeUnknownOption(RepoSlug);

export const linkText = (link: Link): string =>
  Link.match(link, {
    PullRequest: (found) => `Pull request ${found.repo}#${found.number}`,
    Issue: (found) => `Issue ${found.repo}#${found.number}`,
    Branch: (found) => `Branch ${found.repo}@${found.branch}`,
    Thread: (found) => `Inbox thread ${found.thread}`,
    Session: (found) => `Session ${found.session}`,
    Run: (found) => `Run ${found.run}`,
    Work: (found) => `${found.relation} ${found.work}`,
    Url: (found) => found.title ?? found.url,
  });

/** The pull request's or issue's page a link names, however it was added. */
export const linkItem = (link: Link): string | undefined =>
  Link.match(link, {
    PullRequest: (found) =>
      `https://github.com/${found.repo}/pull/${found.number}`,
    Issue: (found) => `https://github.com/${found.repo}/issues/${found.number}`,
    Branch: () => undefined,
    Thread: () => undefined,
    Session: () => undefined,
    Run: () => undefined,
    Work: () => undefined,
    Url: (found) => itemUrlOf(found.url),
  });

export const parseLink = (kind: LinkKind, text: string): Link | undefined => {
  const value = text.trim();

  if (value === "") return undefined;

  if (kind === "url") {
    const parsed = URL.parse(value);

    return parsed !== null &&
      (parsed.protocol === "http:" || parsed.protocol === "https:")
      ? Link.cases.Url.make({ url: value })
      : undefined;
  }

  const [at, rest] = value.split(kind === "branch" ? "@" : "#");
  const repo = Option.getOrUndefined(slug(at));

  if (repo === undefined || rest === undefined || rest === "") return undefined;

  if (kind === "branch") return Link.cases.Branch.make({ repo, branch: rest });

  const number = Number(rest);

  if (!Number.isInteger(number) || number < 1) return undefined;

  return kind === "issue"
    ? Link.cases.Issue.make({ repo, number })
    : Link.cases.PullRequest.make({ repo, number });
};
