/**
 * `withTitle`, the metadata a rename sends: for a marked, top-level session
 * with a title it changes only that title, keeping every other key of the
 * metadata and every other field of the marking; for any other session it
 * says to send none, since OpenCode replaces metadata whole.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect } from "bun:test";
import { Option, type Schema } from "effect";
import { markingOfSession, withTitle } from "./meta.ts";

const others = gen.record({
  upkeepMoved: gen.option(gen.constantFrom("a", "b"), { nil: undefined }),
  custom: gen.option(gen.int({ min: 0, max: 9 }), { nil: undefined }),
});

const marking = gen.record({
  key: gen.constantFrom("k1", "k2"),
  role: gen.constantFrom("builder", "reviewer"),
  title: gen.constantFrom("Old", "Older"),
  why: gen.option(gen.constantFrom("w1", "w2"), { nil: undefined }),
  run: gen.option(gen.constantFrom("run_1"), { nil: undefined }),
});

type Fields = Readonly<Record<string, Schema.Json | undefined>>;

const defined = (value: Fields): Record<string, Schema.Json> =>
  Object.fromEntries(
    Object.entries(value).flatMap(([name, each]) =>
      each === undefined ? [] : [[name, each]],
    ),
  );

const titles = gen.constantFrom("New", "  not trimmed here  ", "Z");

propTest(
  "a marked top-level session keeps every other key and marking field, and only its title changes",
  property(
    gen.record({ other: others, mark: marking, title: titles }),
    ({ other, mark, title }, cx) => {
      const metadata = { ...defined(other), upkeep: defined(mark) };

      const next = withTitle({ parentID: null, metadata }, title);

      expect(next).toEqual({
        ...defined(other),
        upkeep: { ...defined(mark), title },
      });

      // The relay reads the new title back as the one to keep
      expect(
        Option.getOrUndefined(markingOfSession({ metadata: next }))?.title,
      ).toBe(title);

      cx.collect(Object.keys(defined(other)).length > 0 ? "siblings" : "alone");
    },
  ),
);

propTest(
  "a child, an unmarked session and a marking with no title are left alone",
  property(
    gen.record({
      other: others,
      mark: marking,
      title: titles,
      parent: gen.constantFrom("ses_parent", undefined),
    }),
    ({ other, mark, title, parent }) => {
      const metadata = { ...defined(other), upkeep: defined(mark) };

      if (parent !== undefined)
        expect(
          withTitle({ parentID: parent, metadata }, title),
        ).toBeUndefined();

      expect(
        withTitle({ parentID: null, metadata: defined(other) }, title),
      ).toBeUndefined();

      expect(
        withTitle(
          { parentID: null, metadata: { upkeep: { key: "k" } } },
          title,
        ),
      ).toBeUndefined();

      expect(withTitle({ metadata: null }, title)).toBeUndefined();
      expect(withTitle({}, title)).toBeUndefined();
    },
  ),
);
