/**
 * Which triage issues are worth an agent's look, a pure module: new or
 * regressed issues carrying one of the wanted labels, leaving out those
 * already passed on unless they regressed after, newest first, at most five
 * per run.
 */

/** The most findings one run makes. */
export const maxFindings = 5;

/** The labels asked for when the input names none. */
export const defaultLabels: ReadonlyArray<string> = ["worth"];

/** The parts of an issue summary the choice reads. */
export interface Issue {
  readonly id: string;
  readonly state: string;
  readonly label?: string | undefined;
  readonly lastSeen: number;
}

/** What the step remembers of an issue it passed on. */
export interface Passed {
  readonly lastSeen: number;
}

export const select = <I extends Issue>(input: {
  readonly issues: ReadonlyArray<I>;
  readonly labels: ReadonlyArray<string>;
  readonly passed: ReadonlyMap<string, Passed>;
}): ReadonlyArray<I> =>
  input.issues
    .filter((issue) => {
      if (issue.state !== "new" && issue.state !== "regressed") return false;

      if (issue.label === undefined || !input.labels.includes(issue.label))
        return false;

      const before = input.passed.get(issue.id);

      return (
        before === undefined ||
        (issue.state === "regressed" && issue.lastSeen > before.lastSeen)
      );
    })
    .toSorted((a, b) => b.lastSeen - a.lastSeen || a.id.localeCompare(b.id))
    .slice(0, maxFindings);
