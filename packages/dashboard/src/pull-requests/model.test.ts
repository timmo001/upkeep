/**
 * The Pull requests sheet's list logic, as property tests: any run of changes
 * applied one at a time is the last write of each address not removed since;
 * the groups put every shown item in exactly one place, with an item hidden
 * for good shown whatever the scope and crossover set aside only under Work;
 * a coordinator's own come first and repositories by their most pressing item;
 * stepping between neighbours visits a group in order; a label's colours are
 * always readable; the trail keeps one line for each item, newest first; and
 * only a web address becomes a link; and a detail is read once for each
 * fingerprint of its list item, never over and over.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Predicate } from "effect";
import { RepoSlug } from "@upkeep/api/ids";
import {
  PullRequestChange,
  type PullRequestItem,
  type Scope,
  sections,
} from "@upkeep/api/pull-requests";
import {
  applyChange,
  countOf,
  type Done,
  type Filters,
  forget,
  groupOf,
  groupsOf,
  type HeldDetail,
  keptFilters,
  kinds,
  labelStyle,
  linkOf,
  neighboursAmong,
  neighboursOf,
  needsRead,
  remember,
  rowsAtFirst,
  startsFolded,
  startingApproval,
  type Step,
} from "./model.ts";

const itemOf = (
  n: number,
  fields: Partial<PullRequestItem> = {},
): PullRequestItem => ({
  url: `https://github.com/acme/thing/pull/${n}`,
  kind: "pull",
  repo: RepoSlug.make("acme/thing"),
  number: n,
  title: `Item ${n}`,
  author: "someone",
  yours: false,
  work: true,
  crossover: false,
  priority: null,
  github: null,
  youActedLast: false,
  involved: true,
  activityAt: n * 1000,
  updatedAt: n * 1000,
  signals: [],
  labels: [],
  notification: null,
  fingerprint: `f${n}`,
  section: "watching",
  firstSeen: 0,
  changedAt: 0,
  hidden: false,
  hiddenForever: false,
  shepherd: null,
  ...fields,
});

const repos = ["acme/thing", "acme/other", "acme/third", "acme/fourth"];

/** A coordinator holding one of the repositories. */
const alpha = {
  name: "Alpha",
  has: (item: Pick<PullRequestItem, "repo">) => item.repo === "acme/other",
};

const itemGen = gen
  .tuple(
    gen.int({ min: 0, max: 23 }),
    gen.bool(),
    gen.bool(),
    gen.bool(),
    gen.bool(),
    gen.int({ min: 0, max: sections.length - 1 }),
    gen.int({ min: 0, max: 2 }),
    gen.int({ min: 0, max: 23 }),
    gen.bool(),
  )
  .map(([n, work, crossover, hidden, forever, section, kind, closes, bug]) =>
    itemOf(n, {
      kind: kinds[kind] ?? "pull",
      labels: bug ? ["bug"] : [],
      ...(kinds[kind] === "pull" && {
        links: [
          {
            url: itemOf(closes).url,
            repo: RepoSlug.make("acme/thing"),
            number: closes,
            title: `Item ${closes}`,
            state: "OPEN",
          },
        ],
      }),
      repo: RepoSlug.make(repos[n % repos.length] ?? "acme/thing"),
      work,
      crossover: crossover && !work,
      hidden: hidden && !forever,
      hiddenForever: forever,
      section: sections[section] ?? "watching",
      title: `Item ${n} v${section}`,
    }),
  );

const changeGen = gen
  .tuple(gen.bool(), itemGen)
  .map(([removes, item]): PullRequestChange =>
    removes
      ? PullRequestChange.cases.Remove.make({ url: item.url })
      : PullRequestChange.cases.Upsert.make({ item }),
  );

const scopes: ReadonlyArray<Scope> = ["work", "personal", "all"];

const noFilters = {
  query: "",
  repo: undefined,
  label: undefined,
  kinds: [],
} as const;

