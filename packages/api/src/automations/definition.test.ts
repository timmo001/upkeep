/**
 * `parseDefinition` as properties: any valid `Definition`, written as a
 * file, parses back to an equal value; a file with one deliberate fault gives
 * an issue whose path points at it, several faults are all reported, and
 * nothing the parser is given makes it throw. Prompt sections and the file's
 * edges are checked as examples.
 */
import { expect, test } from "bun:test";
import { type Gen, gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Result } from "effect";
import * as YAML from "yaml";
import {
  AutomationId,
  CoordinatorId,
  MachineId,
  RepoSlug,
  Sha,
  WikiPath,
} from "../ids.ts";
import { StepCall } from "../steps.ts";
import { parseDefinition } from "./definition.ts";
import type { Definition, Owner } from "./Schema.ts";
import { Trigger } from "./Schema.ts";

const upkeepRepo = RepoSlug.make("timmo001/upkeep");
const coreRepo = RepoSlug.make("home-assistant/core");
const sha = Sha.make("0123456789abcdef0123456789abcdef01234567");

const ids = ["labels", "ci", "deps", "bump", "wiki-check"] as const;

const texts = [
  "Keep labels in step",
  "yes",
  "1.0",
  "a: b",
  "# not a comment",
  "Two words, and a comma",
] as const;

const triggerKeys = new Map([
  ["Schedule", "schedule"],
  ["GitHub", "github"],
  ["Upkeep", "upkeep"],
  ["ByHand", "by-hand"],
]);

/** A trigger as the file writes it: a single-key map. */
const triggerMap = (trigger: Trigger) => {
  const { _tag, ...input } = trigger;

  return Object.fromEntries([[triggerKeys.get(_tag), input]]);
};

/** A step as the file writes it: a single-key map. */
const stepMap = (call: StepCall) => {
  const { _tag, ...input } = call;

  return Object.fromEntries([[_tag, input]]);
};

/** A file's pieces, loose enough to write a faulty one. */
interface Parts {
  readonly fields: object;
  readonly triggers: ReadonlyArray<object>;
  readonly steps: ReadonlyArray<object>;
}

const partsOf = (definition: Definition): Parts => {
  const { triggers, steps, ...fields } = definition;

  return {
    fields,
    triggers: triggers.map(triggerMap),
    steps: steps.map(stepMap),
  };
};

const fileOf = (parts: Parts) =>
  [
    "---",
    YAML.stringify({
      ...parts.fields,
      triggers: parts.triggers,
      steps: parts.steps,
    }).trimEnd(),
    "---",
    "",
    "Free Markdown for him.",
    "",
  ].join("\n");

const inserted = <A>(items: ReadonlyArray<A>, index: number, item: A) => [
  ...items.slice(0, index),
  item,
  ...items.slice(index),
];

const pathOf = (id: string) => WikiPath.make(`automations/${id}.md`);

const parse = (text: string, id: string) =>
  parseDefinition({ path: pathOf(id), text });

const pathsOf = (text: string, id: string) => {
  const result = parse(text, id);

  return Result.isSuccess(result)
    ? []
    : result.failure.map((each) => each.path);
};

const schedule = gen
  .constantFrom("0 9 * * 1-5", "*/15 * * * *", "0 2 * * *", "30 21 * * *")
  .map((cron) => Trigger.cases.Schedule.make({ cron }));

const binders = gen.constantFrom(
  Trigger.cases.GitHub.make({ event: "push" }),
  Trigger.cases.GitHub.make({
    event: "release",
    actions: ["released", "prereleased"],
  }),
  Trigger.cases.GitHub.make({
    event: "workflow_run",
    conclusions: ["failure"],
    defaultBranch: true,
  }),
  Trigger.cases.GitHub.make({
    event: "workflow_run",
    conclusions: ["success"],
    onlyIf: "open-failure",
    repos: [upkeepRepo],
    workflow: "CI",
    actors: ["octocat"],
    ignoreActors: ["github-actions[bot]"],
  }),
  Trigger.cases.Upkeep.make({ event: "repo.inducted" }),
  Trigger.cases.Upkeep.make({ event: "release.found", repos: [coreRepo] }),
  Trigger.cases.ByHand.make({}),
);

