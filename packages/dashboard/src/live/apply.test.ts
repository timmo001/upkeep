/**
 * The page's Live list, as property tests: any run of `LiveChange`s applied
 * one at a time gives what the server's snapshot would after them (the last
 * write of each key that wasn't removed since, longest running first), and a
 * `Remove` of a key the list doesn't have hands back the same list.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  AutomationId,
  CheckId,
  CoordinatorId,
  RepoSlug,
  RunId,
  SessionId,
} from "@upkeep/api/ids";
import { LiveChange, LiveItem } from "@upkeep/api/live/Schema";
import { DateTime } from "effect";
import { applyChange, before, keyOf } from "./apply.ts";

const coordinator = CoordinatorId.make("upkeep");

const itemOf = (kind: number, n: number, since: number, why: string) => {
  const common = {
    coordinator,
    why,
    since: DateTime.makeUnsafe(since * 60_000),
  };

  switch (kind) {
    case 0:
      return LiveItem.cases.Session.make({
        ...common,
        session: SessionId.make(`s${n}`),
        title: "Worker",
        role: "builder",
        state: "running",
      });
    case 1:
      return LiveItem.cases.Run.make({
        ...common,
        run: RunId.make(`r${n}`),
        automation: AutomationId.make("noop"),
      });
    default:
      return LiveItem.cases.Check.make({
        ...common,
        check: CheckId.make(`c${n}`),
        name: "mise run test",
        repo: RepoSlug.make("timmo001/upkeep"),
      });
  }
};

// A few keys and times, so the same key is written and removed again and
// two items share a time
const changeGen = gen
  .tuple(
    gen.bool(),
    gen.int({ min: 0, max: 2 }),
    gen.int({ min: 0, max: 2 }),
    gen.int({ min: 0, max: 3 }),
  )
  .map(([removes, kind, n, since]) =>
    removes
      ? LiveChange.cases.Remove.make({ key: keyOf(itemOf(kind, n, 0, "")) })
      : LiveChange.cases.Upsert.make({ item: itemOf(kind, n, since, "") }),
  );

const numbered = (changes: ReadonlyArray<LiveChange>) =>
  changes.map((change, index) =>
    LiveChange.guards.Upsert(change)
      ? LiveChange.cases.Upsert.make({
          item: Object.assign({}, change.item, { why: `change ${index}` }),
        })
      : change,
  );

propTest(
  "changes applied one by one are the snapshot after them",
  property(gen.array(changeGen, { maxLength: 24 }), (changes) => {
    const all = numbered(changes);

    const expected = new Map<string, LiveItem>();

    for (const change of all) {
      if (LiveChange.guards.Upsert(change))
        expected.set(keyOf(change.item), change.item);
      else expected.delete(change.key);
    }

    const applied = all.reduce<ReadonlyArray<LiveItem>>(applyChange, []);

    expect(applied.map((item) => [keyOf(item), item.why])).toEqual(
      [...expected.values()]
        .toSorted(before)
        .map((item) => [keyOf(item), item.why]),
    );
  }),
);

propTest(
  "removing a key the list doesn't have changes nothing",
  property(gen.array(changeGen, { maxLength: 12 }), (changes) => {
    const applied = numbered(changes).reduce<ReadonlyArray<LiveItem>>(
      applyChange,
      [],
    );

    const unknown = LiveChange.cases.Remove.make({ key: "session:nobody" });

    expect(applyChange(applied, unknown)).toBe(applied);
  }),
);
