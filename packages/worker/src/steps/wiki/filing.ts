/**
 * What `wiki-filing` picks to land, a pure module: the oldest queued
 * proposals that can land together, up to the batch, each as one finding.
 * Proposals hold each entry as it should read now, so filing is only landing
 * them; the server's landing guard and the gate's backoff do the rest.
 */
import type { Finding } from "@upkeep/api/steps";
import type { Proposal } from "@upkeep/api/wiki/Schema";
import { nextLanding } from "@upkeep/api/wiki/landing";
import { DateTime } from "effect";

/** How many proposals one run lands unless its input says otherwise. */
export const defaultBatch = 10;

/** The input's batch when it's a positive count, else the default. */
export const batchOf = (batch: number | undefined) =>
  batch !== undefined && batch > 0 ? batch : defaultBatch;

/**
 * The oldest queued proposals first that one landing takes together, at most
 * `batch` of them: one per entry, and a whole-page one alone on its page
 * (`nextLanding`, the server's own rule). Rows that clash wait for a later
 * run, so a page with many queued rows lands one a run and never holds up
 * the pages behind it.
 */
export const oldestQueued = (
  proposals: ReadonlyArray<Proposal>,
  batch: number,
) =>
  nextLanding(
    proposals
      .filter((proposal) => proposal.state === "queued")
      .toSorted(
        (a, b) =>
          DateTime.toEpochMillis(a.at) - DateTime.toEpochMillis(b.at) ||
          a.id.localeCompare(b.id),
      ),
  ).slice(0, batch);

export const findingOf = (proposal: Proposal): Finding => ({
  key: `wiki:${proposal.id}`,
  kind: proposal.kind,
  summary: `${proposal.kind} ${proposal.path}${proposal.heading === undefined ? "" : `#${proposal.heading}`}`,
  data: {
    path: proposal.path,
    kind: proposal.kind,
    heading: proposal.heading ?? null,
  },
});

const prefix = "wiki:";

/** The proposal id a finding stands for. */
export const proposalOf = (finding: Finding) =>
  finding.key.startsWith(prefix) ? finding.key.slice(prefix.length) : undefined;