/** Steps that read the same whatever fired them, so they can sit under any trigger. */
const standalone = gen.oneOf(
  gen.constantFrom(
    StepCall.cases.noop.make({}),
    StepCall.cases.notifications.make({}),
    StepCall.cases["daily-summary"].make({}),
    StepCall.cases["model-check"].make({}),
    StepCall.cases["decision-check"].make({ range: "week" }),
    StepCall.cases.labels.make({ repo: upkeepRepo }),
    StepCall.cases.ci.make({ repo: upkeepRepo, sha }),
    StepCall.cases.bump.make({
      repo: coreRepo,
      package: "effect",
      version: "4.2.1",
    }),
    StepCall.cases.drift.make({ parts: ["pins", "sources"] }),
    StepCall.cases.review.make({ repo: upkeepRepo, target: { pr: 4 } }),
    StepCall.cases.releases.make({ mode: "released" }),
  ),
  gen
    .int({ min: 1, max: 60 })
    .map((pr) => StepCall.cases.shepherd.make({ mode: "watch", pr })),
);

/** Steps that leave out a field only a firing can give. */
const unbound = gen.constantFrom(
  StepCall.cases.labels.make({}),
  StepCall.cases.sync.make({}),
  StepCall.cases.ci.make({ sha }),
  StepCall.cases.bump.make({ package: "effect" }),
  StepCall.cases.review.make({ repo: upkeepRepo }),
);

const agent = gen.oneOf(
  gen.constantFrom(
    StepCall.cases.agent.make({
      role: "builder",
      prompt: "Fix it.",
      output: "change",
    }),
    StepCall.cases.agent.make({
      role: "investigator",
      prompt: "Look at the findings: a, b # c",
      prompts: { ci: "Fix the build.", lint: "Fix the lint." },
      output: "findings",
    }),
  ),
  gen.int({ min: 1, max: 60 }).map((timeBox) =>
    StepCall.cases.agent.make({
      role: "researcher",
      prompt: "Read it.",
      output: "report",
      timeBox,
    }),
  ),
);

const owners: ReadonlyArray<Owner> = [
  CoordinatorId.make("general"),
  CoordinatorId.make("upkeep"),
  CoordinatorId.make("home-assistant"),
  "by-repo",
];

/**
 * Triggers, owner and the steps after the first that go together: under
 * schedules alone nothing binds, so no `by-repo` and no step with a field a
 * firing gives; with an event or by-hand trigger either may appear.
 */
const pairings = gen.oneOf(
  gen.record({
    triggers: gen.array(schedule, { minLength: 1, maxLength: 2 }),
    coordinator: gen.constantFrom(...owners.slice(0, 3)),
    tail: gen.array(gen.oneOf(standalone, agent), { maxLength: 3 }),
  }),
  gen.record({
    triggers: gen
      .tuple(
        gen.array(schedule, { maxLength: 2 }),
        gen.array(binders, { minLength: 1, maxLength: 2 }),
      )
      .map(([timed, events]) => [...timed, ...events]),
    coordinator: gen.constantFrom(...owners),
    tail: gen.array(gen.oneOf(standalone, unbound, agent), { maxLength: 3 }),
  }),
);

const extras = gen.constantFrom(
  {},
  { source: "grok-build" },
  { machine: MachineId.make("desktop") },
  { prefer: [MachineId.make("laptop"), MachineId.make("desktop")] },
);

const definitions: Gen<Definition> = gen
  .record({
    id: gen.constantFrom(...ids),
    first: standalone,
    pairing: pairings,
    title: gen.constantFrom(...texts),
    description: gen.constantFrom(...texts),
    enabled: gen.bool(),
    when: gen.constantFrom("work-time", "any-time", "overnight"),
    coalesce: gen.constantFrom("none", "head-sha", "release-burst", "repo"),
    extras,
  })
  .map((fields) => ({
    id: AutomationId.make(fields.id),
    title: fields.title,
    description: fields.description,
    coordinator: fields.pairing.coordinator,
    enabled: fields.enabled,
    triggers: fields.pairing.triggers,
    when: fields.when,
    coalesce: fields.coalesce,
    steps: [fields.first, ...fields.pairing.tail],
    ...fields.extras,
  }));

/**
 * Each run generates a whole definition and writes it as YAML, so the
 * properties over them run fewer times, with room for CI's small runners.
 */
const slow = { maxRuns: 30, timeout: 20_000 };

propTest(
  "a valid definition written as a file parses back to an equal value",
  slow,
  property(definitions, (definition, cx) => {
    cx.collect(
      definition.triggers.every(Trigger.guards.Schedule)
        ? "schedules only"
        : "with events",
    );

    const result = parse(fileOf(partsOf(definition)), definition.id);

    expect(Result.isSuccess(result) ? result.success : result.failure).toEqual(
      definition,
    );
  }),
);

