/**
 * `match`'s property tests: an `open-failure` trigger never matches while
 * the repository has no open failure; each filter excludes what it doesn't
 * list; `defaultBranch` applies to pushes, workflow runs and check suites
 * only; a burst of 50 green runs on a repository with no failure matches
 * nothing; and red then green matches the green once, the next green never.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { type Definition, Trigger } from "@upkeep/api/automations/Schema";
import { type Event } from "@upkeep/api/github/Schema";
import { AutomationId, DeliveryId, RepoSlug } from "@upkeep/api/ids";
import { StepCall } from "@upkeep/api/steps";
import { DateTime } from "effect";
import { match } from "./match.ts";

const repo = RepoSlug.make("timmo001/upkeep");
const other = RepoSlug.make("timmo001/other");

const trigger = (fields: Parameters<typeof Trigger.cases.GitHub.make>[0]) =>
  Trigger.cases.GitHub.make(fields);

const automation = (
  id: string,
  triggers: ReadonlyArray<Trigger>,
  steps: Definition["steps"] = [StepCall.cases.noop.make({})],
): Definition => ({
  id: AutomationId.make(id),
  title: id,
  description: "",
  coordinator: "by-repo",
  enabled: true,
  triggers,
  when: "any-time",
  coalesce: "none",
  steps,
});

const event = (fields: Partial<Event> = {}): Event => ({
  delivery: DeliveryId.make("d1"),
  event: "workflow_run",
  action: "completed",
  repo,
  conclusion: "success",
  workflow: "CI",
  defaultBranch: true,
  actor: "someone",
  bot: false,
  receivedAt: DateTime.makeUnsafe(0),
  ...fields,
});

const ci = automation("ci", [
  trigger({
    event: "workflow_run",
    actions: ["completed"],
    conclusions: ["failure", "timed_out"],
    defaultBranch: true,
  }),
  trigger({
    event: "workflow_run",
    actions: ["completed"],
    conclusions: ["success"],
    defaultBranch: true,
    onlyIf: "open-failure",
  }),
]);

const never = () => false;

const eventNames = ["push", "workflow_run", "pull_request", "check_suite"];
const actors = ["someone", "github-actions[bot]", "renovate[bot]"];
const conclusions = ["success", "failure", "cancelled"];
const workflows = ["CI", "Release", "Lint"];

const generated = gen.record({
  name: gen.constantFrom(...eventNames),
  action: gen.constantFrom("completed", "opened", "synchronize"),
  actor: gen.constantFrom(...actors),
  conclusion: gen.constantFrom(...conclusions),
  workflow: gen.constantFrom(...workflows),
  defaultBranch: gen.bool(),
  inRepo: gen.bool(),
});

type Generated = {
  readonly name: string;
  readonly action: string;
  readonly actor: string;
  readonly conclusion: string;
  readonly workflow: string;
  readonly defaultBranch: boolean;
  readonly inRepo: boolean;
};

const eventOf = (value: Generated) =>
  event({
    event: value.name,
    action: value.action,
    actor: value.actor,
    conclusion: value.conclusion,
    workflow: value.workflow,
    defaultBranch: value.defaultBranch,
    repo: value.inRepo ? repo : other,
  });

const ids = (values: ReadonlyArray<AutomationId>) => values.map(String);

propTest(
  "an open-failure trigger never matches while the repository has no open failure",
  property(generated, (value, cx) => {
    const guarded = automation("guarded", [
      trigger({ event: value.name, onlyIf: "open-failure" }),
    ]);

    cx.collect(value.name);

    expect(match(eventOf(value), [guarded], never)).toEqual([]);
    expect(ids(match(eventOf(value), [guarded], () => true))).toEqual([
      "guarded",
    ]);
  }),
);

propTest(
  "each filter excludes what it doesn't list and passes what it does",
  property(generated, (value, cx) => {
    const given = eventOf(value);
    const named = { event: value.name };
    const absent = "nobody";

    const cases: ReadonlyArray<
      readonly [
        string,
        Omit<Extract<Trigger, { _tag: "GitHub" }>, "_tag">,
        Omit<Extract<Trigger, { _tag: "GitHub" }>, "_tag">,
      ]
    > = [
      [
        "actions",
        { ...named, actions: [absent] },
        { ...named, actions: [value.action] },
      ],
      [
        "repos",
        { ...named, repos: [value.inRepo ? other : repo] },
        { ...named, repos: [given.repo] },
      ],
      [
        "conclusions",
        { ...named, conclusions: [absent] },
        { ...named, conclusions: [value.conclusion] },
      ],
      [
        "actors",
        { ...named, actors: [absent] },
        { ...named, actors: [value.actor] },
      ],
      [
        "ignoreActors",
        { ...named, ignoreActors: [value.actor] },
        { ...named, ignoreActors: [absent] },
      ],
      [
        "workflow",
        { ...named, workflow: absent },
        { ...named, workflow: value.workflow },
      ],
    ];

    for (const [name, excluded, included] of cases) {
      cx.collect(name);

      expect(
        match(given, [automation("excluded", [trigger(excluded)])], never),
        name,
      ).toEqual([]);

      expect(
        ids(match(given, [automation("included", [trigger(included)])], never)),
        name,
      ).toEqual(["included"]);
    }

    expect(
      match(
        given,
        [automation("other-event", [trigger({ event: "release" })])],
        never,
      ),
    ).toEqual([]);
  }),
);

propTest(
  "defaultBranch excludes a push, workflow run or check suite off the default branch, and ignores every other event",
  property(generated, (value, cx) => {
    const wanted = automation("wanted", [
      trigger({ event: value.name, defaultBranch: true }),
    ]);

    const matched = match(eventOf(value), [wanted], never).length === 1;

    const branched = ["push", "workflow_run", "check_suite"].includes(
      value.name,
    );

    cx.collect(branched ? "branch event" : "other event");

    expect(matched).toBe(branched ? value.defaultBranch : true);
  }),
);

test("a burst of 50 green runs on a repository with no open failure matches nothing", () => {
  const burst = Array.from({ length: 50 }, (_, index) =>
    event({ delivery: DeliveryId.make(`green-${index}`) }),
  );

  expect(burst.flatMap((each) => match(each, [ci], never))).toEqual([]);
});

test("red then green matches the green once, and the next green not at all", () => {
  const open = new Set<string>();

  const openFailure = (slug: string, workflow: string | undefined) =>
    open.has(`${slug}:${workflow}`);

  const step = (each: Event) => {
    const matched = match(each, [ci], openFailure);

    if (each.conclusion === "success")
      open.delete(`${each.repo}:${each.workflow}`);
    else open.add(`${each.repo}:${each.workflow}`);

    return matched;
  };

  expect(step(event({ conclusion: "failure" }))).toHaveLength(1);
  expect(step(event({ conclusion: "success" }))).toHaveLength(1);
  expect(step(event({ conclusion: "success" }))).toHaveLength(0);
  expect(step(event({ conclusion: "success" }))).toHaveLength(0);
});

test("a push that changed no dependency file fires no dependency run, and everything else as before", () => {
  const push = [trigger({ event: "push" })];

  const deps = automation("deps", push, [StepCall.cases.deps.make({})]);
  const other = automation("watch", push);

  const fired = (dependencies?: boolean) =>
    match(
      event({
        event: "push",
        ...(dependencies !== undefined && { dependencies }),
      }),
      [deps, other],
      never,
    );

  expect(fired(false)).toEqual([other.id]);
  expect(fired(true)).toEqual([deps.id, other.id]);
  expect(fired()).toEqual([deps.id, other.id]);
});

test("a red run off the default branch matches nothing", () => {
  expect(
    match(event({ conclusion: "failure", defaultBranch: false }), [ci], never),
  ).toEqual([]);
});
