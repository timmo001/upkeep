/**
 * What `upkeep shepherd` reads from its arguments and prints: pull requests
 * named as a URL, `owner/name#123` or `owner/name:branch`, found among
 * Shepherd's, and one line for each. The commands themselves are in
 * `index.ts` with the rest of the tree.
 */
import { PullRequest } from "@timmo001/effect-gh";
import type { Domain } from "@upkeep/api";
import { Effect, Option, Schema } from "effect";

/** A pull request or pushed branch as it was named, or a Shepherd ID. */
export type Target =
  | { readonly kind: "pr"; readonly repo: string; readonly number: number }
  | { readonly kind: "branch"; readonly repo: string; readonly branch: string }
  | { readonly kind: "repo"; readonly repo: string }
  | { readonly kind: "id"; readonly id: string };

const repoPattern = String.raw`[\w.-]+/[\w.-]+`;

const pullUrl = new RegExp(
  String.raw`^https://github\.com/(${repoPattern})/pull/(\d+)`,
);

const pullRef = new RegExp(String.raw`^(${repoPattern})#(\d+)$`);

const branchRef = new RegExp(String.raw`^(${repoPattern}):(.+)$`);

const repoRef = new RegExp(String.raw`^(${repoPattern})$`);

export const targetOf = (text: string): Target => {
  const pull = pullUrl.exec(text) ?? pullRef.exec(text);

  if (pull !== null)
    return { kind: "pr", repo: pull[1] ?? "", number: Number(pull[2]) };

  const branch = branchRef.exec(text);

  if (branch !== null)
    return { kind: "branch", repo: branch[1] ?? "", branch: branch[2] ?? "" };

  const repo = repoRef.exec(text);

  if (repo !== null) return { kind: "repo", repo: repo[1] ?? "" };

  return { kind: "id", id: text };
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The pull request a target names among Shepherd's. */
export const find = (
  prs: ReadonlyArray<Domain.ShepherdPr>,
  target: Target,
): Option.Option<Domain.ShepherdPr> =>
  Option.fromUndefinedOr(
    prs.find((pr) => {
      switch (target.kind) {
        case "id":
          return pr.id === target.id;
        case "pr":
          return same(pr.repo, target.repo) && pr.number === target.number;
        case "branch":
          return same(pr.repo, target.repo) && pr.branch === target.branch;
        case "repo":
          return false;
      }
    }),
  );

/** How a pull request is named in what the CLI prints. */
export const nameOf = (pr: Domain.ShepherdPr) =>
  pr.number === null ? `${pr.repo}:${pr.branch}` : `${pr.repo}#${pr.number}`;

export const line = (pr: Domain.ShepherdPr) =>
  [
    `${pr.id}  ${nameOf(pr)}  ${pr.setting}${pr.override === null ? "" : " (its own)"}`,
    `  ${pr.state === "pending" ? "waiting for its pull request" : pr.state}`,
    pr.stopped === null ? "" : `: ${pr.stopped}`,
    pr.confirm ? "  SOMEONE ELSE'S: pick a setting or remove it" : "",
    pr.title === null ? "" : `\n  ${pr.title}`,
  ].join("");

/**
 * The pull request and branch to hand Shepherd for a target: a pull
 * request's branch and title from GitHub, or the open pull request for a
 * branch when there is one, else the branch alone, to join once one opens.
 */
export const resolve = Effect.fnUntraced(function* (
  target: Extract<Target, { readonly kind: "pr" | "branch" }>,
) {
  if (target.kind === "pr") {
    const pull = yield* PullRequest.view(target.number, {
      repository: target.repo,
    });

    return {
      repo: target.repo,
      number: pull.number,
      branch: pull.headRefName,
      title: pull.title,
    };
  }

  const [open] = yield* PullRequest.list({
    repository: target.repo,
    head: target.branch,
    state: "open",
    limit: 1,
  });

  return {
    repo: target.repo,
    number: open?.number ?? null,
    branch: target.branch,
    title: open?.title ?? null,
  };
});

const decodeExport = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ info: Schema.Struct({ id: Schema.String }) }),
  ),
);

/**
 * The session an `opencode session export` is of, from its `info.id`, for
 * `--export` given without `--session`.
 */
export const exportedSession = (text: string) =>
  decodeExport(text).pipe(Option.map(({ info }) => info.id));