propTest(
  "an unknown step id is an issue at that step",
  slow,
  property(definitions, gen.int({ min: 0, max: 4 }), (definition, at, cx) => {
    const parts = partsOf(definition);
    const index = at % (parts.steps.length + 1);

    cx.collect(index === 0 ? "first" : "later");

    const text = fileOf({
      ...parts,
      steps: inserted(parts.steps, index, { frobnicate: {} }),
    });

    expect(pathsOf(text, definition.id)).toContain(`steps.${index}`);
  }),
);

propTest(
  "a wrong step input is an issue under that step",
  slow,
  property(definitions, gen.int({ min: 0, max: 4 }), (definition, at) => {
    const parts = partsOf(definition);
    const index = at % (parts.steps.length + 1);

    const text = fileOf({
      ...parts,
      steps: inserted(parts.steps, index, { labels: { repo: 5 } }),
    });

    expect(
      pathsOf(text, definition.id).some((path) =>
        path.startsWith(`steps.${index}.`),
      ),
    ).toBe(true);
  }),
);

propTest(
  "an agent first is an issue at the first step, and review first is allowed",
  slow,
  property(definitions, agent, (definition, first) => {
    const parts = partsOf(definition);

    const text = fileOf({
      ...parts,
      steps: inserted(parts.steps, 0, stepMap(first)),
    });

    expect(pathsOf(text, definition.id)).toContain("steps.0");

    const reviewed = fileOf({
      ...parts,
      steps: [
        stepMap(
          StepCall.cases.review.make({ repo: upkeepRepo, target: { pr: 1 } }),
        ),
        ...parts.steps.slice(1),
      ],
    });

    expect(Result.isSuccess(parse(reviewed, definition.id))).toBe(true);
  }),
);

propTest(
  "a definition with both machine and prefer is refused at prefer",
  slow,
  property(definitions, (definition) => {
    const parts = partsOf(definition);

    const text = fileOf({
      ...parts,
      fields: { ...parts.fields, machine: "desktop", prefer: ["laptop"] },
    });

    expect(pathsOf(text, definition.id)).toEqual(["prefer"]);
  }),
);

propTest(
  "an id that isn't the file's name is an issue at the id",
  slow,
  property(definitions, (definition) => {
    const other = definition.id === "labels" ? "deps" : "labels";

    expect(pathsOf(fileOf(partsOf(definition)), other)).toContain("id");
  }),
);

propTest(
  "a cron that isn't five fields is an issue at that trigger",
  slow,
  property(
    definitions,
    gen.constantFrom(
      "not a cron",
      "* * * *",
      "0 0 9 * * 1-5",
      "61 * * * *",
      "",
    ),
    gen.int({ min: 0, max: 4 }),
    (definition, cron, at) => {
      const parts = partsOf(definition);
      const index = at % (parts.triggers.length + 1);

      const text = fileOf({
        ...parts,
        triggers: inserted(parts.triggers, index, { schedule: { cron } }),
      });

      expect(
        pathsOf(text, definition.id).some((path) =>
          path.startsWith(`triggers.${index}`),
        ),
      ).toBe(true);
    },
  ),
);

propTest(
  "an unknown trigger key is an issue at that trigger",
  slow,
  property(definitions, gen.int({ min: 0, max: 4 }), (definition, at) => {
    const parts = partsOf(definition);
    const index = at % (parts.triggers.length + 1);

    const text = fileOf({
      ...parts,
      triggers: inserted(parts.triggers, index, { webhook: {} }),
    });

    expect(pathsOf(text, definition.id)).toContain(`triggers.${index}`);
  }),
);

propTest(
  "a step missing a field only a firing can give, under schedules alone, is an issue at that field",
  slow,
  property(definitions, schedule, unbound, (definition, timed, step) => {
    const text = fileOf({
      ...partsOf(definition),
      triggers: [triggerMap(timed)],
      steps: [stepMap(step)],
    });

    expect(
      pathsOf(text, definition.id).some((path) => path.startsWith("steps.0.")),
    ).toBe(true);
  }),
);

propTest(
  "by-repo under schedules alone is an issue at the coordinator",
  slow,
  property(definitions, schedule, (definition, timed) => {
    const parts = partsOf(definition);

    const text = fileOf({
      fields: { ...parts.fields, coordinator: "by-repo" },
      triggers: [triggerMap(timed)],
      steps: [stepMap(StepCall.cases.noop.make({}))],
    });

    expect(pathsOf(text, definition.id)).toContain("coordinator");
  }),
);