/** Any mix of filters the bar can be in. */
const filtersGen = gen
  .tuple(
    gen.int({ min: 0, max: 2 }),
    gen.int({ min: -1, max: sections.length - 1 }),
    gen.int({ min: -1, max: repos.length - 1 }),
    gen.bool(),
    gen.bool(),
    gen.bool(),
    gen.bool(),
  )
  .map(([scope, query, repo, bug, pull, issue, notification]): Filters => ({
    scope: scopes[scope] ?? "all",
    query: query < 0 ? "" : `v${query}`,
    repo: repos[repo],
    label: bug ? "bug" : undefined,
    kinds: kinds.filter((_, at) => [pull, issue, notification][at]),
  }));

propTest(
  "changes applied one by one are the last write of each address not removed since",
  property(gen.array(changeGen, { maxLength: 24 }), (changes) => {
    const expected = new Map<string, PullRequestItem>();

    for (const change of changes)
      if (Predicate.isTagged(change, "Upsert"))
        expected.set(change.item.url, change.item);
      else if (Predicate.isTagged(change, "Remove"))
        expected.delete(change.url);

    const applied = changes.reduce<ReadonlyArray<PullRequestItem>>(
      applyChange,
      [],
    );

    expect(applied.map((item) => item.url).toSorted()).toEqual(
      [...expected.keys()].toSorted(),
    );

    for (const item of applied) expect(expected.get(item.url)).toEqual(item);
  }),
);

propTest(
  "removing an address the list doesn't have hands back the same list",
  property(gen.array(changeGen, { maxLength: 12 }), (changes) => {
    const list = changes.reduce<ReadonlyArray<PullRequestItem>>(
      applyChange,
      [],
    );

    expect(
      applyChange(
        list,
        PullRequestChange.cases.Remove.make({ url: "https://nowhere" }),
      ),
    ).toBe(list);
  }),
);

propTest(
  "every item the filters let through, in any mix, is in exactly one group, under its section or its repository",
  property(
    gen.array(itemGen, { maxLength: 12 }),
    filtersGen,
    gen.bool(),
    (all, filters, fromChat) => {
      const items = [...new Map(all.map((item) => [item.url, item])).values()];
      const { scope } = filters;
      const mine = fromChat ? alpha : undefined;
      const groups = groupsOf(items, filters, mine);
      const listed = groups.flatMap((group) => group.items.map((i) => i.url));

      const expected = items.filter(
        (item) =>
          (item.hiddenForever ||
            scope === "all" ||
            (scope === "work" ? item.work || item.crossover : !item.work)) &&
          (filters.repo === undefined || item.repo === filters.repo) &&
          (filters.label === undefined ||
            item.labels.includes(filters.label)) &&
          (filters.kinds.length === 0 || filters.kinds.includes(item.kind)) &&
          (filters.query === "" || item.title.includes(filters.query)),
      );

      // No item is less visible than its own section gives it: each is listed
      // once, or is an issue under a pull request that's at least as pressing
      // and leaves it in the coordinator's repositories if it was
      const live = (item: PullRequestItem) =>
        groupOf(item, scope) === item.section;

      const carries = (pull: PullRequestItem, issue: PullRequestItem) =>
        pull.kind === "pull" &&
        live(pull) &&
        live(issue) &&
        sections.indexOf(pull.section) <= sections.indexOf(issue.section) &&
        (mine?.has(issue) !== true || mine.has(pull)) &&
        pull.links?.some((link) => link.url === issue.url) === true;

      const rows = expected.filter(
        (item) =>
          item.kind !== "issue" ||
          !expected.some((pull) => carries(pull, item)),
      );

      expect(listed.toSorted()).toEqual(rows.map((i) => i.url).toSorted());
      expect(new Set(listed).size).toEqual(listed.length);
      expect(new Set(groups.map((group) => group.id)).size).toEqual(
        groups.length,
      );

      for (const group of groups) {
        expect(group.items.length).toBeGreaterThan(0);

        for (const item of group.items) {
          const aside =
            scope === "work" && item.crossover && !item.work && !item.hidden;

          if (item.hiddenForever) expect(group.id).toEqual("hidden-forever");
          else if (item.hidden) expect(group.id).toEqual("hidden");
          else if (aside) expect(group.id).toEqual("crossover");
          else if (mine?.has(item) === true)
            expect(group.id).toEqual(`mine:${item.repo}`);
          else if (
            ["needs-you", "approve", "decide", "shepherd"].includes(
              item.section,
            )
          )
            expect(group.id).toEqual(item.section);
          else expect([`repo:${item.repo}`, "lone"]).toContain(group.id);
        }
      }
    },
  ),
);

