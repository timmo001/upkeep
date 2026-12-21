/**
 * The sheet's placing rules as properties: an item lands where the Attention
 * page's rules put it, whatever else it carries. Shepherd's own item is
 * Shepherd's unless it's someone else's that still waits on a review;
 * someone else's item is never in the user's own sections; the user's own
 * item needing them beats being blocked; the ready rule needs every one of
 * its conditions; and a section sorts the same whatever order its items
 * arrive in.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  order,
  type PullRequestItem,
  type Section,
  sections,
  type SignalKind,
  statusOf,
} from "@upkeep/api/pull-requests";
import { isReady, type Placed, sectionOf } from "./classify.ts";

const day = 86_400_000;
const now = Date.parse("2026-12-18T09:00:00.000Z");
const staleDays = 14;

const kinds = [
  "review-requested",
  "changes-requested",
  "unresolved",
  "new-comment",
  "mentioned",
  "failing-checks",
  "conflicts",
  "upkeep",
  "approved",
  "ready",
  "draft",
  "unread",
  "approvable",
  "reviewable",
] as const satisfies ReadonlyArray<SignalKind>;

const asksYou: ReadonlySet<SignalKind> = new Set([
  "review-requested",
  "changes-requested",
  "unresolved",
  "new-comment",
  "mentioned",
]);

const blocking: ReadonlySet<SignalKind> = new Set([
  "failing-checks",
  "conflicts",
  "upkeep",
]);

const placed = gen.record({
  kind: gen.constantFrom("pull", "issue", "notification"),
  signals: gen.set(gen.constantFrom(...kinds)),
  labels: gen.array(
    gen.constantFrom(
      "bug",
      "In Progress",
      "needs decision",
      "Blocked",
      "On Hold",
      "future",
      "priority: 1",
    ),
    { maxLength: 3 },
  ),
  yours: gen.bool(),
  quiet: gen.bool(),
  involved: gen.bool(),
  shepherd: gen.bool(),
  decided: gen.bool(),
  noted: gen.bool(),
});

interface Generated {
  readonly kind: "pull" | "issue" | "notification";
  readonly signals: ReadonlySet<SignalKind>;
  readonly labels: ReadonlyArray<string>;
  readonly yours: boolean;
  readonly quiet: boolean;
  readonly involved: boolean;
  readonly shepherd: boolean;
  readonly decided: boolean;
  readonly noted: boolean;
}

const build = (value: Generated): Placed => ({
  kind: value.kind,
  signals: [...value.signals].map((kind) => ({ kind, detail: null })),
  labels: value.labels,
  yours: value.yours,
  activityAt: value.quiet ? now - (staleDays + 1) * day : now - day,
  involved: value.involved,
  shepherd: value.shepherd,
  decided: value.decided,
  noted: value.noted,
});

const where = (value: Generated): Section =>
  sectionOf(build(value), now, staleDays);

/** The signals that count: a reply left past the stale window has gone quiet instead. */
const counted = (value: Generated) =>
  [...value.signals].filter((kind) => !(value.quiet && kind === "new-comment"));

propTest(
  "an item Shepherd looks after is Shepherd's, unless it's someone else's still waiting on a review or approval",
  property(placed, (value, cx) => {
    const section = where({ ...value, shepherd: true });

    const waiting =
      value.signals.has("approvable") || value.signals.has("reviewable");

    cx.collect(value.yours ? "yours" : "theirs");

    expect(section === "shepherd").toBe(value.yours || !waiting);
  }),
);

propTest(
  "someone else's item is needs-you when something asks the user, else ready to approve, a decision, a review or only watched",
  property(placed, (value) => {
    const theirs = { ...value, yours: false, shepherd: false };
    const section = where(theirs);
    const present = new Set(counted(theirs));

    if (counted(theirs).some((kind) => asksYou.has(kind)))
      expect(section).toBe("needs-you");
    else if (present.has("approvable")) expect(section).toBe("approve");
    else if (present.has("reviewable"))
      expect(section).toBe(theirs.decided ? "decide" : "review");
    else expect(section).toBe("watching");
  }),
);

propTest(
  "the user's own item that needs them is needs-you before it can be blocked, going stale or in the backlog",
  property(placed, (value) => {
    const own = { ...value, yours: true, shepherd: false };

    if (
      !counted(own).some((kind) => asksYou.has(kind)) &&
      statusOf(own.labels) !== "needs decision"
    )
      return;

    expect(where(own)).toBe("needs-you");
  }),
);

propTest(
  "the user's own item with a failing check, a conflict or Upkeep needing them is blocked when nothing asks them",
  property(placed, (value) => {
    const own = { ...value, yours: true, shepherd: false };

    if (
      counted(own).some((kind) => asksYou.has(kind)) ||
      statusOf(own.labels) === "needs decision" ||
      !counted(own).some((kind) => blocking.has(kind))
    )
      return;

    expect(where(own)).toBe("blocked");
  }),
);

