/**
 * Property tests of the pure freshness rule over generated check histories:
 * a failed latest check is never fresh, a full pass older than 24 hours never
 * is, a fast pass from another session never is, a CI pass covers a name only
 * where the list says a passed workflow runs it, and changing the inputs alone
 * turns a fresh answer into `inputs-changed`.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Check, FreshQuery, Freshness, Ran } from "@upkeep/api/checks/Schema";
import { RunId, SessionId } from "@upkeep/api/ids";
import { DateTime, Schema } from "effect";
import { fresh } from "./fresh.ts";

const repo = "timmo001/upkeep";
const commit = "a".repeat(40);
const now = DateTime.makeUnsafe("2026-12-18T12:00:00.000Z");
const hour = 60 * 60 * 1000;

const decode = Schema.decodeUnknownSync(Check);
const decodeQuery = Schema.decodeUnknownSync(FreshQuery);

const rans = {
  s1: Ran.cases.Session.make({
    session: Schema.decodeUnknownSync(SessionId)("s1"),
  }),
  s2: Ran.cases.Session.make({
    session: Schema.decodeUnknownSync(SessionId)("s2"),
  }),
  run: Ran.cases.Run.make({ run: Schema.decodeUnknownSync(RunId)("run_1") }),
  ci: Ran.cases.Ci.make({ url: "https://example.test/run/1" }),
};

interface Spec {
  readonly name: string;
  readonly inputs: string;
  readonly speed: "fast" | "full";
  readonly ran: keyof typeof rans;
  readonly state: "running" | "passed" | "failed";
  /** How long before `now` it ended, in ms. */
  readonly endedAgo: number;
  readonly duration: number;
}

const ago = (ms: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(DateTime.toEpochMillis(now) - ms));

const make = (spec: Spec, index: number): Check => {
  const base = {
    id: `chk_${String(index).padStart(3, "0")}`,
    repo,
    commit,
    name: spec.name,
    kind: "test",
    speed: spec.speed,
    inputs: spec.inputs,
    ran: rans[spec.ran],
    state: spec.state,
    summary: "",
    startedAt: ago(spec.endedAgo + spec.duration),
  };

  return decode(
    spec.state === "running" ? base : { ...base, endedAt: ago(spec.endedAgo) },
  );
};

const spec = (kinds: ReadonlyArray<Spec["ran"]>) =>
  gen.record({
    name: gen.constantFrom("a", "b"),
    inputs: gen.constantFrom("i1", "i2"),
    speed: gen.constantFrom("fast", "full"),
    ran: gen.constantFrom(...kinds),
    state: gen.constantFrom("running", "passed", "failed"),
    endedAgo: gen.int({ min: 1000, max: 72 * hour }),
    duration: gen.int({ min: 0, max: 2 * hour }),
  });

const history = (kinds: ReadonlyArray<Spec["ran"]>) =>
  gen.array(spec(kinds), { maxLength: 7 });

const nonCi = ["s1", "s2", "run"] as const;

const query = gen.record({
  name: gen.constantFrom("a", "b"),
  inputs: gen.constantFrom("i1", "i2"),
  speed: gen.constantFrom("fast", "full"),
  session: gen.option(gen.constantFrom("s1", "s2")),
});

const asQuery = (q: {
  readonly name: string;
  readonly inputs: string;
  readonly speed: "fast" | "full";
  readonly session: string | undefined | null;
}): FreshQuery => {
  const base = {
    repo,
    commit,
    name: q.name,
    speed: q.speed,
    inputs: q.inputs,
  };

  return decodeQuery(
    q.session === undefined || q.session === null
      ? base
      : { ...base, session: q.session },
  );
};

const checksOf = (specs: ReadonlyArray<Spec>) => specs.map(make);

const stale = (reason: (typeof Freshness.cases.Stale)["Type"]["reason"]) =>
  Freshness.cases.Stale.make({ reason });

propTest(
  "a failed latest check is never fresh, whatever passed before it",
  property(history(nonCi), query, (specs, q) => {
    const failed: Spec = {
      name: q.name,
      inputs: q.inputs,
      speed: q.speed,
      ran: "s1",
      state: "failed",
      endedAgo: 500,
      duration: 100,
    };

    const running: Spec = { ...failed, state: "running", endedAgo: 0 };

    const answer = fresh(
      asQuery(q),
      checksOf([...specs, failed, running]),
      now,
    );

    expect(answer).toEqual(stale("failed"));
  }),
);