propTest(
  "a coordinator's own come first, then what needs you, then repositories by their most pressing item, then what's set aside",
  property(
    gen.array(itemGen, { maxLength: 16 }),
    gen.bool(),
    (all, fromChat) => {
      const items = [...new Map(all.map((item) => [item.url, item])).values()];

      const groups = groupsOf(
        items,
        { ...noFilters, scope: "all" },
        fromChat ? alpha : undefined,
      );

      const place = (id: string) =>
        [
          /^mine:/,
          /^needs-you$/,
          /^approve$/,
          /^decide$/,
          /^repo:/,
          /^lone$/,
          /^shepherd$/,
          /^hidden$/,
          /^hidden-forever$/,
        ].findIndex((pattern) => pattern.test(id));

      const places = groups.map((group) => place(group.id));

      expect(places).toEqual(places.toSorted((a, b) => a - b));

      const rank = (item: PullRequestItem) => sections.indexOf(item.section);

      for (const whose of ["mine:", "repo:"]) {
        const best = groups
          .filter((group) => group.id.startsWith(whose))
          .map((group) => {
            const ranks = group.items.map(rank);

            expect(ranks).toEqual(ranks.toSorted((a, b) => a - b));

            return ranks[0] ?? 0;
          });

        expect(best).toEqual(best.toSorted((a, b) => a - b));
      }
    },
  ),
);

propTest(
  "each choice's count is how many items choosing it shows, hidden ones apart",
  property(
    gen.array(itemGen, { maxLength: 16 }),
    filtersGen,
    (all, filters) => {
      // Without links, so every item shown has a row of its own
      const items = [
        ...new Map(all.map((item) => [item.url, item])).values(),
      ].map((item): PullRequestItem => ({ ...item, links: [] }));

      const choices: ReadonlyArray<Partial<Filters>> = [
        ...scopes.map((scope) => ({ scope })),
        ...kinds.map((kind) => ({ kinds: [kind] })),
        ...repos.map((repo) => ({ repo })),
        { label: "bug" },
      ];

      for (const choice of choices)
        expect(countOf(items, filters, choice)).toEqual(
          groupsOf(items, { ...filters, ...choice })
            .flatMap((group) => group.items)
            .filter((item) => !item.hidden && !item.hiddenForever).length,
        );
    },
  ),
);

propTest(
  "a group shows its first rows, or all of them under a narrowed list",
  property(gen.array(itemGen, { maxLength: 24 }), (all) => {
    const items = [...new Map(all.map((item) => [item.url, item])).values()];
    const filters = { ...noFilters, scope: "all" as const };
    const narrowing = { ...filters, query: "item" };

    for (const group of groupsOf(items, filters, alpha)) {
      const rows = rowsAtFirst(group, filters);

      // Never one row behind a button, and never a section cut short
      expect(group.items.length - rows).not.toEqual(1);
      expect(rows).toBeGreaterThan(0);

      if (!/^(mine:|repo:|lone$)/.test(group.id))
        expect(rows).toEqual(group.items.length);
    }

    for (const group of groupsOf(items, narrowing, alpha))
      expect(rowsAtFirst(group, narrowing)).toEqual(group.items.length);
  }),
);

