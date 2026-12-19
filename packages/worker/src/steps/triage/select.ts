/**
 * Which triage issues are worth an agent's look, a pure module: new or
 * regressed issues, and on a daily sweep the ongoing ones with many events,
 * that carry a wanted hand label or a worth score from Triage's own decision
 * of at least `worthThreshold`. Noise-labelled issues are never chosen, nor
 * are those already passed on (unless they regressed after) or with a fix
 * already being worked or held. Issues of one cause count as one: the same
 * program or unit with the same message once ids, ports, addresses, numbers
 * and hex are normalised (a proxy refusing connections, with a fingerprint
 * of its own per request). The newest of a group is its pick, carrying the
 * rest, and a group with a fix open is skipped. Newest first, at most five
 * per run.
 */
import { programOf } from "./owner.ts";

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
  readonly fingerprint: string;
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

/** An issue taken for its group, and the other issues of that group it stands for. */
export type Picked<I extends Issue> = I & {
  readonly group: string;
  readonly also: ReadonlyArray<I>;
};

/** What a fingerprint's message comes to with what varies per event taken out. */
const normalised = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/<[^<>]*>/g, "#")
    .replaceAll(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g,
      "#",
    )
    .replaceAll(/\b0x[0-9a-f]+\b/g, "#")
    .replaceAll(/\b(?=[0-9a-f]*\d)[0-9a-f]{6,}\b/g, "#")
    .replaceAll(/\d+/g, "#")
    .replaceAll(/#(?:[#.:\-/\s]*#)+/g, "#")
    .replaceAll(/\s+/g, " ")
    .trim();

/** The message of a `log|program|message` fingerprint: a structured log's own `msg` when it has one, else all of it. */
const messageOf = (fingerprint: string) => {
  const text = fingerprint.split("|").slice(2).join("|");

  return /"msg":"((?:[^"\\]|\\.)*)"/.exec(text)?.[1] ?? text;
};

/** The key issues of one cause share: their program or unit, and their message normalised. */
export const groupOf = (fingerprint: string) =>
  `${programOf(fingerprint) ?? fingerprint.split("|")[0] ?? ""}|${normalised(messageOf(fingerprint))}`;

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
  /** The groups of the issues whose fix is being worked or is held. */
  readonly openGroups?: ReadonlySet<string>;
  /** Whether the daily sweep of ongoing issues is due. */
  readonly sweep: boolean;
}): ReadonlyArray<Picked<I>> => {
  const chosen = input.issues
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
    .toSorted((a, b) => b.lastSeen - a.lastSeen || a.id.localeCompare(b.id));

  const groups = new Map<string, Array<I>>();

  for (const issue of chosen) {
    const key = groupOf(issue.fingerprint);

    groups.set(key, [...(groups.get(key) ?? []), issue]);
  }

  return [...groups.entries()]
    .filter(([key]) => !input.openGroups?.has(key))
    .flatMap(([group, [pick, ...also]]) =>
      pick === undefined ? [] : [{ ...pick, group, also }],
    )
    .slice(0, maxFindings);
};
