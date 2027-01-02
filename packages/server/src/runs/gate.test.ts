/**
 * Property tests of the pure gate: an off automation is refused for every
 * firing kind; a parked repository is refused for every firing that names it
 * and no other; an echo of a push Upkeep made is refused and the same push
 * from anyone else isn't; coalescing merges only into a run that hasn't
 * started, and head-sha never across commits; a release burst, in any order, ends on
 * its highest stable release; by-hand and Try it firings are never
 * merged, deferred or backed off; backoff grows with consecutive failures and
 * never reaches past an hour after the newest; and firings alone queue no
 * more than 12 runs in any hour, except a machine's first-party update, which
 * is never held back for firing often; and repo coalescing merges deferred
 * schedule firings when the definition's steps name the repository.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction, anti-slop-effect/no-manual-tag-comparison -- the tests spell firings, steps and decisions as plain data and read replies by tag */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { RunId } from "@upkeep/api/ids";
import type { Fired, GateDecision } from "@upkeep/api/runs/Schema";
import { DateTime, Duration } from "effect";
import {
  automationOf,
  firedOf,
  github,
  parkOf,
  runOf,
  shaOf,
} from "./fixtures.ts";
import {
  gate,
  type GateInput,
  isSerial,
  overlaps,
  takesTurns,
  supersedes,
} from "./gate.ts";
import { workTime } from "./schedule.ts";

const utc = DateTime.zoneMakeOffset(0);

const calendar = workTime(
  { days: ["mon", "tue", "wed", "thu", "fri"], start: "07:00", end: "22:00" },
  utc,
);

/** A Monday at midday: work time. */
const now = DateTime.makeUnsafe("2026-12-14T12:00:00.000Z");

const minutes = (value: number) => Duration.minutes(value);

const at = (value: number) => DateTime.addDuration(now, minutes(value));

const repo = "timmo001/upkeep";

const input = (overrides: Partial<GateInput> = {}): GateInput => ({
  automation: automationOf(),
  fired: github({ sha: shaOf(1) }),
  parks: [],
  open: [],
  tried: new Set(),
  pushedBy: new Set(),
  failures: [],
  queuedLastHour: [],
  now,
  workTime: calendar,
  ...overrides,
});

const firings = {
  schedule: firedOf({
    _tag: "Schedule",
    cron: "0 * * * *",
    due: "2026-12-14T12:00:00.000Z",
  }),
  push: github({ event: "push", sha: shaOf(1) }),
  workflow: github({ event: "workflow_run", sha: shaOf(1), workflow: "ci" }),
  upkeep: firedOf({ _tag: "Upkeep", event: "release.found", repo }),
  byHand: firedOf({ _tag: "ByHand", by: "cli", repo }),
  tryIt: firedOf({ _tag: "TryIt", repo }),
} as const satisfies Record<string, Fired>;

type Kind = keyof typeof firings;

const kinds = [
  "schedule",
  "push",
  "workflow",
  "upkeep",
  "byHand",
  "tryIt",
] as const satisfies ReadonlyArray<keyof typeof firings>;

const named = kinds.filter((kind) => kind !== "schedule");
const wanted: ReadonlyArray<Kind> = ["byHand", "tryIt"];

const refusal = (decision: GateDecision) =>
  decision._tag === "Refused" ? decision.reason : undefined;

const iso = DateTime.formatIso;

propTest(
  "an off automation is refused for every firing kind, by hand and Try it included, whatever else is true",
  property(
    gen.constantFrom(...kinds),
    gen.bool(),
    gen.int({ min: 0, max: 5 }),
    (kind, parked, failures) => {
      const decision = gate(
        input({
          automation: automationOf({}, false),
          fired: firings[kind],
          parks: parked ? [parkOf({})] : [],
          failures: Array.from({ length: failures }, () => now),
        }),
      );

      expect(refusal(decision)).toBe("off");
    },
  ),
);

propTest(
  "a parked repository is refused for every firing that names it, scoped to its automation or all, and a firing for another repository isn't",
  property(
    gen.constantFrom(...named),
    gen.constantFrom("all", "this", "other"),
    gen.constantFrom("forever", "future", "past"),
    (kind, scope, until) => {
      const park = parkOf({
        ...(scope !== "all" && {
          automation: scope === "this" ? "noop" : "other",
        }),
        ...(until !== "forever" && {
          until: until === "future" ? iso(at(30)) : iso(at(-30)),
        }),
      });

      const decision = gate(input({ fired: firings[kind], parks: [park] }));

      expect(refusal(decision) === "parked").toBe(
        scope !== "other" && until !== "past",
      );

      const elsewhere = gate(
        input({
          fired: firings[kind],
          parks: [parkOf({ repo: "timmo001/other" })],
        }),
      );

      expect(refusal(elsewhere)).not.toBe("parked");
    },
  ),
);

