/**
 * When Shepherd marks a draft ready again: never unless a bot drafted it on a
 * request for changes and nothing is left, whatever else is true.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { blocker, draftedOn, straightAfter, type Moment } from "./Ready.ts";

const moment = gen
  .record({
    kind: gen.constantFrom<Moment["kind"]>("changes", "draft", "ready"),
    bot: gen.bool(),
    minute: gen.int({ min: 0, max: 30 }),
  })
  .map(({ kind, bot, minute }): Moment => {
    const at = minute * 60_000;

    return kind === "draft" ? { kind, bot, at } : { kind, at };
  });

propTest(
  "a draft counts only when a bot made it straight after a request for changes, with no ready since",
  property(gen.array(moment, { maxLength: 8 }), (moments, cx) => {
    const drafted = draftedOn(moments);

    cx.collect("round" in drafted ? "counts" : "doesn't");

    if (!("round" in drafted)) return;

    const newest = moments
      .filter((each) => each.kind === "draft")
      .toSorted((a, b) => a.at - b.at)
      .at(-1);

    expect(newest?.kind === "draft" && newest.bot).toBe(true);
    expect((newest?.at ?? 0) - drafted.round).toBeLessThanOrEqual(
      straightAfter,
    );
    expect(
      moments.some(
        (each) =>
          each.kind === "ready" &&
          each.at > drafted.round &&
          each.at < (newest?.at ?? 0),
      ),
    ).toBe(false);
  }),
);

propTest(
  "a draft is marked ready only when every condition holds",
  property(
    gen.record({
      drafted: gen.bool(),
      failed: gen.int({ min: 0, max: 2 }),
      unanswered: gen.int({ min: 0, max: 2 }),
      waiting: gen.bool(),
      mergeable: gen.constantFrom("MERGEABLE", "CONFLICTING", "UNKNOWN"),
    }),
    (facts, cx) => {
      const why = blocker({
        ...facts,
        drafted: facts.drafted ? { round: 0 } : { why: "a person made it" },
      });

      cx.collect(why === null ? "ready" : "stays");

      expect(why === null).toBe(
        facts.drafted &&
          facts.failed === 0 &&
          facts.unanswered === 0 &&
          !facts.waiting &&
          facts.mergeable === "MERGEABLE",
      );
    },
  ),
);

const at = (time: string) => Date.parse(time);

test("the bot's draft on a request for changes, timed as GitHub had it, counts", () => {
  const requested = at("2026-12-21T14:47:34Z");

  expect(
    draftedOn([
      { kind: "changes", at: requested },
      { kind: "draft", bot: true, at: at("2026-12-21T14:47:39Z") },
    ]),
  ).toEqual({ round: requested });
});

test("a draft that isn't the bot's for that review says why", () => {
  const review: Moment = { kind: "changes", at: 0 };

  expect(draftedOn([review])).toEqual({ why: "it was opened as a draft" });
  expect(draftedOn([review, { kind: "draft", bot: false, at: 5 }])).toEqual({
    why: "a person made it a draft",
  });
  expect(
    draftedOn([review, { kind: "draft", bot: true, at: straightAfter + 1 }]),
  ).toEqual({ why: "a bot made it a draft for something other than a review" });
  expect(
    draftedOn([
      review,
      { kind: "draft", bot: true, at: 5 },
      { kind: "ready", at: 10 },
      { kind: "draft", bot: true, at: 20 },
    ]),
  ).toEqual({ why: "a bot made it a draft again after it was marked ready" });
});
