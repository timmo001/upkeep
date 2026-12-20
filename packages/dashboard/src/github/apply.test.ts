/**
 * GitHub's rows on the page, as property tests: any run of `AttentionChange`s
 * applied one at a time gives the list of the last write of each `url` that
 * wasn't removed since, asking-you rows first then the most recent; and
 * removing a `url` the list doesn't have hands back the same list.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import { AttentionChange, type AttentionItem } from "@upkeep/api/github/Schema";
import { DateTime } from "effect";
import { applyChange, before, linkOf, merged } from "./apply.ts";

const coordinator = CoordinatorId.make("upkeep");

const itemOf = (
  n: number,
  asksYou: boolean,
  minutes: number,
  title: string,
) => ({
  repo: RepoSlug.make("timmo001/upkeep"),
  kind: "pull-request" as const,
  number: n,
  title,
  url: `https://github.com/timmo001/upkeep/pull/${n}`,
  state: "open",
  asksYou,
  coordinator,
  updatedAt: DateTime.makeUnsafe(minutes * 60_000),
});

// A few urls and times, so one url is written and removed again and two rows
// share a time
const changeGen = gen
  .tuple(
    gen.bool(),
    gen.int({ min: 0, max: 3 }),
    gen.bool(),
    gen.int({ min: 0, max: 3 }),
  )
  .map(([removes, n, asksYou, minutes]) =>
    removes
      ? AttentionChange.cases.Remove.make({
          coordinator,
          url: itemOf(n, false, 0, "").url,
        })
      : AttentionChange.cases.Upsert.make({
          item: itemOf(n, asksYou, minutes, ""),
        }),
  );

const numbered = (changes: ReadonlyArray<AttentionChange>) =>
  changes.map((change, index) =>
    AttentionChange.guards.Upsert(change)
      ? AttentionChange.cases.Upsert.make({
          item: { ...change.item, title: `change ${index}` },
        })
      : change,
  );

propTest(
  "changes applied one by one are the list after them",
  property(gen.array(changeGen, { maxLength: 24 }), (changes) => {
    const all = numbered(changes);
    const expected = new Map<string, AttentionItem>();

    for (const change of all) {
      if (AttentionChange.guards.Upsert(change))
        expected.set(change.item.url, change.item);
      else expected.delete(change.url);
    }

    const applied = all.reduce<ReadonlyArray<AttentionItem>>(applyChange, []);

    expect(applied.map((item) => [item.url, item.title])).toEqual(
      [...expected.values()]
        .toSorted(before)
        .map((item) => [item.url, item.title]),
    );
  }),
);

propTest(
  "removing a url the list doesn't have changes nothing",
  property(gen.array(changeGen, { maxLength: 12 }), (changes) => {
    const applied = numbered(changes).reduce<ReadonlyArray<AttentionItem>>(
      applyChange,
      [],
    );

    const unknown = AttentionChange.cases.Remove.make({
      coordinator,
      url: "https://github.com/nobody/nothing/pull/9",
    });

    expect(applyChange(applied, unknown)).toBe(applied);
  }),
);

const schemes = ["javascript:", "data:", "vbscript:", "file:", "ftp:"];

propTest(
  "rows read from several coordinators are one list: a row for each url, the last read winning, in the page's order",
  property(
    gen.array(
      gen.tuple(
        gen.int({ min: 0, max: 3 }),
        gen.bool(),
        gen.int({ min: 0, max: 3 }),
      ),
      { maxLength: 16 },
    ),
    (reads) => {
      const items = reads.map(([n, asksYou, minutes], index) =>
        itemOf(n, asksYou, minutes, `read ${index}`),
      );

      const expected = new Map<string, AttentionItem>();

      for (const item of items) expected.set(item.url, item);

      expect(merged(items).map((item) => [item.url, item.title])).toEqual(
        [...expected.values()]
          .toSorted(before)
          .map((item) => [item.url, item.title]),
      );
    },
  ),
);

propTest(
  "only a web address becomes a link",
  property(
    gen.tuple(gen.int({ min: 0, max: 4 }), gen.int({ min: 0, max: 999 })),
    ([which, n]) => {
      const web = `https://github.com/timmo001/upkeep/pull/${n}`;

      expect(linkOf(web)).toEqual(web);
      expect(linkOf(web.replace("https:", "http:"))).toEqual(
        web.replace("https:", "http:"),
      );
      expect(linkOf(`${schemes[which] ?? "javascript:"}alert(${n})`)).toEqual(
        undefined,
      );
      expect(linkOf(`not a url ${n}`)).toEqual(undefined);
    },
  ),
);
