/**
 * How a batch's proposals relate on a page, and what each says in a line.
 * Pure. Proposals land one after another and each replaces its `###` entry
 * (or, for a new page or one with no heading, the whole page), so ones that
 * share an entry overwrite each other and only the last survives; a cluster is
 * the set that would, and a page's chain of them is what Approve writes.
 */
import type { Written } from "./diff.ts";

/** What a proposal needs to be placed: where it goes and what it replaces. */
export interface Placed extends Written {
  readonly id: string;
  readonly path: string;
}

/** Proposals that replace the same entry, in the order they land; more than one means all but the last are lost. */
export interface Cluster<Proposal extends Placed> {
  /** The `###` entry they replace, or empty when they replace the whole page. */
  readonly key: string;
  readonly proposals: ReadonlyArray<Proposal>;
}

const entryOf = (proposal: Written) =>
  proposal.kind === "new-page" || proposal.heading === undefined
    ? ""
    : proposal.heading.replace(/^#+[ \t]*/, "").trim();

/**
 * The proposals for one page, in landing order, gathered by what they replace.
 * One that replaces the whole page also takes in every earlier proposal on the
 * page, since it overwrites what they wrote.
 */
export const clustersOf = <Proposal extends Placed>(
  proposals: ReadonlyArray<Proposal>,
): ReadonlyArray<Cluster<Proposal>> => {
  const order = new Map(proposals.map((proposal, at) => [proposal.id, at]));
  let clusters: Array<{ key: string; proposals: Array<Proposal> }> = [];

  for (const proposal of proposals) {
    const key = entryOf(proposal);

    if (key === "") {
      clusters = [
        {
          key,
          proposals: [...clusters.flatMap((each) => each.proposals), proposal],
        },
      ];

      continue;
    }

    const found = clusters.find((each) => each.key === key);

    if (found === undefined) clusters.push({ key, proposals: [proposal] });
    else found.proposals.push(proposal);
  }

  return clusters.map((each) => ({
    key: each.key,
    proposals: each.proposals.toSorted(
      (a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0),
    ),
  }));
};

/** Proposals by page, in the order each page first comes up and each page's in landing order. */
export const pagesOf = <Proposal extends Placed>(
  proposals: ReadonlyArray<Proposal>,
): ReadonlyArray<readonly [Proposal["path"], ReadonlyArray<Proposal>]> => {
  const pages = new Map<Proposal["path"], Array<Proposal>>();

  for (const proposal of proposals) {
    const page = pages.get(proposal.path);

    if (page === undefined) pages.set(proposal.path, [proposal]);
    else page.push(proposal);
  }

  return [...pages.entries()];
};

const metadata = /^kind[ \t]*:/i;

const marker = /^(?:#{1,6}|[-*+]|\d+[.)])[ \t]+/;

/** The first line of a proposal's text that says something: not blank and not `Kind:` metadata, cut to fit one line. */
export const summaryOf = (text: string, most = 160) => {
  const line =
    text
      .split("\n")
      .map((each) => each.trim())
      .find((each) => each !== "" && !metadata.test(each)) ?? "";

  const plain = line.replace(marker, "");

  return plain.length > most ? `${plain.slice(0, most - 1).trimEnd()}…` : plain;
};
