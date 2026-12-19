/**
 * Small helpers over findings that drift and the steps beside it share.
 */
import type { Finding } from "@upkeep/api/steps";
import type { Json } from "@upkeep/api/ids";

/** The same finding with other data, for one that passes through a step and picks up a reason. */
export const withData = (finding: Finding, data: Json): Finding => ({
  key: finding.key,
  summary: finding.summary,
  data,
  ...(finding.kind !== undefined && { kind: finding.kind }),
  ...(finding.repo !== undefined && { repo: finding.repo }),
});