test("a by-hand or try-it firing naming its repository only in its bindings is still refused when that repository is parked", () => {
  for (const tag of ["ByHand", "TryIt"] as const) {
    const fired = firedOf(
      tag === "ByHand"
        ? { _tag: "ByHand", by: "cli", bindings: { repo } }
        : { _tag: "TryIt", bindings: { repo } },
    );

    const decision = gate(input({ fired, parks: [parkOf({})] }));

    expect(refusal(decision)).toBe("parked");
  }
});

test("a schedule has no repository and is never parked", () => {
  const decision = gate(
    input({ fired: firings.schedule, parks: [parkOf({})] }),
  );

  expect(decision._tag).toBe("Queued");
});

propTest(
  "a push echo of any run in pushedBy is refused, the same push from an unknown run isn't, and a workflow_run is never an own push",
  property(
    gen.int({ min: 1, max: 6 }),
    gen.int({ min: 0, max: 5 }),
    (known, extra) => {
      const ids = Array.from({ length: known + extra }, (_, index) =>
        RunId.make(`run_${index}`),
      );

      const pushedBy = new Set(ids.slice(0, known));
      const echo = ids[0] ?? RunId.make("run_0");

      expect(
        refusal(
          gate(
            input({
              fired: github({ event: "push", sha: shaOf(1), madeBy: echo }),
              pushedBy,
            }),
          ),
        ),
      ).toBe("own push");

      expect(
        refusal(
          gate(
            input({
              fired: github({
                event: "push",
                sha: shaOf(1),
                madeBy: "run_unknown",
              }),
              pushedBy,
            }),
          ),
        ),
      ).toBeUndefined();

      expect(
        refusal(
          gate(
            input({
              fired: github({
                event: "workflow_run",
                sha: shaOf(1),
                madeBy: echo,
              }),
              pushedBy,
            }),
          ),
        ),
      ).toBeUndefined();
    },
  ),
);

propTest(
  "coalescing merges only into a queued or deferred run with the same key",
  property(
    gen.constantFrom("head-sha", "repo", "release-burst"),
    gen.constantFrom("queued", "deferred", "leased", "running"),
    gen.bool(),
    (coalesce, state, same) => {
      const decision = gate(
        input({
          automation: automationOf({ coalesce }),
          fired: github({
            event: coalesce === "head-sha" ? "workflow_run" : "release",
            sha: shaOf(1),
          }),
          open: [
            runOf({
              id: "run_open",
              state,
              bindings:
                coalesce === "head-sha"
                  ? { repo, sha: shaOf(same ? 1 : 2) }
                  : { repo: same ? repo : "timmo001/other" },
            }),
          ],
        }),
      );

      expect(decision._tag === "Merged").toBe(
        same && (state === "queued" || state === "deferred"),
      );
    },
  ),
);

propTest(
  "a release burst, in whatever order it arrives, ends on its highest stable release, or its highest prerelease when it has none",
  property(
    gen.array(
      gen.tuple(gen.int({ min: 0, max: 9 }), gen.int({ min: 0, max: 3 })),
      {
        minLength: 1,
        maxLength: 12,
      },
    ),
    (releases) => {
      // A minor version, and 0 for its stable release or n for its rc.n
      const tagOf = ([minor, rc]: readonly [number, number]) =>
        rc === 0 ? `v1.${minor}.0` : `v1.${minor}.0-rc.${rc}`;

      const bindingsOf = (release: readonly [number, number]) => ({
        package: repo,
        version: tagOf(release),
        payload: { prerelease: release[1] !== 0 },
      });

      const carried = releases
        .slice(1)
        .reduce(
          (current, release) =>
            supersedes(current, bindingsOf(release))
              ? bindingsOf(release)
              : current,
          bindingsOf(releases[0] ?? [0, 0]),
        );

      const stable = releases.filter(([, rc]) => rc === 0);

      const best = (stable.length > 0 ? stable : releases).reduce((a, b) =>
        b[0] > a[0] || (b[0] === a[0] && b[1] > a[1]) ? b : a,
      );

      expect(carried.version).toBe(tagOf(best));
    },
  ),
);

