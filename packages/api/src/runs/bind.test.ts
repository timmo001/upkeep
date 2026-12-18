/**
 * Property tests of binding: a field the definition set is never replaced,
 * each missing bindable field comes from the firing, and the first one
 * missing from both fails `Unbound` naming its step and field; a schedule
 * binds nothing, so a step that needs a bound field is refused on one; and
 * whatever `bind` returns passes `isBound`.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction -- the tests spell steps and firings as plain data and decode them through the real schema */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Result, Schema } from "effect";
import { Bindings, bindable, isBound, StepCall } from "../steps.ts";
import { bind, bindingsOf } from "./bind.ts";
import { Fired } from "./Schema.ts";

const decodeStep = Schema.decodeUnknownSync(StepCall);
const decodeBindings = Schema.decodeUnknownSync(Bindings);
const decodeFired = Schema.decodeUnknownSync(Fired);

const sha = (digit: string) => digit.repeat(40);

/** What the definition sets, and what the firing binds, for each bindable field. */
const set = {
  repo: "set/repo",
  sha: sha("a"),
  package: "set-package",
  version: "1.0.0",
  target: { branch: "main" },
} as const;

const fromFiring = {
  repo: "bound/repo",
  sha: sha("b"),
  package: "bound-package",
  version: "2.0.0",
  pr: 7,
} as const;

type Field = keyof typeof set;

const tags = ["labels", "ci", "bump", "sync", "review"] as const;

const bound = (field: Field) =>
  field === "target" ? { pr: fromFiring.pr } : fromFiring[field];

/** The firing's binding for `field`; a review's target comes from `pr`. */
const entry = (field: Field): [string, string | number] =>
  field === "target" ? ["pr", fromFiring.pr] : [field, fromFiring[field]];

propTest(
  "bind never replaces a field the definition set, fills the others from the firing, and names the first one missing from both",
  property(
    gen.constantFrom(...tags),
    gen.int({ min: 1, max: 3 }),
    gen.array(gen.bool(), { minLength: 3, maxLength: 3 }),
    gen.array(gen.bool(), { minLength: 3, maxLength: 3 }),
    (tag, before, setMask, bindMask) => {
      const fields: ReadonlyArray<Field> = bindable[tag];

      const setHere = fields.filter((_, index) => setMask[index] === true);
      const bindHere = fields.filter((_, index) => bindMask[index] === true);

      const step = decodeStep({
        _tag: tag,
        ...Object.fromEntries(setHere.map((field) => [field, set[field]])),
      });

      const bindings = decodeBindings(Object.fromEntries(bindHere.map(entry)));

      const head = decodeStep({ _tag: "noop" });

      const noops = Array.from({ length: before - 1 }, () =>
        decodeStep({ _tag: "noop" }),
      );

      const result = bind([head, ...noops, step], bindings);

      const missing = fields.find(
        (field) => !setHere.includes(field) && !bindHere.includes(field),
      );

      if (missing !== undefined) {
        expect(result).toEqual(Result.fail({ step: before, field: missing }));

        return;
      }

      if (Result.isFailure(result)) throw new Error("bind failed");

      const out = result.success[before];

      for (const field of fields) {
        expect(out).toMatchObject({
          [field]: setHere.includes(field) ? set[field] : bound(field),
        });
      }

      expect(result.success.every(isBound)).toBe(true);
    },
  ),
);

propTest(
  "a schedule binds nothing, so a step that needs a bound field is refused on one and any other step passes through",
  property(gen.constantFrom(...tags), (tag) => {
    const schedule = decodeFired({
      _tag: "Schedule",
      cron: "0 * * * *",
      due: "2026-12-14T12:00:00.000Z",
    });

    expect(bindingsOf(schedule)).toEqual({});

    const first = bindable[tag][0];
    const needs = decodeStep({ _tag: tag });

    expect(bind([needs], bindingsOf(schedule))).toEqual(
      Result.fail({ step: 0, field: first }),
    );

    const noop = decodeStep({ _tag: "noop" });

    expect(bind([noop], bindingsOf(schedule))).toMatchObject(
      Result.succeed([noop]),
    );
  }),
);

test("a firing binds the fields it carries and a by-hand firing gives its repository and bindings", () => {
  expect(
    bindingsOf(
      decodeFired({
        _tag: "GitHub",
        delivery: "d1",
        event: "workflow_run",
        repo: "timmo001/upkeep",
        sha: sha("c"),
        branch: "main",
        pr: 3,
        workflow: "ci",
        actor: "someone",
      }),
    ),
  ).toEqual(
    decodeBindings({
      repo: "timmo001/upkeep",
      sha: sha("c"),
      branch: "main",
      pr: 3,
      workflow: "ci",
      actor: "someone",
    }),
  );

  expect(
    bindingsOf(
      decodeFired({
        _tag: "Upkeep",
        event: "release.found",
        repo: "timmo001/upkeep",
        package: "@upkeep/cli",
        version: "1.2.3",
        payload: { n: 1 },
      }),
    ),
  ).toEqual(
    decodeBindings({
      repo: "timmo001/upkeep",
      package: "@upkeep/cli",
      version: "1.2.3",
      payload: { n: 1 },
    }),
  );

  expect(
    bindingsOf(
      decodeFired({
        _tag: "ByHand",
        by: "cli",
        repo: "timmo001/upkeep",
        bindings: { pr: 9, branch: "fix" },
      }),
    ),
  ).toEqual(decodeBindings({ repo: "timmo001/upkeep", pr: 9, branch: "fix" }));

  expect(bindingsOf(decodeFired({ _tag: "TryIt" }))).toEqual({});
});

test("an unneeded firing field changes nothing about a step the definition filled", () => {
  const step = decodeStep({
    _tag: "bump",
    repo: "set/repo",
    package: "p",
    version: "1.0.0",
  });

  expect(bind([step], decodeBindings({ repo: "bound/repo" }))).toMatchObject(
    Result.succeed([step]),
  );
});
