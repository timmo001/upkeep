/**
 * The picker's pull requests and issues, a heading for each repository and
 * kind: the current coordinator's own first, then the rest, each with the most
 * pressing first. Plain functions of what was read.
 */
import { route } from "@upkeep/api/coordinators/route";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import type { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import {
  order,
  sections,
  type OpenItem,
  type PullRequestItem,
  type Section,
} from "@upkeep/api/pull-requests";

export interface Listed {
  readonly url: string;
  readonly kind: "pull" | "issue";
  readonly repo: RepoSlug;
  readonly number: number | null;
  readonly title: string;
  readonly draft: boolean;
  /** Its section on the sheet; one only the account's read found has none. */
  readonly section: Section | undefined;
  readonly author: string | null;
}

export interface Heading {
  readonly repo: RepoSlug;
  readonly kind: Listed["kind"];
  readonly items: ReadonlyArray<Listed>;
  /** The coordinator's own of this repository and kind are headed higher up. */
  readonly rest: boolean;
}

/**
 * Whose a repository's items are, by the server's routing rule. An
 * `integration: <name>` label stands for that component's path, so a
 * coordinator holding the path has the item.
 */
export const holdersOf = (coordinators: ReadonlyArray<Coordinator>) => {
  const active = coordinators.filter((each) => each.state === "active");

  const routed = (repo: RepoSlug, path?: string) =>
    route({
      subject: { repo, ...(path !== undefined && { path }) },
      coordinators: active,
      openWork: [],
    });

  return (
    repo: RepoSlug,
    labels: ReadonlyArray<string> = [],
  ): ReadonlyArray<CoordinatorId> => {
    const byPath = labels.flatMap((label) => {
      const name = /^integration:\s*(\S+)$/i.exec(label)?.[1];

      if (name === undefined) return [];

      const found = routed(repo, `homeassistant/components/${name}`);

      return found.by === "repo-path" ? [found.coordinator] : [];
    });

    return byPath.length > 0 ? byPath : [routed(repo).coordinator];
  };
};

type Entry =
  | { readonly sheet: PullRequestItem; readonly open?: undefined }
  | { readonly sheet?: undefined; readonly open: OpenItem };

const listed = ({ sheet, open }: Entry): Listed | undefined => {
  if (open !== undefined)
    return {
      url: open.url,
      kind: open.kind,
      repo: open.repo,
      number: open.number,
      title: open.title,
      draft: open.draft,
      section: undefined,
      author: open.author,
    };

  if (sheet.kind === "notification") return undefined;

  return {
    url: sheet.url,
    kind: sheet.kind,
    repo: sheet.repo,
    number: sheet.number,
    title: sheet.title,
    draft: sheet.signals.some((signal) => signal.kind === "draft"),
    section: sheet.section,
    author: sheet.author,
  };
};

/** The sheet's items by section and its order, then the rest by newest. */
const pressing = (a: Entry, b: Entry) => {
  if (a.sheet !== undefined && b.sheet !== undefined)
    return (
      sections.indexOf(a.sheet.section) - sections.indexOf(b.sheet.section) ||
      order(a.sheet.section)(a.sheet, b.sheet)
    );

  if (a.open !== undefined && b.open !== undefined)
    return b.open.updatedAt - a.open.updatedAt;

  return a.sheet === undefined ? 1 : -1;
};

/** Repositories by their most pressing item, each with its pull requests, then its issues. */
const headed = (entries: ReadonlyArray<Entry>): ReadonlyArray<Heading> => {
  const repos = Map.groupBy(
    entries.toSorted(pressing).flatMap((entry) => listed(entry) ?? []),
    (item) => item.repo,
  );

  return [...repos].flatMap(([repo, items]) =>
    (["pull", "issue"] as const).flatMap((kind) => {
      const own = items.filter((item) => item.kind === kind);

      return own.length === 0 ? [] : [{ repo, kind, items: own, rest: false }];
    }),
  );
};

export const byRepository = (input: {
  readonly pulls: ReadonlyArray<PullRequestItem>;
  readonly open: ReadonlyArray<OpenItem>;
  readonly coordinators: ReadonlyArray<Coordinator>;
  readonly coordinator: CoordinatorId | undefined;
}) => {
  const holders = holdersOf(input.coordinators);

  const isMine = (item: PullRequestItem | OpenItem) =>
    input.coordinator !== undefined &&
    input.coordinators.length > 0 &&
    holders(item.repo, item.labels).includes(input.coordinator);

  const kept = input.pulls.filter((item) => item.kind !== "notification");
  const known = new Set(kept.map((item) => item.url));

  const shown = kept.filter((item) => !item.hidden && !item.hiddenForever);

  const mine = headed([
    ...shown.filter(isMine).map((sheet) => ({ sheet })),
    // What the sheet doesn't have of the coordinator's own repositories
    ...input.open
      .filter((item) => !known.has(item.url) && isMine(item))
      .map((open) => ({ open })),
  ]);

  return {
    mine,
    others: headed(
      shown.filter((item) => !isMine(item)).map((sheet) => ({ sheet })),
    ).map((heading): Heading => ({
      repo: heading.repo,
      kind: heading.kind,
      items: heading.items,
      rest: mine.some(
        (own) => own.repo === heading.repo && own.kind === heading.kind,
      ),
    })),
  };
};