test("a release of another package, or with no version, never replaces the one a burst carries", () => {
  const current = { package: "a", version: "v1.0.0" };

  expect(supersedes(current, { package: "b", version: "v2.0.0" })).toBe(false);
  expect(supersedes(current, { package: "a" })).toBe(false);
  expect(supersedes(current, { package: "a", version: "v1.0.1" })).toBe(true);
});

propTest(
  "by-hand and Try it firings are never merged, deferred or backed off",
  property(
    gen.constantFrom(...wanted),
    gen.constantFrom("none", "head-sha", "release-burst", "repo"),
    gen.constantFrom("work-time", "overnight", "any-time"),
    gen.int({ min: 0, max: 14 }),
    gen.int({ min: 0, max: 14 }),
    (kind, coalesce, when, failures, recent) => {
      const decision = gate(
        input({
          automation: automationOf({ coalesce, when }),
          fired: firings[kind],
          open: [runOf({ id: "run_open", bindings: { repo, sha: shaOf(1) } })],
          failures: Array.from({ length: failures }, () => now),
          queuedLastHour: Array.from({ length: recent }, () => now),
          workTime: workTime({ days: [], start: "07:00", end: "22:00" }, utc),
        }),
      );

      expect(decision).toEqual({ _tag: "Queued" });
    },
  ),
);

const untilOf = (decision: GateDecision) =>
  decision._tag === "Deferred" ? decision.until : now;

propTest(
  "deferral grows with consecutive failures and never reaches past an hour after the newest",
  property(
    gen.int({ min: 0, max: 60 }),
    gen.int({ min: 1, max: 16 }),
    (newestAgo, count) => {
      const newest = at(-newestAgo);

      const until = (failures: number) =>
        untilOf(
          gate(
            input({
              automation: automationOf(),
              failures: Array.from({ length: failures }, (_, index) =>
                DateTime.subtractDuration(newest, minutes(index * 3)),
              ),
            }),
          ),
        );

      const cap = DateTime.addDuration(newest, Duration.hours(1));
      let before = until(1);

      for (let failures = 2; failures <= count; failures++) {
        const next = until(failures);

        expect(DateTime.isGreaterThanOrEqualTo(next, before)).toBe(true);

        before = next;
      }

      expect(DateTime.isLessThanOrEqualTo(until(count), cap)).toBe(true);
    },
  ),
);

test("backoff doubles from five minutes and waits for the newest failure's own time", () => {
  const newest = at(-1);

  const decision = (failures: number) =>
    gate(
      input({
        failures: Array.from({ length: failures }, () => newest),
      }),
    );

  expect(decision(1)).toEqual({
    _tag: "Deferred",
    until: DateTime.addDuration(newest, minutes(5)),
  });

  expect(decision(3)).toEqual({
    _tag: "Deferred",
    until: DateTime.addDuration(newest, minutes(20)),
  });

  expect(decision(10)).toEqual({
    _tag: "Deferred",
    until: DateTime.addDuration(newest, minutes(60)),
  });

  expect(gate(input({ failures: [at(-30)] }))).toEqual({ _tag: "Queued" });
});

propTest(
  "firings alone queue no more than 12 runs in any hour",
  { maxRuns: 40, timeout: 20_000 },
  property(
    gen.array(gen.int({ min: 0, max: 150 }), { maxLength: 60 }),
    (offsets) => {
      const times = offsets.toSorted((a, b) => a - b);
      const created: Array<number> = [];
      const queued: Array<number> = [];

      for (const minute of times) {
        const here = at(minute);

        const decision = gate(
          input({
            now: here,
            fired: github({ event: "push", sha: shaOf(minute) }),
            queuedLastHour: created.flatMap((time) =>
              time > minute - 60 ? [at(time)] : [],
            ),
          }),
        );

        if (decision._tag === "Queued") queued.push(minute);

        if (decision._tag === "Queued" || decision._tag === "Deferred")
          created.push(minute);
      }

      for (const start of queued)
        expect(
          queued.filter((time) => time >= start && time < start + 60).length,
        ).toBeLessThanOrEqual(12);
    },
  ),
);

