/**
 * Plain-field builders for Runs' tests: each one decodes what it's given with
 * the real schema, so a test names only the fields it cares about and a typo
 * fails at once.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction -- builders spell data as plain JSON and decode it through the real schema */
import { Automation, Definition } from "@upkeep/api/automations/Schema";
import { Fired, Park, Run } from "@upkeep/api/runs/Schema";
import { Schema } from "effect";

const decodeDefinition = Schema.decodeUnknownSync(Definition);
const decodeAutomation = Schema.decodeUnknownSync(Automation);
const decodeFired = Schema.decodeUnknownSync(Fired);
const decodeGitHub = Schema.decodeUnknownSync(Fired.cases.GitHub);
const decodePark = Schema.decodeUnknownSync(Park);
const decodeRun = Schema.decodeUnknownSync(Run);

/** A park of `timmo001/upkeep` made at midday on the test Monday, with `fields` over it; `until` and `at` are ISO strings. */
export const parkOf = (fields: Partial<typeof Park.Encoded> = {}) =>
  decodePark({
    repo: "timmo001/upkeep",
    reason: "paused",
    at: "2026-12-14T12:00:00.000Z",
    ...fields,
  });

/** A forty-character SHA made of one digit, so tests can tell two apart. */
export const shaOf = (digit: number) => String(digit % 10).repeat(40);

/**
 * A definition over a one-step `noop` automation that's on, any time,
 * coalesces nothing and fires only by hand, so `by-repo` and steps bound
 * from the firing still parse.
 */
export const definitionOf = (fields: Partial<typeof Definition.Encoded> = {}) =>
  decodeDefinition({
    id: "noop",
    title: "Noop",
    description: "",
    coordinator: "upkeep",
    enabled: true,
    triggers: [{ _tag: "ByHand" }],
    when: "any-time",
    coalesce: "none",
    steps: [{ _tag: "noop" }],
    ...fields,
  });

/** An automation with a definition from `fields`, switched on unless `enabled` says otherwise. */
export const automationOf = (
  fields: Partial<typeof Definition.Encoded> = {},
  enabled = true,
) => {
  const definition = definitionOf(fields);

  return decodeAutomation({
    definition,
    path: `automations/${definition.id}`,
    spec: "spec",
    enabled,
  });
};

export const firedOf = (fields: typeof Fired.Encoded) => decodeFired(fields);

/** A GitHub firing for `timmo001/upkeep`, a push by default, with `fields` over it. */
export const github = (
  fields: Partial<typeof Fired.cases.GitHub.Encoded> = {},
) =>
  decodeGitHub({
    _tag: "GitHub",
    delivery: "delivery-1",
    event: "push",
    repo: "timmo001/upkeep",
    ...fields,
  });

/** An open run with the defaults a test rarely cares about filled in. */
export const runOf = (fields: Partial<typeof Run.Encoded> = {}) =>
  decodeRun({
    id: "run_1",
    automation: "noop",
    spec: "spec",
    definition: definitionOf(),
    steps: [{ _tag: "noop" }],
    bindings: {},
    coordinator: "upkeep",
    fired: { _tag: "ByHand", by: "cli" },
    merged: 0,
    state: "queued",
    hold: false,
    queuedAt: "2026-12-14T11:00:00.000Z",
    ...fields,
  });
