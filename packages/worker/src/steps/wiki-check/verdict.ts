/**
 * What the researcher agent says about each page and each stale piece of
 * work, read out of the `data` of the findings it returns. A verdict that
 * doesn't decode, or names a page or work the check didn't ask about, is
 * ignored, so the agent can't stamp or rewrite anything else.
 */
import { CoordinatorId, WikiPath, WorkId } from "@upkeep/api/ids";
import type { Finding } from "@upkeep/api/steps";
import { Option, Schema } from "effect";

export const PageVerdict = Schema.Union([
  Schema.Struct({
    path: WikiPath,
    verdict: Schema.Literal("holds"),
  }),
  Schema.Struct({
    path: WikiPath,
    verdict: Schema.Literals(["wrong", "contradicts"]),
    text: Schema.String,
    heading: Schema.optionalKey(Schema.String),
    why: Schema.optionalKey(Schema.String),
  }),
]);

export type PageVerdict = typeof PageVerdict.Type;

export const WorkVerdict = Schema.Struct({
  work: WorkId,
  live: Schema.Boolean,
});

export type WorkVerdict = typeof WorkVerdict.Type;

/** What `check` leaves in a stale work finding's `data`. */
export const StaleWork = Schema.Struct({
  kind: Schema.Literal("stale-work"),
  work: WorkId,
  title: Schema.NonEmptyString,
  coordinator: CoordinatorId,
});

export type StaleWork = typeof StaleWork.Type;

const decodePage = Schema.decodeUnknownOption(PageVerdict);
const decodeWork = Schema.decodeUnknownOption(WorkVerdict);
export const decodeStale = Schema.decodeUnknownOption(StaleWork);

/** The first verdict for each page asked about, in the order it came. */
export const pageVerdicts = (
  findings: ReadonlyArray<Finding>,
  asked: ReadonlySet<string>,
) => {
  const seen = new Set<string>();
  const verdicts: Array<PageVerdict> = [];

  for (const finding of findings) {
    const verdict = decodePage(finding.data);

    if (
      Option.isSome(verdict) &&
      asked.has(verdict.value.path) &&
      !seen.has(verdict.value.path)
    ) {
      seen.add(verdict.value.path);
      verdicts.push(verdict.value);
    }
  }

  return verdicts;
};

/** What the agent said of each stale piece of work asked about. */
export const workVerdicts = (
  findings: ReadonlyArray<Finding>,
  asked: ReadonlySet<string>,
) => {
  const verdicts = new Map<string, boolean>();

  for (const finding of findings) {
    const verdict = decodeWork(finding.data);

    if (
      Option.isSome(verdict) &&
      asked.has(verdict.value.work) &&
      !verdicts.has(verdict.value.work)
    )
      verdicts.set(verdict.value.work, verdict.value.live);
  }

  return verdicts;
};
