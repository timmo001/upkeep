/**
 * What `skill-maintenance consumers` prints, as data. It prints text, so this
 * reads it line by line and refuses a line it doesn't know rather than
 * guessing: a repository's line (`owner/name: up to date (...)`,
 * `owner/name: would push to <branch>` or `owner/name: pushed to <branch>
 * (...)`), the lines under a `would push` (a `git status` line and the
 * summary of what changes), and the `[RESULT]` line it ends with. Failures
 * are on stderr, one `owner/name: failed: ...` line each.
 */
import { Result } from "effect";

export type Outcome = "up to date" | "would push" | "pushed";

export interface Consumer {
  readonly repo: string;
  readonly outcome: Outcome;
  readonly branch: string | undefined;
  /** What would change, a line each. */
  readonly details: ReadonlyArray<string>;
}

export interface Report {
  readonly consumers: ReadonlyArray<Consumer>;
  /** The `[RESULT]` line's text, when it printed one. */
  readonly result: string | undefined;
}

const repoLine = /^(?<repo>[\w.-]+\/[\w.-]+): (?<rest>.*)$/;

const detailLine =
  /^(?:(?:[ MADRCUT?!]{2}|[MADRCUT?!]) \S.*|(?:Added|Updated|Removed|Skipped, up to date|Skipped, edited in the repository|Skipped, not installed from here): .+)$/;

const outcomeOf = (rest: string) => {
  if (rest.startsWith("up to date"))
    return { outcome: "up to date", branch: undefined } as const;

  const would = /^would push to (?<branch>\S+)$/.exec(rest)?.groups?.["branch"];

  if (would !== undefined)
    return { outcome: "would push", branch: would } as const;

  const pushed = /^pushed to (?<branch>\S+)(?: \(.*\))?$/.exec(rest)?.groups?.[
    "branch"
  ];

  return pushed === undefined
    ? undefined
    : ({ outcome: "pushed", branch: pushed } as const);
};

/** The report on stdout, or the first line that isn't one it knows. */
export const parseReport = (stdout: string): Result.Result<Report, string> => {
  const consumers: Array<{
    repo: string;
    outcome: Outcome;
    branch: string | undefined;
    details: Array<string>;
  }> = [];

  let result: string | undefined;

  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;

    if (line.startsWith("[RESULT] ")) {
      result = line.slice("[RESULT] ".length);
      continue;
    }

    const groups = repoLine.exec(line)?.groups;

    if (groups !== undefined) {
      const outcome = outcomeOf(groups["rest"] ?? "");

      if (outcome === undefined)
        return Result.fail(`Unknown consumers line: ${line}`);

      consumers.push({
        repo: groups["repo"] ?? "",
        ...outcome,
        details: [],
      });

      continue;
    }

    const last = consumers.at(-1);

    if (last?.outcome === "would push" && detailLine.test(line)) {
      last.details.push(line);
      continue;
    }

    return Result.fail(`Unknown consumers line: ${line}`);
  }

  return Result.succeed({ consumers, result });
};

export interface Failed {
  readonly repo: string;
  readonly reason: string;
}

/** The repositories stderr says failed, with why. Other stderr lines are noise. */
export const parseFailures = (stderr: string): ReadonlyArray<Failed> =>
  stderr.split("\n").flatMap((line) => {
    const groups = /^(?<repo>[\w.-]+\/[\w.-]+): failed: (?<reason>.*)$/.exec(
      line,
    )?.groups;

    return groups === undefined
      ? []
      : [{ repo: groups["repo"] ?? "", reason: groups["reason"] ?? "" }];
  });

/**
 * What a sync's exit says about the run. A non-zero exit that names no failed
 * consumer is a crash, whatever it printed first; one that names failures
 * with no consumer reported is every consumer failing; the rest passed on.
 */
export const verdictOf = (input: {
  readonly exitCode: number;
  readonly failures: number;
  readonly reported: number;
}) => {
  if (input.exitCode === 0) return "synced";

  if (input.failures === 0) return "crashed";

  return input.reported === 0 ? "all failed" : "synced";
};
