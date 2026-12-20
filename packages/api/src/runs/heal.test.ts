/**
 * The heal's rules on failure texts from the live Log (a lost lease, a GitHub
 * App key that couldn't sign) and the ones steps and GitHub produce, and
 * properties of the plan: a heal and a trial get nothing, so no heal triggers
 * another; a firing is retried at most once; a missing token, permission or
 * tool always parks; a failure already open is attached to, never held again.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction -- the tests spell firings as plain data and decode them through the real schema */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Schema } from "effect";
import {
  type Cause,
  classify,
  decide,
  firingKey,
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
  ["Unauthorized: A worker token can't do this", "missing-token"],
  ["GitHub: Bad credentials (HTTP 401)", "missing-token"],
  ["GitHub: API rate limit exceeded for installation (HTTP 403)", "rate-limit"],
  ["GitHub: You have exceeded a secondary rate limit (HTTP 403)", "rate-limit"],
  [
    "GitHub: Resource not accessible by integration (HTTP 403)",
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
  property(causes, gen.bool(), gen.bool(), (cause, retried, open) => {
    expect(decide({ cause, fired: fired.heal, retried, open })).toBe("nothing");
    expect(decide({ cause, fired: fired.tryIt, retried, open })).toBe(
      "nothing",
    );
  }),
);

propTest(
  "a heal never retries a firing it retried before, so a retry happens once",
  property(causes, firings, gen.bool(), (cause, firing, open) => {
    expect(decide({ cause, fired: firing, retried: true, open })).not.toBe(
      "retry",
    );
  }),
);

propTest(
  "only a lost lease or a rate limit on a firing that can be replayed is retried",
  property(
    causes,
    firings,
    gen.bool(),
    gen.bool(),
    (cause, firing, retried, open) => {
      const plan: Plan = decide({ cause, fired: firing, retried, open });

      if (plan === "retry") {
        expect(cause === "lost-lease" || cause === "rate-limit").toBe(true);
        expect(replayable(firing)).toBe(true);
        expect(retried).toBe(false);
      }
    },
  ),
);

propTest(
  "a missing token, permission or tool parks, and an open failure is attached to, never held again",
  property(
    causes,
    firings,
    gen.bool(),
    gen.bool(),
    (cause, firing, retried, open) => {
      const plan: Plan = decide({ cause, fired: firing, retried, open });

      if (plan === "nothing" || plan === "retry") return;

      if (cause.startsWith("missing-")) expect(plan).toBe("park");
      else expect(plan).toBe(open ? "attach" : "investigate");
    },
  ),
);

test("a firing's key is stable, and differs between firings and automations", () => {
  expect(firingKey("releases", fired.github)).toBe(
    firingKey("releases", fired.github),
  );

  expect(firingKey("releases", fired.github)).not.toBe(
    firingKey("releases", fired.schedule),
  );

  expect(firingKey("releases", fired.github)).not.toBe(
    firingKey("deps", fired.github),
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

const errors = gen.constantFrom(
  "Unrecognized flag: --json in command dot up",
  "ENOENT: no such file or directory",
  "Timed out after the time-box",
);

propTest(
  "the same error from different automations, runs, times and paths has one signature",
  property(
    errors,
    stages,
    stages,
    gen.int({ min: 0, max: 255 }),
    gen.int({ min: 0, max: 255 }),
    gen.int({ min: 1, max: 28 }),
    (error, one, other, codeOne, codeOther, day) => {
      const text = (stage: string, code: number, at: string) =>
        `dot up ${stage} gave no result: exited with ${code}: ${error}\n${at}`;

      expect(
        signatureOf(
          text(
            one,
            codeOne,
            `2026-12-${String(day).padStart(2, "0")}T01:02:03Z`,
          ),
        ),
      ).toBe(signatureOf(text(other, codeOther, "2026-11-02T11:12:13.456Z")));
    },
  ),
);

propTest(
  "different errors have different signatures",
  property(errors, errors, (one, other) => {
    const text = (error: string) =>
      `dot up gh gave no result: exited with 2: ${error}`;

    expect(signatureOf(text(one)) === signatureOf(text(other))).toBe(
      one === other,
    );
  }),
);

test("a signature drops ids, paths and numbers and the leading step name", () => {
  expect(
    signatureOf(
      "dot up gh gave no result: exited with 2: Unrecognized flag: --json in command dot up",
    ),
  ).toBe("exited with #: unrecognized flag: --json in command dot up");

  expect(
    signatureOf(
      "releases: Couldn't read /home/aidan/repos/upkeep/run_01MA9VSPDMJ771C0JBWRGH5VBR.json",
    ),
  ).toBe("releases: couldn't read <path>");

  expect(signatureOf("Timed out after 30 minutes\nmore")).toBe(
    "timed out after # minutes",
  );

  expect(signatureOf("")).toBe("");
});

test("one coordinator's same error is one subject, whichever automation failed", () => {
  const signature = signatureOf("dot up gh gave no result: exited with 2: x");

  expect(
    signatureSubject({ coordinator: "machines", cause: "other", signature }),
  ).toBe("machines:other:exited with #: x");
});
