/**
 * The import's plan as properties: every legacy table has exactly one
 * disposition, only the tables that keep rows name a destination and each
 * destination is a real service operation, raw logs are kept only for failed
 * or needs-you runs inside the seven days, delivery ids only inside the two,
 * and a table the plan doesn't know is exported, never imported.
 */
import { describe, expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { secretColumns } from "./export.ts";
import {
  deliveryDays,
  entryIsOpen,
  keepsDelivery,
  keepsRaw,
  noteIsCurrent,
  operations,
  planOf,
  plans,
  rawLogDays,
  runKind,
} from "./plan.ts";

const day = 24 * 60 * 60 * 1000;

const now = 1_800_000_000_000;

const states = [
  "queued",
  "running",
  "heal-waiting",
  "healing",
  "retrying",
  "with-agent",
  "failed",
  "needs-you",
  "fix-pushed",
  "healed",
  "parked",
  "github-down",
  "ok",
  "up-to-date",
  "skipped",
  "done",
] as const;

const state = gen.constantFrom(...states);

describe("the plan's tables", () => {
  test("each table has one disposition", () => {
    const names = plans.map((each) => each.table);

    expect(new Set(names).size).toBe(names.length);
  });

  test("only the tables that keep rows name where they go", () => {
    for (const each of plans)
      if (each.disposition === "export-drop" || each.disposition === "drop")
        expect(each.into).toEqual([]);
      else expect(each.into.length).toBeGreaterThan(0);
  });

  test("every destination is an operation of a service, or the landing", () => {
    const known = new Set(
      Object.entries(operations).flatMap(([service, names]) =>
        names.map((name) => `${service}.${name}`),
      ),
    );

    for (const each of plans)
      for (const destination of each.into)
        expect(destination === "landing" || known.has(destination)).toBe(true);
  });

  test("the secret tables are exported without their secrets, never imported", () => {
    for (const table of ["tokens", "inbox_pairings", "push_vapid"]) {
      expect(planOf(table).disposition).toBe("export-drop");
      expect(secretColumns.get(table)?.length).toBeGreaterThan(0);
    }

    // The push subscriptions are subscribed again, so their keys never leave in an export
    expect(secretColumns.get("push_subscriptions")).toEqual(["p256dh", "auth"]);
  });

  test("only runs roll up", () => {
    expect(
      plans
        .filter((each) => each.disposition === "roll-up")
        .map((each) => each.table),
    ).toEqual(["runs"]);
  });

  propTest(
    "a table the plan doesn't know is exported, never imported",
    property(gen.string({ minLength: 1, maxLength: 12 }), (name) => {
      if (plans.some((each) => each.table === name)) return;

      const plan = planOf(name);

      expect(plan.disposition).toBe("export-drop");
      expect(plan.into).toEqual([]);
    }),
  );
});

describe("the row rules", () => {
  propTest(
    "a raw log is kept only for a failed or needs-you run inside the seven days",
    property(state, gen.int({ min: 0, max: 20 * day }), (each, age) => {
      const kept = keepsRaw({ state: each, at: now - age }, now);

      expect(kept).toBe(
        (each === "failed" || each === "needs-you") && age < rawLogDays * day,
      );
    }),
  );

  propTest(
    "a delivery id is kept only inside the two days",
    property(gen.int({ min: 0, max: 10 * day }), (age) => {
      expect(keepsDelivery(now - age, now)).toBe(age < deliveryDays * day);
    }),
  );

  propTest(
    "a run is unfinished, notable or routine, and an unfinished one is never routine",
    property(state, gen.int({ min: 0, max: 3 }), (each, attention) => {
      const kind = runKind({ state: each, attention });

      if (
        [
          "queued",
          "running",
          "heal-waiting",
          "healing",
          "retrying",
          "with-agent",
        ].includes(each)
      )
        expect(kind).toBe("unfinished");
      else if (
        [
          "failed",
          "needs-you",
          "fix-pushed",
          "healed",
          "parked",
          "github-down",
        ].includes(each)
      )
        expect(kind).toBe("notable");
      else if (attention > 0) expect(kind).toBe("notable");
      else expect(kind).toBe("routine");
    }),
  );

  propTest(
    "only a needs that wasn't dismissed is open",
    property(
      gen.constantFrom("needs", "release", "update", "drift", "fix", "commit"),
      gen.constantFrom<number | null>(null, 1_700_000_000_000),
      (kind, dismissed) => {
        expect(entryIsOpen({ kind, dismissed_at: dismissed })).toBe(
          kind === "needs" && dismissed === null,
        );
      },
    ),
  );

  propTest(
    "a note is current unless it expired or was marked stale",
    property(
      gen.constantFrom<number | null>(null, now - day, now + day),
      gen.constantFrom<number | null>(null, now - day),
      (expires, stale) => {
        expect(
          noteIsCurrent({ expires_at: expires, stale_at: stale }, now),
        ).toBe(stale === null && (expires === null || expires > now));
      },
    ),
  );
});
