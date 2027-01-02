/**
 * The pure freshness rule: whether running a check again would tell anything
 * new. A GitHub pass on the commit counts only for the names the `ciChecks`
 * setting lists under a workflow that passed; failures are never skipped; a
 * full pass is fresh for 24 hours at the same inputs and a fast one for the
 * session that ran it. It takes everything as values so it can be
 * property-tested.
 */
import {
  type Check,
  type FreshQuery,
  Freshness,
  Ran,
} from "@upkeep/api/checks/Schema";
import type { CiChecks } from "@upkeep/api/infra/Schema";
import { DateTime } from "effect";

const day = 24 * 60 * 60 * 1000;

/** Oldest first: by when it started, then by id. */
const byStart = (a: Check, b: Check) =>
  DateTime.toEpochMillis(a.startedAt) - DateTime.toEpochMillis(b.startedAt) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const newest = (checks: ReadonlyArray<Check>) =>
  checks.toSorted(byStart).at(-1);

const ended = (check: Check) =>
  DateTime.toEpochMillis(check.endedAt ?? check.startedAt);

const stale = (reason: (typeof Freshness.cases.Stale)["Type"]["reason"]) =>
  Freshness.cases.Stale.make({ reason });

/**
 * The GitHub pass that counts for the query's name: the newest row of the
 * workflows listed as running it, once none of their rows is anything but
 * passed. GitHub rows are named `ci:` and the workflow.
 */
const githubPass = (
  query: FreshQuery,
  onCommit: ReadonlyArray<Check>,
  workflows: CiChecks[string],
) => {
  const running = onCommit.filter(
    (check) =>
      Ran.guards.Ci(check.ran) &&
      workflows[check.name.slice("ci:".length)]?.includes(query.name),
  );

  return running.every((check) => check.state === "passed")
    ? newest(running)
    : undefined;
};

export const fresh = (
  query: FreshQuery,
  checks: ReadonlyArray<Check>,
  now: DateTime.Utc,
  ciChecks?: CiChecks,
): Freshness => {
  const onCommit = checks.filter(
    (check) => check.repo === query.repo && check.commit === query.commit,
  );

  const ci = githubPass(query, onCommit, ciChecks?.[query.repo] ?? {});

  if (ci !== undefined) return Freshness.cases.Fresh.make({ check: ci });

  const finished = onCommit
    .filter((check) => check.name === query.name && check.state !== "running")
    .toSorted(byStart);

  const latest = finished.at(-1);

  if (latest === undefined) return stale("never-ran");

  if (latest.state === "failed") return stale("failed");

  const sameInputs = finished.filter(
    (check) => check.state === "passed" && check.inputs === query.inputs,
  );

  if (sameInputs.length === 0) return stale("inputs-changed");

  if (query.speed === "full") {
    const recent = newest(
      sameInputs.filter(
        (check) => DateTime.toEpochMillis(now) - ended(check) <= day,
      ),
    );

    return recent === undefined
      ? stale("older-than-24h")
      : Freshness.cases.Fresh.make({ check: recent });
  }

  const session = newest(
    sameInputs.filter(
      (check) =>
        Ran.guards.Session(check.ran) && check.ran.session === query.session,
    ),
  );

  return session === undefined
    ? stale("other-session")
    : Freshness.cases.Fresh.make({ check: session });
};
