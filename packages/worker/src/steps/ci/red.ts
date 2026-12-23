/**
 * What a workflow run on a commit means for the `ci` step, a pure module
 * lifted from the old ci job: which run of each workflow counts, what a
 * failure notification is about, and the decision itself (`decide`): nothing
 * for another branch or a commit that isn't the head any more, or when the
 * workflow that fired it is running again, as its rerun fires once more. Each
 * workflow is judged as it finishes, whatever else still runs: one red finding
 * per failed workflow not already reported at this commit, and green only when
 * a failure was open.
 */
import { Data } from "effect";

/** A workflow run as the step reads it, whichever way it was fetched. */
export interface RunInfo {
  readonly id: number;
  readonly workflow: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly event: string;
  readonly branch: string;
  readonly attempt: number;
  readonly url: string;
}

const passed = new Set(["success", "skipped", "neutral"]);

/**
 * How the commit stands: the newest run of each workflow, so an earlier
 * attempt of it doesn't count. A workflow whose newest run is still going is
 * pending. A cancelled run was usually replaced, and dynamic runs are GitHub's
 * own jobs, such as Dependabot Updates, so neither says anything. Runs come
 * newest first. Pull request runs count only when `pullRequests` is set.
 */
export const latest = (
  runs: ReadonlyArray<RunInfo>,
  active?: ReadonlySet<string>,
  { pullRequests = false }: { readonly pullRequests?: boolean } = {},
) => {
  const seen = new Set<string>();
  const failed: Array<RunInfo> = [];
  const passing = new Set<string>();
  const pending = new Set<string>();

  for (const item of runs) {
    if (
      (!pullRequests && item.event.startsWith("pull_request")) ||
      item.event === "dynamic" ||
      item.conclusion === "cancelled" ||
      (active !== undefined && !active.has(item.workflow)) ||
      seen.has(item.workflow)
    )
      continue;

    seen.add(item.workflow);

    if (item.status !== "completed") pending.add(item.workflow);
    else if (passed.has(item.conclusion ?? "")) passing.add(item.workflow);
    else failed.push(item);
  }

  return { failed, passing, pending };
};

/**
 * The workflow and branch a CI failure notification is about, including one
 * that failed at startup or on a later attempt.
 */
export const failureOf = (title: string) => {
  const match =
    /^(.+) workflow run(?:, Attempt #\d+)? (?:failed|cancelled)(?: at startup)? for (.+) branch$/.exec(
      title,
    );

  return match === null
    ? undefined
    : { workflow: match[1] ?? "", branch: match[2] ?? "" };
};

/** A failed step that ran out of GitHub's rate limit, primary or secondary. */
export const rateLimited = /API rate limit exceeded|secondary rate limit/i;

/** How many lines before a step's `##[error]` count as what made it fail. */
export const failureLines = 10;

/** The error that ends a failed step with its exit code, saying nothing else. */
const exitTrailer =
  /^##\[error\](?:The process '.*' failed with exit code \d+|Process completed with exit code \d+)\.?$/;

const timestamp = /^\d{4}-\d\d-\d\dT[\d:.]+Z ?/;

const tidyGroup = /^##\[group\](Post |Complete job$|Set up job$)/;

/**
 * A job's raw log as lines: without timestamps, and without the groups of the
 * steps that only tidy up after a job, such as `Post Run actions/checkout`,
 * whose lines would push out the failure itself. Each line has the number of
 * the step it belongs to.
 */