propTest(
  "every fault of a file with several is reported",
  slow,
  property(definitions, agent, (definition, first) => {
    const text = fileOf({
      fields: partsOf(definition).fields,
      triggers: [{ schedule: { cron: "nope" } }, { webhook: {} }],
      steps: [stepMap(first), { frobnicate: {} }],
    });

    const found = pathsOf(text, "elsewhere");

    for (const path of ["id", "steps.0", "steps.1", "triggers.1"]) {
      expect(found).toContain(path);
    }

    expect(found.some((path) => path.startsWith("triggers.0"))).toBe(true);
  }),
);

propTest(
  "any text gives a result and never throws",
  property(gen.string({ maxLength: 120 }), (text) => {
    const result = parse(text, "labels");

    expect(Result.isSuccess(result) || result.failure.length > 0).toBe(true);
  }),
);

propTest(
  "any front matter gives a result and never throws",
  property(gen.string({ maxLength: 120 }), (inner) => {
    const result = parse(`---\n${inner}\n---\nbody`, "labels");

    expect(Result.isSuccess(result) || result.failure.length > 0).toBe(true);
  }),
);

const header = [
  "---",
  "id: ci",
  "title: CI",
  'description: ""',
  "coordinator: by-repo",
  "enabled: true",
  "when: any-time",
  "coalesce: head-sha",
  "triggers:",
  "  - by-hand: {}",
  "steps:",
  "  - ci: {}",
].join("\n");

const body = [
  "Notes.",
  "",
  "## Prompt: fix-ci",
  "",
  "Fix the build.",
  "",
  "### Detail",
  "Keep it small.",
  "",
  "## Prompt: fix-lint",
  "",
  "Fix the lint.",
  "",
  "## Something else",
  "Not a prompt.",
].join("\n");

const agentStep = (prompt: string, prompts?: string) =>
  [
    "  - agent:",
    "      role: investigator",
    `      prompt: ${prompt}`,
    ...(prompts === undefined ? [] : [`      prompts: { lint: ${prompts} }`]),
    "      output: change",
  ].join("\n");

test("an agent's section prompts become the body's sections, up to the next heading", () => {
  const text = `${header}\n${agentStep("section:fix-ci", "section:fix-lint")}\n---\n\n${body}\n`;
  const result = parse(text, "ci");

  expect(Result.isSuccess(result)).toBe(true);

  if (Result.isFailure(result)) return;

  expect(result.success.steps[1]).toEqual(
    StepCall.cases.agent.make({
      role: "investigator",
      prompt: "Fix the build.\n\n### Detail\nKeep it small.",
      prompts: { lint: "Fix the lint." },
      output: "change",
    }),
  );
});

test("a section that isn't there, or is empty, is an issue at its prompt", () => {
  const missing = parse(
    `${header}\n${agentStep("section:nope")}\n---\n\n${body}\n`,
    "ci",
  );

  expect(Result.isFailure(missing) ? missing.failure : []).toEqual([
    {
      path: "steps.1.prompt",
      message: 'There is no "## Prompt: nope" section',
    },
  ]);

  const empty = parse(
    `${header}\n${agentStep("section:nope")}\n---\n\n## Prompt: nope\n## Next\nx\n`,
    "ci",
  );

  expect(Result.isFailure(empty) ? empty.failure : []).toEqual([
    {
      path: "steps.1.prompt",
      message: 'The "## Prompt: nope" section is empty',
    },
  ]);
});

test("a file with no front matter, or YAML that doesn't parse, is one issue at the root", () => {
  for (const text of [
    "Just words.",
    "---\nid: ci\nno end",
    "---\n: [\n---\n",
  ]) {
    const result = parse(text, "ci");

    expect(Result.isFailure(result) ? result.failure : []).toEqual([
      { path: "", message: expect.any(String) },
    ]);
  }
});

test("a step with no input is written as an empty map, and extra properties are refused", () => {
  expect(Result.isSuccess(parse(`${header}\n---\n`, "ci"))).toBe(true);

  const extra = parse(
    `${header.replace("  - ci: {}", "  - noop: { surprise: true }")}\n---\n`,
    "ci",
  );

  expect(
    Result.isFailure(extra) &&
      extra.failure.some((each) => each.path.startsWith("steps.0")),
  ).toBe(true);
});

test("an empty trigger list binds nothing, so by-repo is still an issue", () => {
  const result = parse(
    `${header.replace("triggers:\n  - by-hand: {}", "triggers: []")}\n---\n`,
    "ci",
  );

  expect(Result.isFailure(result) ? result.failure : []).toContainEqual({
    path: "coordinator",
    message: "Nothing fires this with a repository to route by",
  });
});