propTest(
  "a full pass that ended more than 24 hours ago is never fresh",
  property(history(nonCi), query, (specs, q) => {
    const old = specs.map((item): Spec => ({
      ...item,
      endedAgo: item.endedAgo + 24 * hour,
    }));

    const answer = fresh(asQuery({ ...q, speed: "full" }), checksOf(old), now);

    expect(Freshness.guards.Stale(answer)).toBe(true);
  }),
);

propTest(
  "a full answer that is fresh is a passed check at the same inputs within 24 hours",
  property(history(nonCi), query, (specs, q) => {
    const answer = fresh(
      asQuery({ ...q, speed: "full" }),
      checksOf(specs),
      now,
    );

    if (!Freshness.guards.Fresh(answer)) return;

    expect(answer.check.state).toBe("passed");
    expect(answer.check.inputs).toBe(q.inputs);
    expect(answer.check.name).toBe(q.name);
    expect(
      DateTime.toEpochMillis(now) -
        DateTime.toEpochMillis(answer.check.endedAt ?? answer.check.startedAt),
    ).toBeLessThanOrEqual(24 * hour);
  }),
);

propTest(
  "a fast pass from another session is never fresh",
  property(history(nonCi), query, (specs, q) => {
    const elsewhere = specs.map((item): Spec =>
      item.ran === "s2" ? { ...item, ran: "s1" } : item,
    );

    const answer = fresh(
      asQuery({ ...q, speed: "fast", session: "s2" }),
      checksOf(elsewhere),
      now,
    );

    expect(Freshness.guards.Stale(answer)).toBe(true);
  }),
);

propTest(
  "a fast pass is never fresh for a query with no session",
  property(history(nonCi), query, (specs, q) => {
    const answer = fresh(
      asQuery({ ...q, speed: "fast", session: undefined }),
      checksOf(specs),
      now,
    );

    expect(Freshness.guards.Stale(answer)).toBe(true);
  }),
);

const workflow = gen.constantFrom("CI", "Deploy events", "Nightly");

const names = gen.array(gen.constantFrom("a", "b"), { maxLength: 2 });

/** What each workflow of the query's repository, or of another, is listed as running. */
const listed = gen.record({
  repo: gen.constantFrom(repo, "timmo001/other"),
  workflows: gen.record({
    CI: gen.option(names),
    "Deploy events": gen.option(names),
    Nightly: gen.option(names),
  }),
});

propTest(
  "a GitHub pass counts only for a name listed under a workflow that passed, with none of them failed or running",
  property(
    history(["s1", "run", "ci"]),
    gen.array(workflow, { minLength: 7, maxLength: 7 }),
    listed,
    query,
    (specs, workflows, list, q) => {
      // CI checks are named for their workflow, as GitHub's are
      const checks = checksOf(
        specs.map((item, index) =>
          item.ran === "ci"
            ? { ...item, name: `ci:${workflows[index]}` }
            : item,
        ),
      );

      const runs = Object.fromEntries(
        Object.entries(list.workflows).flatMap(([name, ran]) =>
          ran === null || ran === undefined ? [] : [[name, ran]],
        ),
      );

      const covering = checks.filter(
        (check) =>
          Ran.guards.Ci(check.ran) &&
          list.repo === repo &&
          runs[check.name.slice(3)]?.includes(q.name),
      );

      const answer = fresh(asQuery(q), checks, now, { [list.repo]: runs });

      if (
        covering.length > 0 &&
        covering.every((check) => check.state === "passed")
      ) {
        expect(Freshness.guards.Fresh(answer)).toBe(true);

        if (Freshness.guards.Fresh(answer)) {
          expect(covering).toContainEqual(answer.check);
        }

        return;
      }

      // Otherwise GitHub says nothing, and local checks count as they would without it
      expect(answer).toEqual(
        fresh(
          asQuery(q),
          checks.filter((check) => !Ran.guards.Ci(check.ran)),
          now,
        ),
      );
    },
  ),
);

propTest(
  "a name with no finished check has never run",
  property(history(nonCi), query, (specs, q) => {
    const others = specs.filter(
      (item) => item.name !== q.name || item.state === "running",
    );

    expect(fresh(asQuery(q), checksOf(others), now)).toEqual(
      stale("never-ran"),
    );
  }),
);

propTest(
  "changing the inputs alone turns a fresh answer into inputs-changed",
  property(history(nonCi), query, (specs, q) => {
    const checks = checksOf(specs);

    if (!Freshness.guards.Fresh(fresh(asQuery(q), checks, now))) return;

    expect(fresh(asQuery({ ...q, inputs: "i3" }), checks, now)).toEqual(
      stale("inputs-changed"),
    );
  }),
);
