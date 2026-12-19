/**
 * Which triage issues are worth an agent's look, a pure module: new or
 * regressed issues, and on a daily sweep the ongoing ones with many events,
 * that carry a wanted hand label or a worth score from Triage's own decision
 * of at least `worthThreshold`. Noise-labelled issues are never chosen, nor
 * are those already passed on (unless they regressed after) or with a fix
 * already being worked or held. Newest first, at most five per run.
 */

/** The most findings one run makes. */
export const maxFindings = 5;

/** The labels asked for when the input names none. */
export const defaultLabels: ReadonlyArray<string> = ["worth"];

/** The worth score Triage itself takes to suggest a fix (its `TRIAGE_SUGGEST`). */
export const worthThreshold = 0.8;

/** The events an ongoing issue needs before the daily sweep takes it up. */
export const ongoingCount = 50;

/** The parts of an issue summary the choice reads. */
export interface Issue {
  readonly id: string;
  readonly state: string;
  readonly label?: string | undefined;
  readonly worth?: number | undefined;
  readonly lastSeen: number;
  readonly count: number;
}

/** What the step remembers of an issue it passed on. */
export interface Passed {
  readonly lastSeen: number;
}

const wanted = (issue: Issue, labels: ReadonlyArray<string>) =>
  issue.label !== "noise" &&
  ((issue.label !== undefined && labels.includes(issue.label)) ||
    (issue.worth !== undefined && issue.worth >= worthThreshold));

const inState = (issue: Issue, sweep: boolean) =>
  issue.state === "new" ||
  issue.state === "regressed" ||
  (sweep && issue.state === "ongoing" && issue.count >= ongoingCount);

export const select = <I extends Issue>(input: {
  readonly issues: ReadonlyArray<I>;
  readonly labels: ReadonlyArray<string>;
  readonly passed: ReadonlyMap<string, Passed>;
  /** Issues whose fix is being worked or is held. */
  readonly open: ReadonlySet<string>;
  /** Whether the daily sweep of ongoing issues is due. */
  readonly sweep: boolean;
}): ReadonlyArray<I> =>
  input.issues
    .filter((issue) => {
      if (!inState(issue, input.sweep) || !wanted(issue, input.labels))
        return false;

      if (input.open.has(issue.id)) return false;

      const before = input.passed.get(issue.id);

      return (
        before === undefined ||
        (issue.state === "regressed" && issue.lastSeen > before.lastSeen)
      );
    })
    .toSorted((a, b) => b.lastSeen - a.lastSeen || a.id.localeCompare(b.id))
    .slice(0, maxFindings);