propTest(
  "a query keeps only the items that say every word of it",
  property(gen.array(itemGen, { maxLength: 12 }), (all) => {
    // Without links, so no issue is shown only as its pull request's line
    const items = [
      ...new Map(all.map((item) => [item.url, item])).values(),
    ].map((item): PullRequestItem => ({ ...item, links: [] }));

    const groups = groupsOf(items, {
      ...noFilters,
      scope: "all",
      query: "item 3",
    });

    for (const group of groups)
      for (const item of group.items)
        expect(item.title.toLowerCase()).toMatch(/item.*3|3.*item/);

    const kept = new Set(groups.flatMap((g) => g.items.map((i) => i.url)));

    for (const item of items)
      expect(kept.has(item.url)).toEqual(/3/.test(item.title));
  }),
);

propTest(
  "stepping from the first item through next visits its group in order",
  property(gen.array(itemGen, { maxLength: 12 }), (all) => {
    const items = [...new Map(all.map((item) => [item.url, item])).values()];
    const groups = groupsOf(items, { ...noFilters, scope: "all" });

    for (const group of groups) {
      const visited: Array<string> = [];
      let at: Step | undefined = group.items[0];

      while (at !== undefined && visited.length <= group.items.length) {
        visited.push(at.url);

        const place = neighboursOf(groups, at.url);

        expect(place?.group).toEqual(group.id);
        expect(place?.at).toEqual(visited.length);
        expect(place?.total).toEqual(group.items.length);
        at = place?.next;
      }

      expect(visited).toEqual(group.items.map((item) => item.url));
    }
  }),
);

test("a repository only watched starts folded, unless a kind is chosen", () => {
  const folded = (chosen: ReadonlyArray<"notification">) => {
    const filters = { ...noFilters, scope: "all" as const, kinds: chosen };

    return groupsOf(
      [
        itemOf(1, { kind: "notification" }),
        itemOf(2, { kind: "notification" }),
      ],
      filters,
    ).map((group) => [group.id, startsFolded(group, filters)]);
  };

  expect(folded([])).toEqual([["repo:acme/thing", true]]);
  expect(folded(["notification"])).toEqual([["repo:acme/thing", false]]);
});

propTest(
  "a label's colours are always a six-digit fill with readable ink",
  property(gen.string(), (color) => {
    const style = labelStyle(color);

    expect(style).toMatch(
      /^--label: #[0-9a-f]{6}; --label-ink: #(1f2328|ffffff)$/i,
    );
  }),
);

propTest(
  "the trail keeps one line for each item, the newest first",
  property(
    gen.array(gen.tuple(gen.int({ min: 0, max: 3 }), gen.bool()), {
      maxLength: 16,
    }),
    (steps) => {
      let trail: ReadonlyArray<Done> = [];

      for (const [n, forgets] of steps) {
        const url = `https://github.com/acme/thing/pull/${n}`;

        trail = forgets
          ? forget(trail, url)
          : remember(trail, { url, title: `Item ${n}`, did: "Approved" });
      }

      const urls = trail.map((entry) => entry.url);

      expect(new Set(urls).size).toEqual(urls.length);

      const last = steps.at(-1);

      if (last !== undefined && !last[1])
        expect(urls[0]).toEqual(
          `https://github.com/acme/thing/pull/${last[0]}`,
        );
    },
  ),
);

