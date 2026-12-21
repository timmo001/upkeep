/**
 * The heal's rules on failure texts from the live Log (a lost lease, a GitHub
 * App key that couldn't sign) and the ones steps and GitHub produce, and
 * properties of the plan: a heal and a trial get nothing, so no heal triggers
 * another; a firing is retried at most once; a rate limit after its retry is
 * waited out until it persists; a missing token, permission or tool, or the
 * App's token asking for too little, always parks; a failure already open is
 * attached to, never held again.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction -- the tests spell firings as plain data and decode them through the real schema */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Schema } from "effect";
import {
  type Cause,
  classify,
  cover,
  type Covered,
  coveredLines,
  coveredTitle,
  decide,
  firingKey,
  type Limited,
  limitedWith,
  nextStep,
  parkedCause,
  parkReason,
  parkSubject,
  parkSubjectCause,
  persists,
  type Plan,
  replayable,
  signatureOf,
  signatureSubject,
  subjectOf,
} from "./heal.ts";
import { Fired } from "./Schema.ts";

const decodeFired = Schema.decodeUnknownSync(Fired);

const fired = {
  schedule: decodeFired({
    _tag: "Schedule",
    cron: "0 * * * *",
    due: "2026-12-19T20:00:00.000Z",
  }),
  github: decodeFired({
    _tag: "GitHub",
    delivery: "d-1",
    event: "release",
    repo: "timmo001/upkeep",
  }),
  upkeep: decodeFired({ _tag: "Upkeep", event: "release.found" }),
  heal: decodeFired({ _tag: "Upkeep", event: "automation.failed" }),
  byHand: decodeFired({ _tag: "ByHand", by: "cli" }),
  tryIt: decodeFired({ _tag: "TryIt" }),
} as const;

test.each([
  ["Lost: the worker stopped sending heartbeats, again", "lost-lease"],
  [
    "releases: Couldn't get a GitHub token: The GitHub App's private key couldn't sign",
    "missing-token",
  ],
  // A scope refusal is a call the code shouldn't make, not a token to give
  ["Unauthorized: A worker token can't do this", "other"],
  ["GitHub: Bad credentials (HTTP 401)", "missing-token"],
  ["GitHub: API rate limit exceeded for installation (HTTP 403)", "rate-limit"],
  ["GitHub: You have exceeded a secondary rate limit (HTTP 403)", "rate-limit"],
  ["GitHub: Resource not accessible by integration (HTTP 403)", "narrow-token"],
  [
    "ci: Couldn't get a GitHub token: The GitHub App's installation doesn't grant all the permissions a ci token asks for (actions: read, contents: read, metadata: read): approve what's missing in the App's permissions on GitHub (HTTP 422: The permissions requested are not granted to this installation.)",
    "missing-permission",
  ],
  ["git push: remote: Permission denied (publickey)", "missing-permission"],
  ["deps: spawn bun ENOENT", "missing-tool"],
  ["sh: line 1: pnpm: command not found", "missing-tool"],
  ["Timed out after 30 minutes", "other"],
  ["Broken output: no outcome block", "other"],
  ["", "other"],
] satisfies ReadonlyArray<readonly [string, Cause]>)(
  "%s is %s",
  (text, cause) => {
    expect(classify(text)).toBe(cause);
  },
);

const causes = gen.constantFrom(
  ...([
    "lost-lease",
    "rate-limit",
    "missing-token",
    "missing-permission",
    "narrow-token",
    "missing-tool",
    "other",
  ] as const satisfies ReadonlyArray<Cause>),
);

const firings = gen.constantFrom(
  fired.schedule,
  fired.github,
  fired.upkeep,
  fired.heal,
  fired.byHand,
  fired.tryIt,
);

propTest(
  "a heal's own firing and a trial's get nothing, whatever the failure was",
  property(
    causes,
    gen.bool(),
    gen.bool(),
    gen.bool(),
    gen.bool(),
    (cause, retried, limitPersists, open, inHand) => {
      const facts = { cause, retried, limitPersists, open, inHand };

      expect(decide({ ...facts, fired: fired.heal })).toBe("nothing");
      expect(decide({ ...facts, fired: fired.tryIt })).toBe("nothing");
    },
  ),
);

propTest(
  "a heal never retries a firing it retried before, so a retry happens once",
  property(
    causes,
    firings,
    gen.bool(),
    gen.bool(),
    gen.bool(),
    (cause, firing, limitPersists, open, inHand) => {
      expect(
        decide({
          cause,
          fired: firing,
          retried: true,
          limitPersists,
          open,
          inHand,
        }),
      ).not.toBe("retry");
    },
  ),
);

