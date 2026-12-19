/**
 * Which triage issues are chosen, as properties: only new or regressed issues
 * (and ongoing ones with many events on a sweep) with a wanted label or a
 * score of at least the threshold, never a noise-labelled one, never one
 * passed on unless it regressed after or one whose fix is open, never more
 * than five, newest first; and issues of one cause are one pick, with
 * today's Caddy flood as the live case.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { ddcutil, connectionRefused } from "./fixture.ts";
import {
  groupOf,
  maxFindings,
  ongoingCount,
  select,
  worthThreshold,
  type Issue,
  type Passed,
} from "./select.ts";

const states = ["new", "regressed", "ongoing", "quiet", "resolved", "muted"];

const issue = gen.record({
  state: gen.constantFrom(...states),
  label: gen.constantFrom("worth", "noise", "other", "none"),
  worth: gen.constantFrom(undefined, 0.1, 0.79, 0.8, 0.95),
  count: gen.constantFrom(1, ongoingCount - 1, ongoingCount, 600),
  lastSeen: gen.int({ min: 1, max: 20 }),
  passed: gen.constantFrom("never", "before", "same", "after"),
  open: gen.bool(),
});

const issues = gen.array(issue, { minLength: 0, maxLength: 14 });

const wanted = gen.constantFrom<ReadonlyArray<string>>(
  ["worth"],
  ["worth", "other"],
  ["noise"],
);

interface Made {
  readonly state: string;
  readonly label: string;
  readonly worth: number | undefined;
  readonly count: number;
  readonly lastSeen: number;
  readonly passed: "never" | keyof typeof offsets;
  readonly open: boolean;
}

const offsets = { before: -1, same: 0, after: 1 };

const build = (made: ReadonlyArray<Made>) => {
  const all = made.map((each, index): Issue => ({
    id: `i${index}`,
    fingerprint: `log|program${index}|message`,
    state: each.state,
    lastSeen: each.lastSeen,
    count: each.count,
    ...(each.label !== "none" && { label: each.label }),
    ...(each.worth !== undefined && { worth: each.worth }),
  }));

  const passed = new Map<string, Passed>();
  const open = new Set<string>();

  for (const [index, each] of made.entries()) {
    if (each.passed !== "never")
      passed.set(`i${index}`, {
        lastSeen: each.lastSeen + offsets[each.passed],
      });

    if (each.open) open.add(`i${index}`);
  }

  return { all, passed, open };
};

propTest(
  "choices are in a state, wanted by label or score, never noise, fresh, not open, at most five, newest first",
  property(issues, wanted, gen.bool(), (made, want, sweep, cx) => {
    const { all, passed, open } = build(made);
    const chosen = select({ issues: all, labels: want, passed, open, sweep });

    cx.collect(chosen.length === 0 ? "none" : "some");

    expect(chosen.length).toBeLessThanOrEqual(maxFindings);

    const eligible = (each: Issue) => {
      const before = passed.get(each.id);

      return (
        (each.state === "new" ||
          each.state === "regressed" ||
          (sweep && each.state === "ongoing" && each.count >= ongoingCount)) &&
        each.label !== "noise" &&
        ((each.label !== undefined && want.includes(each.label)) ||
          (each.worth !== undefined && each.worth >= worthThreshold)) &&
        !open.has(each.id) &&
        (before === undefined ||
          (each.state === "regressed" && each.lastSeen > before.lastSeen))
      );
    };

    for (const each of chosen) expect(eligible(each)).toBe(true);

    expect(chosen.length).toBe(
      Math.min(all.filter(eligible).length, maxFindings),
    );

    const seen = chosen.map((each) => each.lastSeen);

    expect(seen).toEqual(seen.toSorted((a, b) => b - a));
  }),
);

propTest(
  "an issue passed on is not chosen again once the passed state is what it was",
  property(issues, gen.bool(), (made, sweep) => {
    const all = made.map((each, index): Issue => ({
      id: `i${index}`,
      fingerprint: `log|program${index}|message`,
      state: each.state,
      lastSeen: each.lastSeen,
      count: each.count,
      label: "worth",
    }));

    const args = { labels: ["worth"], open: new Set<string>(), sweep };

    const first = select({ issues: all, passed: new Map(), ...args });

    const passed = new Map<string, Passed>();

    for (const each of first) passed.set(each.id, { lastSeen: each.lastSeen });

    const again = select({ issues: all, passed, ...args });
    const firstIds = new Set(first.map((each) => each.id));

    for (const each of again) expect(firstIds.has(each.id)).toBe(false);
  }),
);

propTest(
  "ongoing issues are never chosen off a sweep",
  property(issues, (made) => {
    const { all, passed, open } = build(made);

    const chosen = select({
      issues: all,
      labels: ["worth"],
      passed,
      open,
      sweep: false,
    });

    for (const each of chosen) expect(each.state).not.toBe("ongoing");
  }),
);

const causes = gen.constantFrom("a", "b", "c");

const volatile = gen.constantFrom(
  "12",
  "9001",
  "0x1f2e3d",
  "deadbeef01",
  "10.0.0.7",
);

propTest(
  "issues of one cause are one pick, the newest, carrying the rest, and a group with a fix open is skipped",
  property(
    gen.array(
      gen.record({
        cause: causes,
        noise: volatile,
        lastSeen: gen.int({ min: 1, max: 40 }),
      }),
      { minLength: 0, maxLength: 12 },
    ),
    gen.bool(),
    (made, skip, cx) => {
      const all = made.map((each, index): Issue => ({
        id: `i${index}`,
        fingerprint: `log|proxy|dial tcp ${each.noise}:${index}: refused (${each.cause})`,
        state: "new",
        lastSeen: each.lastSeen,
        count: 1,
        label: "worth",
      }));

      const args = {
        issues: all,
        labels: ["worth"],
        passed: new Map<string, Passed>(),
        open: new Set<string>(),
        sweep: false,
      };

      const picks = select(args);
      const groups = new Set(all.map((each) => groupOf(each.fingerprint)));

      cx.collect(picks.length === 0 ? "none" : "some");

      expect(picks.length).toBe(Math.min(groups.size, maxFindings));

      expect(new Set(picks.map((each) => each.group)).size).toBe(picks.length);

      for (const pick of picks) {
        const group = all.filter(
          (each) => groupOf(each.fingerprint) === pick.group,
        );

        expect(pick.also.length).toBe(group.length - 1);

        for (const other of pick.also) {
          expect(groupOf(other.fingerprint)).toBe(pick.group);
          expect(other.lastSeen).toBeLessThanOrEqual(pick.lastSeen);
          expect(other.id).not.toBe(pick.id);
        }

        expect(group.map((each) => each.id).toSorted()).toEqual(
          [pick, ...pick.also].map((each) => each.id).toSorted(),
        );
      }

      const [first] = picks;

      if (skip && first !== undefined) {
        const later = select({ ...args, openGroups: new Set([first.group]) });

        expect(later.map((each) => each.group)).not.toContain(first.group);
      }
    },
  ),
);

test("what varies per event is taken out of a message: ids, ports, addresses, numbers and hex", () => {
  const same = [
    'log|caddy|{"msg":"dial tcp <ip>:<n>: connect: connection refused","err_id":"qqbidybf3"}',
    'log|caddy|{"msg":"dial tcp 10.0.0.7:3000: connect: connection refused","err_id":"9ruaiwvbk"}',
  ];

  expect(groupOf(same[0] ?? "")).toBe(groupOf(same[1] ?? ""));

  expect(groupOf("log|app|worker 0x7f3a9c failed after 12 tries")).toBe(
    groupOf("log|app|worker 0x11 failed after 3 tries"),
  );

  expect(groupOf("log|app|failed: abcdef0123")).toBe(
    groupOf("log|app|failed: 0123456789ab"),
  );

  expect(groupOf("log|app|a")).not.toBe(groupOf("log|other|a"));
  expect(groupOf("log|app|a")).not.toBe(groupOf("log|app|b"));
  expect(groupOf("unit|upkeep-worker.service|exit-code")).toBe(
    groupOf("unit|upkeep-worker.service|exit-code"),
  );
});

test("today's Caddy connection refused flood, thirteen scored issues, is one pick: the newest, carrying the other twelve", () => {
  const issues = [...connectionRefused, ...ddcutil];

  const args = {
    issues,
    labels: ["worth"],
    passed: new Map<string, Passed>(),
    open: new Set<string>(),
    sweep: true,
  };

  const picks = select(args);

  const proxy = picks.find((each) => each.fingerprint.startsWith("log|caddy"));

  expect(picks.map((each) => each.id)).toEqual([
    "ed9b2463e9eafcd1",
    "1fa60b4967c9fa03",
    "c858b104dc2cf710",
  ]);

  expect(proxy?.also.map((each) => each.id)).toEqual([
    "42b539773fb95234",
    "b5ab56dcff8a7c38",
    "e6f797075b53af0a",
    "440b4cbc469b79e8",
    "c48bf11ef702cb6f",
    "9db6f0b2757ee7b0",
    "4b3893af54716bc1",
    "e178dc47f7941923",
    "4771b5941b3ac037",
    "4f7fe4a54d592d66",
    "dcab50ea0f17c980",
    "1a191de962de7b08",
  ]);

  expect(new Set(issues.map((each) => groupOf(each.fingerprint))).size).toBe(3);

  // Its fix is open, so another scored request of the same cause waits
  const group = proxy?.group ?? "";

  expect(
    select({ ...args, openGroups: new Set([group]) }).map((each) => each.id),
  ).toEqual(["ed9b2463e9eafcd1", "1fa60b4967c9fa03"]);
});
