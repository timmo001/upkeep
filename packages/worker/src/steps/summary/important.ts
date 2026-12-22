/**
 * What the `daily-summary` step makes of a day, a pure module: whether the
 * day is worth a summary (a notable entry, an answered decision or a push),
 * and the findings in the order the agent after it reads them, what happened
 * without his say-so before what he asked for, each tagged with the kind of
 * change it was so the agent's prompt can differ per kind.
 */
import type { Json } from "@upkeep/api/ids";
import { Output } from "@upkeep/api/steps";
import type { LandedDecision } from "@upkeep/api/wiki/Schema";
import { Option, Schema } from "effect";

export type Section = "unasked" | "asked";

/** What a run's end row carries in its data: the outputs the run made, which `Runs.finish` writes beside its step count. */
const RunData = Schema.Struct({ outputs: Schema.Array(Output) });

const decodeRun = Schema.decodeUnknownOption(RunData);

/** The outputs a log row's data names, or none when it isn't a run's end or doesn't decode. */
export const outputsOf = (data: Json | undefined): ReadonlyArray<Output> =>
  Option.match(decodeRun(data), {
    onNone: () => [],
    onSome: (run) => run.outputs,
  });

export type Kind =
  "behaviour" | "fix" | "patch" | "decision" | "wiki-decision" | "catch-up";

/** A notable log row, with the outputs its run ended with when it was a run's. */
export interface Row {
  readonly id: string;
  readonly kind: string;
  readonly text: string;
  readonly level: "info" | "warn" | "error";
  readonly automation?: string | undefined;
  /** A change the row says it made, in its own data. */
  readonly change?: string | undefined;
  /** What a landed wiki change did to a page's decisions, from its row's data. */
  readonly decision?: LandedDecision | undefined;
  /** The wiki proposal the row is about, when it's an earlier step of one. */
  readonly proposal?: string | undefined;
  readonly outputs: ReadonlyArray<Output>;
}

/** A decision he answered today. */
export interface Answered {
  readonly id: string;
  readonly title: string;
  readonly choice?: string | undefined;
  readonly repo?: string | undefined;
}

export interface Day {
  readonly day: string;
  readonly notable: ReadonlyArray<Row>;
  readonly answered: ReadonlyArray<Answered>;
}

export interface Item {
  readonly key: string;
  readonly section: Section;
  readonly kind: Kind;
  readonly summary: string;
  readonly repo?: string | undefined;
  readonly data: Readonly<Record<string, string>>;
}

const pushes = (day: Day) =>
  day.notable.flatMap((row) => row.outputs.filter(Output.guards.Push));

/** Whether the day is worth a summary: otherwise no agent starts for it. */
export const important = (day: Day) =>
  day.notable.length > 0 || day.answered.length > 0 || pushes(day).length > 0;

const dependency =
  /\b(deps?|dependenc\w*|bump\w*|renovate|dependabot|pins?|updat\w*)\b/i;

const behaviour = /\b(breaking|new feature|behaviou?r|deprecat\w*)\b/i;

/** What sort of change a row was, from what it says about itself. */
export const kindOf = (
  row: Pick<Row, "text" | "change" | "automation">,
): Kind =>
  row.change === "behaviour" || behaviour.test(row.text)
    ? "behaviour"
    : dependency.test(row.text) || dependency.test(row.automation ?? "")
      ? "patch"
      : "fix";

const rank: Record<Section, number> = { unasked: 0, asked: 1 };

const kinds: Record<Kind, number> = {
  behaviour: 0,
  fix: 1,
  patch: 2,
  decision: 3,
  "wiki-decision": 4,
  "catch-up": 5,
};

/** What happened without his say-so first, then what he asked for; each in the order of kind, behaviour on top. */
export const arrange = (items: ReadonlyArray<Item>): ReadonlyArray<Item> =>
  items.toSorted(
    (a, b) =>
      rank[a.section] - rank[b.section] || kinds[a.kind] - kinds[b.kind],
  );

/** A landed decision change: asked for when it carries the user's words. */
const landedDecision = (
  day: string,
  row: Row,
  { path, heading, his, said, overturned, doubled }: LandedDecision,
): Item => ({
  key: `summary:${day}:${row.id}`,
  section: said === undefined ? "unasked" : "asked",
  kind: "wiki-decision",
  summary:
    doubled === undefined
      ? `${path}: ${heading}, ${his ? "a decision of yours" : "an agent's decision"}`
      : `${path}: ${heading}, a second entry took the name of your decision ${doubled.join(", ")}`,
  data: {
    text: row.text,
    path,
    heading,
    whose: his ? "the user's" : "an agent's",
    ...(said !== undefined && { quote: said.quote, where: said.where }),
    ...(overturned.length > 0 && {
      overturned: overturned
        .map((each) => `${each.heading}: ${each.text}`)
        .join("\n\n"),
    }),
    ...(doubled !== undefined && {
      doubled: `A second entry took the name of ${doubled.join(", ")}; what the user decided there isn't reworded`,
    }),
  },
});

/** The findings of a day, in order, or none when it isn't important. */
export const gather = (day: Day): ReadonlyArray<Item> => {
  if (!important(day)) return [];

  const items: Array<Item> = [];

  // A decision change that landed today is named once, by its landing
  const landed = new Set(
    day.notable.flatMap((row) =>
      row.decision === undefined ? [] : [row.decision.proposal],
    ),
  );

  for (const row of day.notable) {
    if (row.decision !== undefined) {
      items.push(landedDecision(day.day, row, row.decision));
      continue;
    }

    if (row.proposal !== undefined && landed.has(row.proposal)) continue;

    const reports = row.outputs
      .filter(Output.guards.Report)
      .filter((output) => output.id.startsWith("catch-up:"));

    for (const report of reports)
      items.push({
        key: `summary:${day.day}:${row.id}:${report.id}`,
        section: "unasked",
        kind: "catch-up",
        summary: report.title === "" ? "Catch-up" : report.title,
        data: {
          report: report.id,
          ...(report.link !== undefined && { link: report.link }),
        },
      });

    const sent = row.outputs.filter(Output.guards.Push);

    for (const push of sent)
      items.push({
        key: `summary:${day.day}:${row.id}:${push.sha}`,
        section: "unasked",
        kind: kindOf(row),
        summary: `${push.repo}: pushed ${push.sha.slice(0, 7)} to ${push.branch}`,
        repo: push.repo,
        data: { text: row.text, sha: push.sha, branch: push.branch },
      });

    if (reports.length === 0 && sent.length === 0)
      items.push({
        key: `summary:${day.day}:${row.id}`,
        section: row.kind === "work" ? "asked" : "unasked",
        kind: kindOf(row),
        summary: row.text,
        data: { text: row.text, source: row.kind },
      });
  }

  for (const answered of day.answered)
    items.push({
      key: `summary:${day.day}:${answered.id}`,
      section: "asked",
      kind: "decision",
      summary:
        answered.choice === undefined
          ? answered.title
          : `${answered.title}: ${answered.choice}`,
      repo: answered.repo,
      data: {
        title: answered.title,
        ...(answered.choice !== undefined && { choice: answered.choice }),
      },
    });

  return arrange(items);
};
