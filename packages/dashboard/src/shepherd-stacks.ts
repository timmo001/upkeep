/**
 * The stacks among Shepherd's pull requests, as the Shepherd page shows
 * them: grouped and ordered the way the server takes them for a fix, with
 * each pull request's place as GitHub counts it.
 */
import type { Domain } from "@upkeep/api";

/**
 * The stacks among the pull requests, each bottom first, as the server finds
 * them for a fix: those in the same GitHub stack, in GitHub's order, and for
 * the rest, from one whose base isn't another's branch up through the one
 * that merges into its branch. A branch with more than one on it ends the
 * stack there. Only GitHub stacks, or stacks of two or more found by base.
 */
export const stacksOf = (
  prs: ReadonlyArray<Domain.ShepherdPr>,
): ReadonlyArray<ReadonlyArray<Domain.ShepherdPr>> => {
  const github = [
    ...Map.groupBy(
      prs.filter((pr) => pr.number !== null && pr.stack !== null),
      (pr) => `${pr.repo.toLowerCase()}#${pr.stack?.number ?? 0}`,
    ).values(),
  ].map((stack) =>
    stack.toSorted(
      (a, b) => (a.stack?.position ?? 0) - (b.stack?.position ?? 0),
    ),
  );

  return [...github, ...walkStacks(prs.filter((pr) => pr.stack === null))];
};

/**
 * Where a pull request sits in its stack, such as 5 of 5: GitHub's place,
 * merged pull requests below it counted, or else its place among these.
 */
export const placeIn = (
  pr: Domain.ShepherdPr,
  stack: ReadonlyArray<Domain.ShepherdPr>,
) =>
  pr.stack === null
    ? `${stack.indexOf(pr) + 1} of ${stack.length}`
    : `${pr.stack.position} of ${pr.stack.size}`;

/** Stacks found by base branch alone, for pull requests GitHub has in none. */
const walkStacks = (
  prs: ReadonlyArray<Domain.ShepherdPr>,
): ReadonlyArray<ReadonlyArray<Domain.ShepherdPr>> => {
  const open = prs.filter((pr) => pr.number !== null);

  const same = (a: Domain.ShepherdPr, b: Domain.ShepherdPr) =>
    a.repo.toLowerCase() === b.repo.toLowerCase();

  const bottoms = open.filter(
    (pr) => !open.some((other) => same(other, pr) && other.branch === pr.base),
  );

  return bottoms.flatMap((bottom) => {
    const stack = [bottom];

    for (;;) {
      const at = stack.at(-1);

      const above = open.filter(
        (pr) => at !== undefined && same(pr, at) && pr.base === at.branch,
      );

      const [only] = above;

      if (only === undefined || above.length > 1 || stack.includes(only)) break;

      stack.push(only);
    }

    return stack.length > 1 ? [stack] : [];
  });
};