test("a time the definition doesn't allow is deferred to the next one it does", () => {
  const night = DateTime.makeUnsafe("2026-12-14T23:00:00.000Z");
  const weekend = DateTime.makeUnsafe("2026-12-19T12:00:00.000Z");

  expect(
    gate(
      input({ automation: automationOf({ when: "work-time" }), now: night }),
    ),
  ).toEqual({
    _tag: "Deferred",
    until: DateTime.makeUnsafe("2026-12-15T07:00:00.000Z"),
  });

  expect(
    gate(
      input({ automation: automationOf({ when: "work-time" }), now: weekend }),
    ),
  ).toEqual({
    _tag: "Deferred",
    until: DateTime.makeUnsafe("2026-12-21T07:00:00.000Z"),
  });

  expect(
    gate(input({ automation: automationOf({ when: "overnight" }) })),
  ).toEqual({
    _tag: "Deferred",
    until: DateTime.makeUnsafe("2026-12-14T22:00:00.000Z"),
  });
});

test("a firing never merges into a held run, such as a waiting Try it one, but still merges into another waiting run", () => {
  const automation = automationOf({ coalesce: "repo" });

  const held = runOf({ id: "run_tried", hold: true, bindings: { repo } });

  expect(gate(input({ automation, open: [held] }))).toEqual({
    _tag: "Queued",
  });
  expect(
    gate(
      input({
        automation,
        open: [held, runOf({ id: "run_open", bindings: { repo } })],
      }),
    ),
  ).toEqual({ _tag: "Merged", into: RunId.make("run_open") });
});

test("merging comes before deferring, so a night of events makes one deferred run", () => {
  const night = DateTime.makeUnsafe("2026-12-14T23:00:00.000Z");

  expect(
    gate(
      input({
        automation: automationOf({ when: "work-time", coalesce: "repo" }),
        now: night,
        open: [
          runOf({
            id: "run_open",
            state: "deferred",
            bindings: { repo },
          }),
        ],
      }),
    ),
  ).toEqual({ _tag: "Merged", into: RunId.make("run_open") });
});

test("deferred schedule firings of an automation whose steps name one repository merge into one run", () => {
  const night = DateTime.makeUnsafe("2026-12-14T23:00:00.000Z");

  const open = [runOf({ id: "run_open", state: "deferred", bindings: {} })];

  const named = automationOf({
    when: "work-time",
    coalesce: "repo",
    steps: [{ _tag: "skills", repo, mode: "changes" }],
  });

  expect(
    gate(
      input({
        automation: named,
        fired: firings.schedule,
        now: night,
        open,
      }),
    ),
  ).toEqual({ _tag: "Merged", into: RunId.make("run_open") });

  expect(
    gate(
      input({
        automation: automationOf({
          when: "work-time",
          coalesce: "repo",
          steps: [{ _tag: "noop" }],
        }),
        fired: firings.schedule,
        now: night,
        open,
      }),
    )._tag,
  ).toBe("Deferred");
});

test("a release burst with nothing to merge into waits 30 minutes, or for work time if that is later", () => {
  const burst = automationOf({ coalesce: "release-burst" });

  expect(gate(input({ automation: burst }))).toEqual({
    _tag: "Deferred",
    until: at(30),
  });

  const night = DateTime.makeUnsafe("2026-12-14T23:00:00.000Z");

  expect(
    gate(
      input({
        automation: automationOf({
          coalesce: "release-burst",
          when: "work-time",
        }),
        now: night,
      }),
    ),
  ).toEqual({
    _tag: "Deferred",
    until: DateTime.makeUnsafe("2026-12-15T07:00:00.000Z"),
  });
});

