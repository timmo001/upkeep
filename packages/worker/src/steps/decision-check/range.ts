/**
 * What `decision-check` gathers, a pure module: the range a recap covers and
 * the decisions inside it. A decision outside the range is never gathered,
 * and an empty range finds nothing. The step adapts the services' rows into
 * the plain shapes here, with times as epoch milliseconds.
 */

const day = 24 * 60 * 60 * 1000;

export interface Range {
  readonly from: number;
  readonly to: number;
}

/** The range ending at `now` and reaching back a day, or seven. */
export const rangeOf = (now: number, length: "day" | "week"): Range => ({
  from: now - (length === "day" ? 1 : 7) * day,
  to: now,
});

export const within = (at: number, range: Range) =>
  at >= range.from && at <= range.to;

/**
 * The UTC days that touch the range, plus one on each side, which the log's
 * own local days may spill into; the log's entries are cut to the range after.
 */
export const daysOf = (range: Range) => {
  const first = Math.floor(range.from / day) - 1;
  const last = Math.floor(range.to / day) + 1;

  return Array.from({ length: last - first + 1 }, (_, index) =>
    new Date((first + index) * day).toISOString().slice(0, 10),
  );
};

export interface HeldDecision {
  readonly id: string;
  readonly title: string;
  readonly kind: string;
  readonly state: string;
  readonly choices: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
  }>;
  readonly answer?: {
    readonly choice?: string | undefined;
    readonly text?: string | undefined;
    readonly at: number;
    readonly decidedBy?: object | undefined;
  };
}

export interface WikiDecisions {
  readonly path: string;
  readonly updatedAt: number;
  readonly decisions: ReadonlyArray<{
    readonly heading: string;
    readonly text: string;
    readonly his: boolean;
  }>;
}

export interface LogRow {
  readonly id: string;
  readonly kind: string;
  readonly notable: boolean;
  readonly text: string;
  readonly at: number;
}

/** One decision gathered, wherever it was found. */
export interface Gathered {
  readonly id: string;
  readonly source: "held" | "wiki" | "log";
  readonly text: string;
  readonly at: number;
  readonly path?: string;
  readonly held?: string;
}

export const gather = (input: {
  readonly range: Range;
  readonly held: ReadonlyArray<HeldDecision>;
  readonly pages: ReadonlyArray<WikiDecisions>;
  readonly log: ReadonlyArray<LogRow>;
}): ReadonlyArray<Gathered> => {
  const { range } = input;

  const answered = input.held.flatMap((item): Array<Gathered> => {
    const answer = item.answer;

    if (
      item.kind !== "decision" ||
      item.state !== "answered" ||
      answer === undefined ||
      // An agent's own answer isn't his decision
      answer.decidedBy !== undefined ||
      !within(answer.at, range)
    )
      return [];

    const chosen =
      item.choices.find((choice) => choice.id === answer.choice)?.label ??
      answer.choice;

    const said = [chosen, answer.text]
      .filter((part) => part !== undefined && part !== "")
      .join(": ");

    return [
      {
        id: `held:${item.id}`,
        source: "held",
        text: said === "" ? item.title : `${item.title}: ${said}`,
        at: answer.at,
        held: item.id,
      },
    ];
  });

  const written = input.pages.flatMap((page) =>
    within(page.updatedAt, range)
      ? page.decisions
          .filter((decision) => decision.his)
          .map((decision): Gathered => ({
            id: `wiki:${page.path}#${decision.heading}`,
            source: "wiki",
            text: `${decision.heading}: ${decision.text}`,
            at: page.updatedAt,
            path: page.path,
          }))
      : [],
  );

  const talked = input.log
    .filter(
      (row) =>
        row.notable &&
        (row.kind === "talk" || row.kind === "work") &&
        within(row.at, range),
    )
    .map((row): Gathered => ({
      id: `log:${row.id}`,
      source: "log",
      text: row.text,
      at: row.at,
    }));

  const seen = new Set<string>();

  return [...answered, ...written, ...talked]
    .filter((each) => {
      if (seen.has(each.id)) return false;

      seen.add(each.id);

      return true;
    })
    .toSorted((a, b) => a.at - b.at || a.id.localeCompare(b.id));
};