const plainLines = (raw: string) => {
  const kept: Array<{ readonly text: string; readonly step: number }> = [];
  let tidy = false;
  let step = 0;

  for (const line of raw.split("\n")) {
    const text = line.replace(timestamp, "").trimEnd();

    if (text.startsWith("##[group]")) tidy = tidyGroup.test(text);

    if (tidy) {
      if (text.startsWith("##[endgroup]")) tidy = false;

      continue;
    }

    if (text.startsWith("##[endgroup]")) continue;

    if (text.startsWith("##[group]Run ")) step += 1;

    kept.push({ text: text.replace(/^##\[group\]/, ""), step });
  }

  return kept;
};

/** A job's raw log as text, as `plainLines` keeps it. */
export const plainLog = (raw: string) =>
  plainLines(raw)
    .map((line) => line.text)
    .join("\n");

/** How many lines of a failed job's log a red finding keeps. */
export const logLines = 100;

/** The end of a job's log. */
export const logTail = (raw: string) =>
  plainLog(raw)
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-logLines)
    .join("\n");

export type Decision = Data.TaggedEnum<{
  Nothing: { readonly why: string };
  Green: { readonly workflows: ReadonlyArray<string> };
  Red: { readonly failed: ReadonlyArray<RunInfo> };
}>;

export const Decision = Data.taggedEnum<Decision>();

export interface Situation {
  readonly defaultBranch: string;
  /** The default branch's head now. */
  readonly head: string;
  /** The commit the event was about. */
  readonly sha: string;
  /** The runs on `sha`, newest first. */
  readonly runs: ReadonlyArray<RunInfo>;
  /** Only this workflow, when the input names one. */
  readonly workflow?: string | undefined;
  /** The workflow whose completion fired the run, when an event fired it. */
  readonly fired?: string | undefined;
  /** The workflows with an open failure, each with the commit it was reported at. */
  readonly open: ReadonlyMap<string, string>;
}

const short = (sha: string) => sha.slice(0, 7);

/** What the step does about a commit's runs, from what was read of them. */
export const decide = (situation: Situation): Decision => {
  const { sha, head, defaultBranch, open } = situation;

  const onBranch = situation.runs.filter(
    (run) =>
      run.branch === defaultBranch &&
      (situation.workflow === undefined || run.workflow === situation.workflow),
  );

  if (onBranch.length === 0)
    return Decision.Nothing({ why: `no runs on ${defaultBranch}` });

  if (head !== sha)
    return Decision.Nothing({ why: `superseded by ${short(head)}` });

  const { failed, passing, pending } = latest(onBranch);

  // The workflow that fired the run completed, so a newer run of it going on
  // is a rerun whose own completion fires again.
  if (situation.fired !== undefined && pending.has(situation.fired))
    return Decision.Nothing({ why: `${situation.fired} is running again` });

  if (failed.length === 0) {
    const closing = [...passing].filter((workflow) => open.has(workflow));

    return closing.length === 0
      ? Decision.Nothing({
          why:
            pending.size > 0
              ? `nothing failed yet, ${[...pending].toSorted().join(", ")} still running`
              : "green, with no open failure",
        })
      : Decision.Green({ workflows: closing.toSorted() });
  }

  const fresh = failed.filter((run) => open.get(run.workflow) !== sha);

  return fresh.length === 0
    ? Decision.Nothing({ why: `already reported at ${short(sha)}` })
    : Decision.Red({ failed: fresh });
};

export type Red = Data.TaggedEnum<{
  Limited: {};
  Red: { readonly failed: ReadonlyArray<RunInfo> };
}>;

export const Red = Data.taggedEnum<Red>();

/**
 * Whether a failed job's log only ran out of GitHub's rate limit: each
 * `##[error]` in it names the limit, on its own line or in the few lines
 * before it. A mention anywhere else, such as a passing test's name, isn't
 * what failed. A step's closing exit-code error says nothing of its own, so
 * it needs no limit near it when an earlier error in the same step named one,
 * as `actions/checkout`'s does after its cleanup.
 */
const limitedLog = (raw: string) => {
  const lines = plainLines(raw);

  const errors = lines.flatMap((line, index) =>
    line.text.startsWith("##[error]") ? [index] : [],
  );

  const named = (index: number) =>
    lines
      .slice(Math.max(0, index - failureLines), index + 1)
      .some((line) => rateLimited.test(line.text));

  return (
    errors.length > 0 &&
    errors.every(
      (index) =>
        named(index) ||
        (exitTrailer.test(lines[index]?.text ?? "") &&
          errors.some(
            (earlier) =>
              earlier < index &&
              lines[earlier]?.step === lines[index]?.step &&
              named(earlier),
          )),
    )
  );
};

/**
 * A red run whose failed jobs all ran out of GitHub's rate limit is nothing to
 * fix and is tried again later, not a finding.
 */
export const redOrLimited = (
  failed: ReadonlyArray<RunInfo>,
  logs: ReadonlyArray<string>,
): Red =>
  logs.length > 0 && logs.every(limitedLog)
    ? Red.Limited()
    : Red.Red({ failed });