propTest(
  "only a web address becomes a link",
  property(gen.string(), (text) => {
    const link = linkOf(text);

    if (link !== undefined) expect(/^https?:\/\//i.test(link)).toEqual(true);
    else expect(/^https?:\/\//i.test(text)).toEqual(false);

    expect(linkOf("javascript:alert(1)")).toEqual(undefined);
    expect(linkOf("https://github.com/a/b")).toEqual("https://github.com/a/b");
  }),
);

propTest(
  "an approval starts plain for a maintainer and thanks anyone else",
  property(
    gen.constantFrom("OWNER", "MEMBER", "COLLABORATOR", "CONTRIBUTOR", "NONE"),
    gen.string({ minLength: 1, maxLength: 8 }),
    (association, author) => {
      const text = startingApproval({ author }, association);

      if (["OWNER", "MEMBER", "COLLABORATOR"].includes(association))
        expect(text).toEqual("");
      else expect(text).toEqual(`Thanks @${author}!`);
    },
  ),
);

/** The sheet's draw loop: each draw asks for the selected item's detail, and a read that ends draws again. */
const drawsUntilQuiet = (
  fingerprints: ReadonlyArray<string>,
  detailPrint: (listPrint: string) => string,
) => {
  let held: HeldDetail | undefined;
  let reads = 0;

  for (const listPrint of fingerprints) {
    // More draws than any honest sheet needs: a loop would use every one
    for (let draw = 0; draw < 50; draw++) {
      if (!needsRead(held, listPrint, false)) break;

      reads++;
      held = {
        kind: "ready",
        refreshing: false,
        asked: listPrint,
        state: { detail: { fingerprint: detailPrint(listPrint) } },
      };
    }
  }

  return reads;
};

propTest(
  "a detail is read once for each fingerprint of the list item, even when the read comes back with another",
  property(
    gen.array(gen.string({ minLength: 1, maxLength: 4 }), {
      minLength: 1,
      maxLength: 6,
    }),
    (prints) => {
      const changes = prints.filter((print, at) => print !== prints[at - 1]);

      expect(
        drawsUntilQuiet(prints, (print) => `read-${print}`),
      ).toBeLessThanOrEqual(changes.length);
    },
  ),
);

test("a read that comes back with another fingerprint is not read again, though the list still says the old one", () => {
  expect(drawsUntilQuiet(["a"], () => "b")).toEqual(1);
  expect(drawsUntilQuiet(["a", "a", "a"], () => "b")).toEqual(1);
  expect(drawsUntilQuiet(["a", "c"], () => "b")).toEqual(2);
});

test("a read is out, so it is not started again, and asking for it fresh reads a ready one again", () => {
  const out = {
    kind: "ready",
    refreshing: true,
    asked: "a",
    state: { detail: { fingerprint: "b" } },
  } satisfies HeldDetail;

  expect(needsRead({ kind: "loading" }, "a", false)).toEqual(false);
  expect(needsRead(out, "z", false)).toEqual(false);
  expect(needsRead({ ...out, refreshing: false }, "a", true)).toEqual(true);
  expect(needsRead({ kind: "failed" }, "a", false)).toEqual(false);
  expect(needsRead({ kind: "failed" }, "a", true)).toEqual(true);
});

test("a scope switch keeps a repository or label only where the new scope still has it", () => {
  const items = [
    itemOf(1, {
      work: true,
      repo: RepoSlug.make("acme/work"),
      labels: ["bug"],
    }),
    itemOf(2, {
      work: false,
      repo: RepoSlug.make("me/home"),
      labels: ["docs"],
    }),
  ];

  expect(keptFilters(items, "work", "acme/work", "bug")).toEqual({
    repo: "acme/work",
    label: "bug",
  });
  expect(keptFilters(items, "personal", "acme/work", "bug")).toEqual({
    repo: undefined,
    label: undefined,
  });
  expect(keptFilters(items, "all", "me/home", "docs")).toEqual({
    repo: "me/home",
    label: "docs",
  });
});

test("the Shepherd view steps along its own list, ends included", () => {
  const steps = [
    { url: "a", title: "A" },
    { url: "b", title: "B" },
    { url: "c", title: "C" },
  ];

  expect(neighboursAmong(steps, "b")).toEqual({
    group: "shepherd",
    heading: "Shepherd",
    at: 2,
    total: 3,
    previous: steps[0],
    next: steps[2],
  });
  expect(neighboursAmong(steps, "a")?.previous).toBeUndefined();
  expect(neighboursAmong(steps, "c")?.next).toBeUndefined();
  expect(neighboursAmong(steps, "z")).toBeUndefined();
});
