/**
 * What `hass-scan` writes up, a pure module: the findings' data (one section
 * of the scan), the report Markdown put together from them and the change
 * since the last scan, the per-release history the cursor keeps, the wiki page
 * rewritten with the counts per release, and the log line for a scan.
 */
import { Schema } from "effect";
import {
  compareRuns,
  signed,
  type RunChanges,
  RunSnapshot,
  SectionSnapshot,
} from "./scan.ts";

/** How many releases the page and the cursor remember. */
export const historyCap = 50;

export const Release = Schema.Struct({
  ref: Schema.NonEmptyString,
  at: Schema.String,
  /** Files still taking `hass` at the ref. */
  holding: Schema.Int,
});

export type Release = typeof Release.Type;

/** What `check` keeps in the finding for one section, so `act` needs no second scan. */
export const SectionFinding = Schema.Struct({
  id: Schema.NonEmptyString,
  title: Schema.String,
  headline: Schema.String,
  body: Schema.String,
  missing: Schema.Array(Schema.String),
  holding: Schema.Int,
  snapshot: SectionSnapshot,
});

export type SectionFinding = typeof SectionFinding.Type;

/** The last scan: what the next one compares with. */
export const Last = Schema.Struct({
  ref: Schema.NonEmptyString,
  snapshot: RunSnapshot,
  history: Schema.Array(Release),
});

export type Last = typeof Last.Type;

/** The history with this release added, or replacing the one at the same ref, newest last. */
export const record = (
  history: ReadonlyArray<Release>,
  release: Release,
): ReadonlyArray<Release> =>
  [...history.filter((each) => each.ref !== release.ref), release].slice(
    -historyCap,
  );

export const snapshotOf = (
  at: string,
  sections: ReadonlyArray<SectionFinding>,
): RunSnapshot => ({
  at,
  sections: Object.fromEntries(
    sections.map((section) => [section.id, section.snapshot]),
  ),
});

export const logLine = (input: {
  readonly ref: string;
  readonly holding: number;
  readonly previous: Release | undefined;
}) =>
  input.previous === undefined
    ? `${input.ref}: ${input.holding} files still take hass (first scan)`
    : `${input.ref}: ${input.holding} files still take hass (${signed(input.holding - input.previous.holding)} since ${input.previous.ref})`;

const plural = (count: number, word: string, many = `${word}s`) =>
  `${count} ${count === 1 ? word : many}`;

/** The report: a headline, any checked file that's missing, then one fold per section. */
export const renderReport = (input: {
  readonly title: string;
  readonly sections: ReadonlyArray<SectionFinding>;
  readonly changes: RunChanges;
}) => {
  const missing = input.sections.flatMap((section) => section.missing);

  const blocks: Array<string> = [
    `# ${input.title}`,
    input.sections.map((section) => section.headline).join("; "),
  ];

  if (missing.length > 0)
    blocks.push(
      `:::warning\n${plural(missing.length, "checked file is", "checked files are")} missing: ${missing.join(", ")}.\n:::`,
    );

  for (const section of input.sections) {
    const change = input.changes?.[section.id];
    const lines = [section.body];

    if (change !== undefined && Object.keys(change.counts).length > 0)
      lines.push(
        "",
        `Since last run: ${Object.entries(change.counts)
          .map(
            ([key, count]) =>
              `${key} ${count.before} -> ${count.after} (${signed(count.after - count.before)})`,
          )
          .join(", ")}`,
      );

    blocks.push(
      `<details>\n<summary>${section.title}</summary>\n\n${lines.join("\n")}\n\n</details>`,
    );
  }

  return blocks.join("\n\n");
};

export const changesSince = (
  last: Last | undefined,
  current: RunSnapshot,
): RunChanges => compareRuns(last?.snapshot, current);

/** The page as it should read now: the counts per release, newest first, then the latest scan. */
export const pageText = (input: {
  readonly repo: string;
  readonly history: ReadonlyArray<Release>;
  readonly markdown: string;
}) =>
  [
    `# ${input.repo} hass migration`,
    "",
    "| Release | Scanned | Files still taking hass |",
    "| --- | --- | --- |",
    ...input.history
      .toReversed()
      .map(
        (each) => `| ${each.ref} | ${each.at.slice(0, 10)} | ${each.holding} |`,
      ),
    "",
    input.markdown,
  ].join("\n");