propTest(
  "only a lost lease or a rate limit on a firing that can be replayed is retried",
  property(
    causes,
    firings,
    gen.bool(),
    gen.bool(),
    gen.bool(),
    gen.bool(),
    (cause, firing, retried, limitPersists, open, inHand) => {
      const plan: Plan = decide({
        cause,
        fired: firing,
        retried,
        limitPersists,
        open,
        inHand,
      });

      if (plan === "retry") {
        expect(cause === "lost-lease" || cause === "rate-limit").toBe(true);
        expect(replayable(firing)).toBe(true);
        expect(retried).toBe(false);
      }
    },
  ),
);

propTest(
  "a rate limit after its retry is waited out, never investigated or held, until it persists; nothing else waits",
  property(
    causes,
    firings,
    gen.bool(),
    gen.bool(),
    gen.bool(),
    gen.bool(),
    (cause, firing, retried, limitPersists, open, inHand) => {
      const plan: Plan = decide({
        cause,
        fired: firing,
        retried,
        limitPersists,
        open,
        inHand,
      });

      if (plan === "nothing" || plan === "retry") return;

      expect(plan === "wait").toBe(cause === "rate-limit" && !limitPersists);
    },
  ),
);

propTest(
  "a missing token, permission or tool parks, an open failure is attached to, and one an investigator already has is never investigated again",
  property(
    causes,
    firings,
    gen.bool(),
    gen.bool(),
    gen.bool(),
    gen.bool(),
    (cause, firing, retried, limitPersists, open, inHand) => {
      const plan: Plan = decide({
        cause,
        fired: firing,
        retried,
        limitPersists,
        open,
        inHand,
      });

      if (plan === "nothing" || plan === "retry" || plan === "wait") return;

      if (cause.startsWith("missing-") || cause === "narrow-token")
        expect(plan).toBe("park");
      else
        expect(plan).toBe(open ? "attach" : inHand ? "in-hand" : "investigate");
    },
  ),
);

const minute = 60_000;

test("a rate limit persists only once it has stopped three firings in a row over an hour and a quarter or more", () => {
  const at = (firing: string, minutes: number) => ({
    firing,
    at: Date.parse("2026-12-21T13:05:00.000Z") + minutes * minute,
  });

  // Today's sweep: the 13:05 and 14:05 firings, each retried, inside one window each
  const today = [at("a", 0), at("a", 6), at("b", 60), at("b", 62)].reduce<
    ReadonlyArray<Limited>
  >((all, next) => limitedWith(all, next), []);

  expect(today.map((each) => each.firing)).toEqual(["a", "b"]);
  expect(persists(today)).toBe(false);

  // Three firings inside one window haven't outlasted a reset
  expect(
    persists(
      [at("a", 0), at("b", 20), at("c", 40)].reduce<ReadonlyArray<Limited>>(
        (all, next) => limitedWith(all, next),
        [],
      ),
    ),
  ).toBe(false);

  // The next hour's firing still limited has, and exactly 75 minutes is enough
  expect(persists(limitedWith(today, at("c", 120)))).toBe(true);
  expect(persists([at("a", 0), at("b", 30), at("c", 75)])).toBe(true);
  expect(persists([at("a", 0), at("b", 30), at("c", 74)])).toBe(false);
});

const hour = 60 * minute;

const streakOf = (
  every: number,
  firings: number,
  cleanAt?: number,
): ReadonlyArray<Limited> =>
  Array.from({ length: firings }, (_, index) => ({
    firing: `f${index}`,
    at: Date.parse("2026-12-21T13:05:00.000Z") + index * every,
  })).reduce<ReadonlyArray<Limited>>(
    (all, next) => limitedWith(all, next, cleanAt),
    [],
  );

test("a slow schedule's rate limit persists after three firings in a row, however far apart", () => {
  expect(persists(streakOf(2 * hour, 2))).toBe(false);
  expect(persists(streakOf(2 * hour, 3))).toBe(true);

  expect(persists(streakOf(24 * hour, 2))).toBe(false);
  expect(persists(streakOf(24 * hour, 3))).toBe(true);
});

test("a clean run ends the streak: only firings after it count", () => {
  const start = Date.parse("2026-12-21T13:05:00.000Z");
  const daily = streakOf(24 * hour, 3);

  // A clean run between the second and third firing leaves only the third
  const after = streakOf(24 * hour, 3, start + 36 * hour);

  expect(persists(daily)).toBe(true);
  expect(after.map((each) => each.firing)).toEqual(["f2"]);
  expect(persists(after)).toBe(false);

  // A clean run before them all clears nothing
  expect(streakOf(24 * hour, 3, start - hour)).toEqual(daily);
});

