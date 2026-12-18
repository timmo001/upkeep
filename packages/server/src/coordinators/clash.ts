/**
 * Remit clashes, a pure module: two active coordinators claiming one thing.
 * The same repository (any case), an identical owner glob (any case), the same
 * path entry or the same machine clash; overlapping globs don't, because
 * `route` ranks them. A retired coordinator never clashes.
 */
import type {
  Coordinator,
  Remit,
  RemitClash,
} from "@upkeep/api/coordinators/Schema";
import type { CoordinatorId } from "@upkeep/api/ids";

interface Entry {
  readonly key: string;
  readonly entry: string;
}

const entriesOf = (remit: Remit): ReadonlyArray<Entry> => [
  ...remit.repos.map((repo) => ({
    key: `repo:${repo.toLowerCase()}`,
    entry: repo,
  })),
  ...remit.ownerGlobs.map((glob) => ({
    key: `glob:${glob.toLowerCase()}`,
    entry: glob,
  })),
  ...remit.paths.map((path) => ({
    key: `path:${path.repo.toLowerCase()}:${path.path}`,
    entry: `${path.repo} ${path.path}`,
  })),
  ...remit.machines.map((machine) => ({
    key: `machine:${machine}`,
    entry: machine,
  })),
];

/** The first entry of `remit` another active coordinator already claims, if any. */
export const firstClash = (
  coordinator: CoordinatorId,
  remit: Remit,
  others: ReadonlyArray<Coordinator>,
): Pick<RemitClash, "other" | "entry"> | undefined => {
  const mine = entriesOf(remit);

  for (const other of others) {
    if (other.id === coordinator || other.state === "retired") continue;

    const claimed = new Set(entriesOf(other.remit).map((item) => item.key));
    const hit = mine.find((item) => claimed.has(item.key));

    if (hit) return { other: other.id, entry: hit.entry };
  }

  return undefined;
};
