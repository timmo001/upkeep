/**
 * What `upkeep shepherd` reads from its arguments and prints: pull requests
 * named as a URL, `owner/name#123` or `owner/name:branch`, found among
 * Shepherd's, one line for each, and what `watch` and `reviews` show of a
 * pull request, in place of `dot pr watch` and `dot pr reviews`. The commands
 * themselves are in `index.ts` with the rest of the tree.
 */
import { PullRequest } from "@timmo001/effect-gh";
import { Client, type Domain } from "@upkeep/api";
import { ShepherdPullRequests } from "@upkeep/worker";
import { Clock, Console, Duration, Effect, Option, Schema } from "effect";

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

/** A commit Shepherd pushed to a layer while a hold waited. */
export interface Pushed {
  readonly pr: string;
  readonly commit: string;
}

/** What a hold took, what Shepherd pushed meanwhile, and whether a fix still runs. */
export interface Hold {
  readonly layers: ReadonlyArray<Domain.ShepherdPr>;
  readonly pushed: ReadonlyArray<Pushed>;
  readonly running: boolean;
}

/**
 * Hold every layer of a pull request's stack for a session about to work on
 * it, then wait for the fixes Shepherd still had running on them to end, so
 * the session starts from what they pushed rather than racing them.
 */
export const hold = Effect.fnUntraced(function* (
  pr: Domain.ShepherdPr,
  session: string,
  options: {
    readonly wait: Duration.Duration;
    readonly interval: Duration.Duration;
  },
) {
  const client = yield* Client;

  const held = yield* client.shepherd.hold({
    params: { id: pr.id },
    payload: { session },
  });

  const running = new Set(held.running);

  const fixes = Effect.forEach(held.layers, (layer) =>
    client.shepherd
      .fixes({ params: { id: layer.id } })
      .pipe(Effect.map((each) => each.map((fix) => ({ layer, fix })))),
  ).pipe(Effect.map((each) => each.flat()));

  const started = yield* Clock.currentTimeMillis;

  for (;;) {
    const all = yield* fixes;

    const busy = all.some(
      ({ fix }) => running.has(fix.run) && fix.state === "running",
    );

    const waited = (yield* Clock.currentTimeMillis) - started;

    if (!busy || waited >= Duration.toMillis(options.wait))
      return {
        layers: held.layers,
        pushed: all.flatMap(({ layer, fix }) =>
          fix.pushed &&
          fix.commit !== null &&
          fix.endedAt !== null &&
          fix.endedAt >= held.at
            ? [{ pr: nameOf(layer), commit: fix.commit }]
            : [],
        ),
        running: busy,
      } satisfies Hold;

    yield* Effect.sleep(options.interval);
  }
});

/** What a hold says, a line each, for the agent that asked for it. */
export const holdLines = (hold: Hold, session: string, wait: number) =>
  [
    `Shepherd holds ${hold.layers.map(nameOf).join(", ")} for session ${session}, until it pushes or runs upkeep shepherd release`,
    ...hold.pushed.map(
      ({ pr, commit }) =>
        `Shepherd pushed ${commit.slice(0, 7)} to ${pr} while you waited: fetch it before you change anything`,
    ),
    hold.running
      ? `A fix of Shepherd's is still running after ${wait} minutes; it pushes when it ends, so fetch before you push`
      : hold.pushed.length === 0
        ? "Nothing of Shepherd's was running, so there's nothing to fetch"
        : "",
  ].filter((line) => line !== "");

/**
 * A full read as Markdown, as `dot pr reviews` printed it: the checks, the
 * reviews newest first, every unresolved thread with each comment in full,
 * and how many threads are resolved.
 */
export const reviewsMarkdown = (
  repo: string,
  full: ShepherdPullRequests.Full,
) => {
  const failed = full.checksRun.filter((check) =>
    ShepherdPullRequests.failedStates.has(check.state),
  );

  const open = full.threads.filter((thread) => !thread.isResolved);
  const quote = (text: string) => text.trim().replaceAll("\n", "\n  ");

  const who = (author: { readonly login: string } | null) =>
    author?.login ?? "someone";

  return [
    `# ${repo}#${full.number}: ${full.title}`,
    "",
    full.url,
    "",
    `Checks: ${full.checks.toLowerCase()}${failed.length === 0 ? "" : `, failed: ${failed.map((check) => check.name).join(", ")}`}`,
    `Mergeable: ${full.mergeable.toLowerCase()}`,
    "",
    "## Reviews",
    "",
    ...(full.reviews.length === 0
      ? ["None."]
      : full.reviews
          .toReversed()
          .map(
            (review) =>
              `- ${who(review.author)}, ${review.state.toLowerCase().replaceAll("_", " ")}${review.submittedAt === null ? "" : ` at ${review.submittedAt}`}${review.body.trim() === "" ? "" : `:\n  ${quote(review.body)}`}`,
          )),
    "",
    `## Unresolved threads (${open.length})`,
    ...open.flatMap((thread) => [
      "",
      `### ${thread.path}${thread.line === null ? "" : `:${thread.line}`}${thread.isOutdated ? " (outdated)" : ""}`,
      "",
      ...thread.comments.nodes.map(
        (comment) =>
          `- ${who(comment.author)} (${comment.url}):\n  ${quote(comment.body)}`,
      ),
    ]),
    "",
    `Resolved threads: ${full.threads.length - open.length}`,
  ].join("\n");
};