test("with no clean run Upkeep still keeps, a firing from over a week before no longer counts", () => {
  expect(streakOf(4 * 24 * hour, 3).map((each) => each.firing)).toEqual([
    "f1",
    "f2",
  ]);
});

propTest(
  "a long streak keeps its first firing, so its span survives the cap",
  property(gen.int({ min: 1, max: 60 }), (firings) => {
    const streak = streakOf(10 * minute, firings);

    expect(streak.length).toBeLessThanOrEqual(20);
    expect(streak[0]?.firing).toBe("f0");
    expect(streak.at(-1)?.firing).toBe(`f${firings - 1}`);
    expect(persists(streak)).toBe(firings >= 9);
  }),
);

test("a firing's key is stable, and differs between firings and automations", () => {
  expect(firingKey("releases", fired.github, "run_1")).toBe(
    firingKey("releases", fired.github, "run_2"),
  );

  expect(firingKey("releases", fired.github, "run_1")).not.toBe(
    firingKey("releases", fired.schedule, "run_1"),
  );

  expect(firingKey("releases", fired.github, "run_1")).not.toBe(
    firingKey("deps", fired.github, "run_1"),
  );
});

test("each by-hand run is a firing of its own", () => {
  expect(firingKey("releases", fired.byHand, "run_1")).not.toBe(
    firingKey("releases", fired.byHand, "run_2"),
  );

  expect(firingKey("releases", fired.byHand, "run_1")).toBe(
    firingKey("releases", fired.byHand, "run_1"),
  );
});

test("a subject names the automation, repository and cause", () => {
  expect(
    subjectOf({
      automation: "releases",
      repo: "timmo001/upkeep",
      cause: "other",
    }),
  ).toBe("releases:timmo001/upkeep:other");

  expect(
    subjectOf({ automation: "machine-a-first-party", cause: "lost-lease" }),
  ).toBe("machine-a-first-party:-:lost-lease");
});

const stages = gen.constantFrom("extensions", "packages", "system", "clean");
const steps = gen.constantFrom("machine-stages", "deps", "ci", "releases");

const errors = gen.constantFrom(
  "Unrecognized flag: --json in command dot up",
  "ENOENT: no such file or directory",
  "TypeError: undefined is not a function",
  "sh: line 1: pnpm: command not found",
  "Timed out after the time-box",
);

/** The step summaries a held failure's four cards came from, and look-alikes of other causes. */
const triage = {
  flag: ["gh", "packages", "system", "clean"].map(
    (stage) =>
      `machine-stages: dot up ${stage} gave no result: exited with 2: Unrecognized flag: --json in command dot up`,
  ),
  bare: ["gh", "packages", "system", "clean"].map(
    (stage) =>
      `dot up ${stage} gave no result: exited with 2: Unrecognized flag: --json in command dot up`,
  ),
  typeError: "ci: step exited with code 1\nTypeError: x is not a function",
  refused: "ci: step exited with code 2\nECONNREFUSED 127.0.0.1:4000",
};

test("the four dot up failures held as four cards have one signature, however they're wrapped", () => {
  const signatures = new Set([...triage.flag, ...triage.bare].map(signatureOf));

  expect([...signatures]).toEqual([
    "unrecognized flag: --json in command dot up",
  ]);
});

test("a step's own exit wrapper isn't the signature: the error line after it is", () => {
  expect(signatureOf(triage.typeError)).toBe("typeerror: x is not a function");

  expect(signatureOf(triage.refused)).toBe("econnrefused #.#.#.#:#");
  expect(signatureOf(triage.typeError)).not.toBe(signatureOf(triage.refused));
});

test("an earlier step's summary doesn't hide the error of the step that failed", () => {
  expect(
    signatureOf(
      "check: found 3 repositories; machine-stages: dot up gh gave no result: exited with 127: sh: line 1: dot: command not found",
    ),
  ).toBe("sh: line #: dot: command not found");
});

propTest(
  "the same error from different steps, automations, runs, times, paths and exit codes has one signature",
  property(
    errors,
    steps,
    steps,
    stages,
    stages,
    gen.int({ min: 0, max: 255 }),
    gen.int({ min: 0, max: 255 }),
    gen.int({ min: 1, max: 28 }),
    (error, stepOne, stepOther, one, other, codeOne, codeOther, day) => {
      const text = (
        step: string,
        stage: string,
        code: number,
        at: string,
        path: string,
      ) =>
        `${step}: dot up ${stage} gave no result: exited with ${code}: ${error}\n${at} ${path}`;

      expect(
        signatureOf(
          text(
            stepOne,
            one,
            codeOne,
            `2026-12-${String(day).padStart(2, "0")}T01:02:03Z`,
            "/home/aidan/repos/upkeep/run_01MA9VSPDMJ771C0JBWRGH5VBR.json",
          ),
        ),
      ).toBe(
        signatureOf(
          text(
            stepOther,
            other,
            codeOther,
            "2026-11-02T11:12:13.456Z",
            "/tmp/opencode/a/b.log",
          ),
        ),
      );
    },
  ),
);