propTest(
  "the user's own ready pull request waits on them to merge it, unless something else places it first",
  property(placed, (value) => {
    const own = {
      ...value,
      kind: "pull" as const,
      yours: true,
      shepherd: false,
      signals: new Set<SignalKind>(["ready", ...value.signals]),
    };

    const section = where(own);
    const status = statusOf(own.labels);

    expect(["needs-you", "blocked", "backlog"]).toContain(section);

    const backlog =
      status === "blocked" ||
      status === "on hold" ||
      status === "future" ||
      (status !== "in progress" && own.signals.has("draft"));

    const stopped =
      status === "needs decision" ||
      counted(own).some((kind) => asksYou.has(kind) || blocking.has(kind));

    if (!backlog && !stopped) expect(section).toBe("needs-you");
  }),
);

const readyInput = gen.record({
  draft: gen.bool(),
  canMerge: gen.bool(),
  mergeable: gen.constantFrom("MERGEABLE", "CONFLICTING", "UNKNOWN"),
  checks: gen.constantFrom(
    undefined,
    "SUCCESS",
    "FAILURE",
    "PENDING",
    "ERROR",
    "EXPECTED",
  ),
  decision: gen.constantFrom(
    null,
    "APPROVED",
    "CHANGES_REQUESTED",
    "REVIEW_REQUIRED",
  ),
  reviewWaiting: gen.bool(),
});

propTest(
  "the ready rule needs every condition, and each one alone can stop it",
  property(readyInput, (value, cx) => {
    const ready = isReady(value);

    cx.collect(ready ? "ready" : "not ready");

    if (ready) {
      expect(value.draft).toBe(false);
      expect(value.canMerge).toBe(true);
      expect(value.mergeable).not.toBe("CONFLICTING");
      expect([undefined, "SUCCESS"]).toContain(value.checks);
      expect(["CHANGES_REQUESTED", "REVIEW_REQUIRED"]).not.toContain(
        value.decision,
      );
      expect(value.decision === "APPROVED" || !value.reviewWaiting).toBe(true);
    }

    expect(isReady({ ...value, draft: true })).toBe(false);
    expect(isReady({ ...value, canMerge: false })).toBe(false);
    expect(isReady({ ...value, mergeable: "CONFLICTING" })).toBe(false);
    expect(isReady({ ...value, checks: "FAILURE" })).toBe(false);
    expect(isReady({ ...value, decision: "CHANGES_REQUESTED" })).toBe(false);
  }),
);

propTest(
  "a green pull request the user can merge with no review asked is ready, and an approval makes it ready whoever is still asked",
  property(readyInput, (value) => {
    const clear = {
      ...value,
      draft: false,
      canMerge: true,
      mergeable: "MERGEABLE",
      checks: undefined,
      decision: null,
      reviewWaiting: false,
    };

    expect(isReady(clear)).toBe(true);
    expect(isReady({ ...clear, reviewWaiting: true })).toBe(false);

    expect(
      isReady({ ...clear, decision: "APPROVED", reviewWaiting: true }),
    ).toBe(true);
  }),
);

const sortable = gen.record({
  section: gen.constantFrom(...sections),
  items: gen.array(
    gen.record({
      activityAt: gen.int({ min: 0, max: 20 }),
      priority: gen.option(gen.int({ min: 0, max: 3 })),
      yours: gen.bool(),
      approved: gen.bool(),
      status: gen.constantFrom(null, "needs decision", "blocked", "future"),
    }),
    { minLength: 1, maxLength: 12 },
  ),
  turn: gen.int({ min: 0, max: 1000 }),
});

propTest(
  "a section sorts to the same order whichever order its items arrive in, the review queue by priority and going stale by quietest first",
  property(sortable, (value) => {
    const items = value.items.map((each, index) => ({
      url: `https://github.com/acme/thing/pull/${index}`,
      activityAt: each.activityAt,
      priority: each.priority,
      yours: each.yours,
      labels: each.status === null ? [] : [each.status],
      signals: each.approved
        ? [{ kind: "approvable" as const, detail: "approved" }]
        : [],
    })) satisfies ReadonlyArray<
      Pick<
        PullRequestItem,
        "url" | "activityAt" | "priority" | "yours" | "labels" | "signals"
      >
    >;

    const compare = order(value.section);
    const sorted = items.toSorted(compare);

    // A rotation stands in for any other arrival order
    const turn = value.turn % items.length;
    const rotated = [...items.slice(turn), ...items.slice(0, turn)];

    expect(rotated.toSorted(compare).map((each) => each.url)).toEqual(
      sorted.map((each) => each.url),
    );

    if (
      value.section === "approve" ||
      value.section === "decide" ||
      value.section === "review"
    ) {
      const ranks = sorted.map(
        (each) => each.priority ?? Number.MAX_SAFE_INTEGER,
      );

      expect(ranks).toEqual(ranks.toSorted((a, b) => a - b));
    }

    if (value.section === "stale") {
      const times = sorted.map((each) => each.activityAt);

      expect(times).toEqual(times.toSorted((a, b) => a - b));
    }
  }),
);