test("a push's dependency run waits for an hour of quiet, which the next push starts again, unless a sweep is already waiting", () => {
  const deps = automationOf({ steps: [{ _tag: "deps" }], coalesce: "repo" });
  const pushed = input({ automation: deps, fired: firings.push });

  expect(gate(pushed)).toEqual({ _tag: "Deferred", until: at(60) });

  // By hand is wanted now, and other automations' pushes wait for nothing
  expect(gate(input({ automation: deps, fired: firings.byHand }))).toEqual({
    _tag: "Queued",
  });
  expect(gate(input({ fired: firings.push }))).toEqual({ _tag: "Queued" });

  const waiting = runOf({
    id: "run_open",
    state: "deferred",
    fired: { _tag: "GitHub", delivery: "d0", event: "push", repo },
    bindings: { repo },
  });

  expect(gate({ ...pushed, open: [waiting] })).toEqual({
    _tag: "Merged",
    into: RunId.make("run_open"),
    until: at(60),
  });

  const sweep = runOf({
    id: "run_sweep",
    fired: {
      _tag: "Schedule",
      cron: "0 2 * * *",
      due: "2026-12-14T02:00:00.000Z",
    },
  });

  expect(gate({ ...pushed, open: [sweep] })).toEqual({
    _tag: "Merged",
    into: RunId.make("run_sweep"),
  });

  // Steady pushes put it off no further than three hours after the first
  expect(
    gate({
      ...pushed,
      open: [Object.assign({}, waiting, { queuedAt: at(-150) })],
    }),
  ).toEqual({
    _tag: "Merged",
    into: RunId.make("run_open"),
    until: at(30),
  });

  // An hour from a daytime push isn't yet overnight
  expect(
    gate({
      ...pushed,
      automation: automationOf({
        steps: [{ _tag: "deps" }],
        when: "overnight",
      }),
    }),
  ).toEqual({
    _tag: "Deferred",
    until: DateTime.makeUnsafe("2026-12-14T22:00:00.000Z"),
  });
});

test("only an automation that updates dependencies takes turns by repository", () => {
  const deps = automationOf({ steps: [{ _tag: "deps" }] });

  const rebasing = automationOf({
    steps: [{ _tag: "drift", parts: ["branches"] }],
  });

  expect(takesTurns(deps.definition)).toBe(true);
  expect(isSerial(deps.definition)).toBe(false);
  expect(takesTurns(rebasing.definition)).toBe(false);
  expect(takesTurns(automationOf().definition)).toBe(false);
});

test("only an automation that rebases followed branches is serial, and a serial run overlaps one with its key or with none", () => {
  const rebasing = automationOf({
    steps: [{ _tag: "drift", parts: ["branches"] }],
  });

  const pins = automationOf({ steps: [{ _tag: "drift", parts: ["pins"] }] });

  expect(isSerial(rebasing.definition)).toBe(true);
  expect(isSerial(pins.definition)).toBe(false);
  expect(isSerial(automationOf().definition)).toBe(false);

  expect(overlaps("a/b", ["a/b"])).toBe(true);
  expect(overlaps("a/b", ["c/d"])).toBe(false);
  expect(overlaps("a/b", ["c/d", null])).toBe(true);
  expect(overlaps(null, ["c/d"])).toBe(true);
  expect(overlaps(null, [])).toBe(false);
});

test("twelve runs queued in the last hour defer the next to an hour after the oldest", () => {
  const recent = Array.from({ length: 12 }, (_, index) => at(-50 + index));

  expect(gate(input({ queuedLastHour: recent }))).toEqual({
    _tag: "Deferred",
    until: at(10),
  });

  expect(gate(input({ queuedLastHour: recent.slice(1) }))).toEqual({
    _tag: "Queued",
  });
});

test("his answers to reviews are never held back by the hourly cap, though firings that aren't his still are", () => {
  const recent = Array.from({ length: 40 }, (_, index) => at(-50 + index));

  expect(
    gate(
      input({
        fired: firedOf({ _tag: "Upkeep", event: "review.answered", repo }),
        queuedLastHour: recent,
      }),
    ),
  ).toEqual({ _tag: "Queued" });

  expect(
    gate(
      input({
        fired: firedOf({ _tag: "Upkeep", event: "release.found", repo }),
        queuedLastHour: recent,
      }),
    )._tag,
  ).toBe("Deferred");
});

const firstParty = automationOf({
  id: "machine-alpha-first-party",
  coordinator: "machines",
  machine: "alpha",
  coalesce: "repo",
  steps: [{ _tag: "machine-stages", stage: "first-party", machine: "alpha" }],
});

test("a machine's first-party update is never deferred for queueing often, however many were queued in the hour", () => {
  const recent = Array.from({ length: 40 }, (_, index) => at(-50 + index));

  expect(
    gate(
      input({
        automation: firstParty,
        fired: github({ event: "workflow_run", sha: shaOf(1) }),
        queuedLastHour: recent,
      }),
    ),
  ).toEqual({ _tag: "Queued" });
});

test("a machine's first-party update still backs off after it fails", () => {
  expect(
    gate(
      input({
        automation: firstParty,
        fired: github({ event: "workflow_run", sha: shaOf(1) }),
        failures: [at(-1)],
      }),
    ),
  ).toEqual({ _tag: "Deferred", until: at(4) });
});