propTest(
  "different errors have different signatures, wherever the error line sits",
  property(errors, errors, gen.bool(), (one, other, wrapped) => {
    const text = (error: string) =>
      wrapped
        ? `ci: step exited with code 2\n${error}`
        : `dot up gh gave no result: exited with 2: ${error}`;

    expect(signatureOf(text(one)) === signatureOf(text(other))).toBe(
      one === other,
    );
  }),
);

test("a signature drops ids, paths, hashes and numbers and the step's wrapper", () => {
  expect(
    signatureOf(
      "releases: Couldn't read /home/aidan/repos/upkeep/run_01MA9VSPDMJ771C0JBWRGH5VBR.json",
    ),
  ).toBe("couldn't read <path>");

  expect(signatureOf("deps: bumped to 3f2a9c1de at 14:02")).toBe(
    "bumped to <hex> at #:#",
  );

  expect(signatureOf("Timed out after 30 minutes\nmore")).toBe(
    "timed out after # minutes",
  );

  expect(signatureOf("ci: step exited with code 1")).toBe(
    "step exited with code #",
  );

  expect(signatureOf("")).toBe("");
});

test("one coordinator's same error is one subject, whichever automation or repository failed", () => {
  const signature = signatureOf(
    "machine-stages: dot up gh gave no result: exited with 2: x",
  );

  expect(
    signatureSubject({ coordinator: "machines", cause: "other", signature }),
  ).toBe("machines:other:x");
});

const summaries = gen.string({ maxLength: 400 });

propTest(
  "a decision's subject and the parks it covers name the same cause, so Retry now finds each park",
  property(
    causes,
    summaries,
    gen.constantFrom("machines", "upkeep"),
    (cause, summary, coordinator) => {
      const subject = parkSubject(
        signatureSubject({
          coordinator,
          cause,
          signature: signatureOf(summary),
        }),
      );

      expect(parkSubjectCause(subject)).toBe(
        parkedCause(parkReason(cause, summary)),
      );
    },
  ),
);

test("only a park subject names a cause to lift", () => {
  expect(parkSubjectCause("push-now:skills-sync")).toBeUndefined();
  expect(parkSubjectCause(undefined)).toBeUndefined();
});

propTest(
  "a decision covers each automation and repository once, as its latest run",
  property(
    gen.array(
      gen.tuple(
        gen.constantFrom("a", "b", "c"),
        gen.constantFrom("o/x", "o/y", "none"),
      ),
      { minLength: 1, maxLength: 12 },
    ),
    (failures) => {
      const covered = failures.reduce<ReadonlyArray<Covered>>(
        (all, [automation, repo], index) => {
          const base = { run: `run_${index}`, automation, title: automation };

          return cover(all, repo === "none" ? base : { ...base, repo });
        },
        [],
      );

      const keys = covered.map((each) => `${each.automation}@${each.repo}`);

      expect(new Set(keys).size).toBe(keys.length);
      expect(covered.at(-1)?.run).toBe(`run_${failures.length - 1}`);
      expect(coveredLines(covered)).toHaveLength(covered.length);
    },
  ),
);

test("a decision over several automations says how many, and one over a single run names it", () => {
  const one: Covered = {
    run: "run_1",
    automation: "a",
    title: "Gh",
    repo: "o/x",
  };

  expect(coveredTitle("missing-tool", [one])).toBe(
    "Gh can't run on o/x: it needs a tool",
  );

  expect(
    coveredTitle("missing-tool", [
      one,
      { ...one, automation: "b", repo: "o/y" },
    ]),
  ).toBe("2 automations can't run: they need a tool");
});

test("a permission is asked of the person, while the App's token asking for too little is Upkeep's to fix", () => {
  expect(nextStep("missing-permission", "retry")).toBe(
    "What's missing is a permission. Give it, then retry.",
  );

  const narrow = nextStep("narrow-token", "retry");

  expect(narrow).toContain("Nothing to approve on GitHub");
  expect(narrow).toContain("Upkeep's to fix");
  expect(narrow.endsWith("retry.")).toBe(true);
});