/** A check state that hasn't finished. */
const pendingStates: ReadonlySet<string> = new Set(["PENDING", "EXPECTED"]);

/** What `upkeep shepherd watch` stops early on. */
export const stopOns = ["failure", "review"] as const;

export type StopOn = (typeof stopOns)[number];

/**
 * How a watch ended, as its exit code: 0 when everything passed, 1 when a
 * check failed, 3 when it stopped early on review feedback, and 124 when it
 * ran out of time, as `dot pr watch` did.
 */
export type WatchEnd = 0 | 1 | 3 | 124;

/**
 * Follow a pull request's checks and reviews until they settle, printing a
 * line for each check that finishes, each new push, and each review, thread
 * or comment as it comes. Threads already unanswered at the start count as
 * feedback. It ends after two polls with nothing running, on the first
 * failure or feedback when told to stop on it, or when it runs out of time.
 */
export const watch = Effect.fnUntraced(function* (
  repo: string,
  number: number,
  options: {
    readonly stopOn: ReadonlySet<StopOn>;
    readonly timeout: Duration.Duration;
    readonly interval: Duration.Duration;
  },
) {
  const started = yield* Clock.currentTimeMillis;
  const trust = yield* ShepherdPullRequests.makeTrust([]);
  const states = new Map<string, string>();
  const told = new Set<string>();
  let head: string | null = null;
  let settled = 0;

  yield* Console.log(`Watching ${repo}#${number}`);

  for (;;) {
    const now = yield* Clock.currentTimeMillis;

    if (now - started > Duration.toMillis(options.timeout)) {
      yield* Console.log("Ran out of time with checks still running");

      return 124 satisfies WatchEnd;
    }

    const full = yield* ShepherdPullRequests.read(repo, number);

    if (full.state !== "OPEN") {
      yield* Console.log(`It ${full.state === "MERGED" ? "merged" : "closed"}`);

      return 0 satisfies WatchEnd;
    }

    if (head !== full.head) {
      if (head !== null)
        yield* Console.log(`New push: ${full.head.slice(0, 7)}`);

      head = full.head;
      states.clear();
      settled = 0;
    }

    for (const check of full.checksRun) {
      if (states.get(check.name) === check.state) continue;

      states.set(check.name, check.state);

      if (pendingStates.has(check.state)) continue;

      yield* Console.log(
        `${ShepherdPullRequests.failedStates.has(check.state) ? "Failed" : "Finished"}: ${check.name}, ${check.state.toLowerCase()}${check.url === null ? "" : ` ${check.url}`}`,
      );
    }

    const feedback = (yield* ShepherdPullRequests.eventsOf(
      repo,
      full,
      started,
      trust,
      now,
    )).filter((event) => event.kind !== "check" && !told.has(event.key));

    for (const event of feedback) {
      told.add(event.key);
      yield* Console.log(
        `${event.kind === "conflict" ? "Conflict" : `New ${event.kind}`}: ${event.title}${event.url === null ? "" : ` ${event.url}`}`,
      );
    }

    if (
      options.stopOn.has("review") &&
      feedback.some((event) => event.kind !== "conflict")
    ) {
      yield* Console.log("Stopped on review feedback");

      return 3 satisfies WatchEnd;
    }

    const failed = full.checksRun.some((check) =>
      ShepherdPullRequests.failedStates.has(check.state),
    );

    if (failed && options.stopOn.has("failure")) {
      yield* Console.log("Stopped on a failed check");

      return 1 satisfies WatchEnd;
    }

    const running = full.checksRun.some((check) =>
      pendingStates.has(check.state),
    );

    settled = running ? 0 : settled + 1;

    if (settled >= 2) {
      yield* Console.log(
        failed ? "Settled with failed checks" : "Settled: everything passed",
      );

      return (failed ? 1 : 0) satisfies WatchEnd;
    }

    yield* Effect.sleep(options.interval);
  }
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
