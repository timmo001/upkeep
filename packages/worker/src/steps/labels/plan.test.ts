/**
 * Properties of the label plan, and the cases lifted from the label job it
 * replaces as named examples. Applying `plan`'s changes to what's there gives
 * exactly what the manifest wants plus the labels kept or used; a label found
 * by an alias is renamed in place, never created beside the old one; no
 * current label is claimed twice.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Change, key, plan, type Label, type Wanted } from "./plan.ts";

const words = [
  "bug",
  "feature",
  "docs",
  "web ui",
  "chore",
  "ci",
  "bugfix",
  "enhancement",
  "oldie",
  "legacy",
];

const form = (word: string, index: number) =>
  [
    word,
    word.replace(/^./, (first) => first.toUpperCase()),
    word.replaceAll(" ", "-"),
    word.replaceAll(" ", "_"),
    word.toUpperCase(),
  ][index] ?? word;

const colors = ["d73a4a", "D73A4A", "0075ca"];
const descriptions = ["", "Something broke"];

const slot = gen.record({
  present: gen.bool(),
  form: gen.int({ min: 0, max: 4 }),
  color: gen.int({ min: 0, max: 2 }),
  description: gen.int({ min: 0, max: 1 }),
  aliases: gen.array(
    gen.record({
      word: gen.int({ min: 0, max: 9 }),
      form: gen.int({ min: 0, max: 4 }),
    }),
    { minLength: 0, maxLength: 2 },
  ),
  kept: gen.bool(),
  used: gen.bool(),
});

const slots = gen.array(slot, { minLength: 10, maxLength: 10 });

const scenario = gen.tuple(slots, slots);

interface Case {
  readonly wanted: ReadonlyArray<Wanted>;
  readonly current: ReadonlyArray<Label>;
  readonly keep: ReadonlyArray<string>;
  readonly used: ReadonlySet<string>;
}

interface Slot {
  readonly present: boolean;
  readonly form: number;
  readonly color: number;
  readonly description: number;
  readonly aliases: ReadonlyArray<{
    readonly word: number;
    readonly form: number;
  }>;
  readonly kept: boolean;
  readonly used: boolean;
}

/** Wanted labels from the first six words, current ones from all ten. */
const build = ([wanteds, currents]: readonly [
  ReadonlyArray<Slot>,
  ReadonlyArray<Slot>,
]): Case => {
  const wanted = wanteds.flatMap((row, index): Array<Wanted> =>
    index < 6 && row.present
      ? [
          {
            name: form(words[index] ?? "", row.form),
            color: colors[row.color] ?? "",
            description: descriptions[row.description] ?? "",
            aliases: row.aliases.map((alias) =>
              form(words[alias.word] ?? "", alias.form),
            ),
          },
        ]
      : [],
  );

  const current = currents.flatMap((row, index): Array<Label> =>
    row.present
      ? [
          {
            name: form(words[index] ?? "", row.form),
            color: colors[row.color] ?? "",
            description: descriptions[row.description] ?? "",
          },
        ]
      : [],
  );

  const keep = currents.flatMap((row, index) =>
    row.present && row.kept ? [form(words[index] ?? "", row.form)] : [],
  );

  const used = new Set(
    currents.flatMap((row, index) =>
      row.present && row.used ? [form(words[index] ?? "", row.form)] : [],
    ),
  );

  return { wanted, current, keep, used };
};

/** What GitHub holds after the changes, with the unknown labels in `used` left alone. */
const apply = (
  current: ReadonlyArray<Label>,
  changes: ReadonlyArray<Change>,
  used: ReadonlySet<string>,
) => {
  const state = new Map(current.map((label) => [label.name, label]));

  for (const change of changes)
    Change.match(change, {
      Create: ({ label }) => {
        expect(state.has(label.name)).toBe(false);
        state.set(label.name, label);
      },
      Update: ({ from, label }) => {
        expect(state.has(from)).toBe(true);
        state.delete(from);
        state.set(label.name, label);
      },
      Unknown: ({ name }) => {
        expect(state.has(name)).toBe(true);

        if (!used.has(name)) state.delete(name);
      },
    });

  return [...state.values()];
};

const same = (a: Label, b: Label) =>
  a.name === b.name &&
  a.color.toLowerCase() === b.color.toLowerCase() &&
  a.description === b.description;

propTest(
  "applying the changes gives the wanted labels plus the kept and used ones, each once",
  property(scenario, (input) => {
    const { wanted, current, keep, used } = build(input);
    const after = apply(current, plan(wanted, current, keep), used);

    expect(new Set(after.map((label) => label.name)).size).toBe(after.length);

    for (const label of wanted)
      expect(after.some((found) => same(found, label))).toBe(true);

    const keptKeys = new Set(keep.map(key));

    for (const label of after) {
      if (wanted.some((want) => same(label, want))) continue;

      const untouched = current.find((old) => old.name === label.name);

      expect(untouched).toEqual(label);
      expect(keptKeys.has(key(label.name)) || used.has(label.name)).toBe(true);
    }
  }),
);

propTest(
  "planning again on the result changes nothing but the used labels left",
  property(scenario, (input) => {
    const { wanted, current, keep, used } = build(input);
    const after = apply(current, plan(wanted, current, keep), used);
    const again = plan(wanted, after, keep);

    for (const change of again)
      Change.match(change, {
        Create: () => expect.unreachable("created again"),
        Update: () => expect.unreachable("updated again"),
        Unknown: ({ name }) => expect(used.has(name)).toBe(true),
      });
  }),
);

propTest(
  "a label on keep is never unknown",
  property(scenario, (input) => {
    const { wanted, current, keep } = build(input);
    const keptKeys = new Set(keep.map(key));

    for (const change of plan(wanted, current, keep))
      if (Change.guards.Unknown(change))
        expect(keptKeys.has(key(change.name))).toBe(false);
  }),
);

propTest(
  "no current label is claimed twice",
  property(scenario, (input) => {
    const { wanted, current, keep } = build(input);
    const changes = plan(wanted, current, keep);

    const touched = changes.flatMap((change) =>
      Change.match(change, {
        Create: () => [],
        Update: ({ from }) => [from],
        Unknown: ({ name }) => [name],
      }),
    );

    expect(new Set(touched).size).toBe(touched.length);
  }),
);

propTest(
  "a label reachable by an alias is renamed in place, never created beside the old one",
  property(
    gen.int({ min: 0, max: 4 }),
    gen.int({ min: 0, max: 4 }),
    gen.int({ min: 0, max: 5 }),
    (nameForm, aliasForm, other) => {
      const name = form("bug", nameForm);
      const alias = form("bugfix", aliasForm);
      const color = colors[0] ?? "";
      const base = { color, description: "" };
      const spare = form(words[other] ?? "", 0);

      const changes = plan(
        [{ ...base, name, aliases: [alias] }],
        [
          { ...base, name: alias },
          ...(key(spare) === key(name) ? [] : [{ ...base, name: spare }]),
        ],
      );

      expect(changes.filter(Change.guards.Create)).toEqual([]);

      expect(changes).toContainEqual(
        Change.cases.Update.make({ from: alias, label: { ...base, name } }),
      );
    },
  ),
);

propTest(
  "two wanted labels with overlapping aliases rename the label once, and a name outranks an alias",
  property(gen.int({ min: 0, max: 4 }), (aliasForm) => {
    const alias = form("legacy", aliasForm);
    const base = { color: "d73a4a", description: "" };

    const changes = plan(
      [
        { ...base, name: "Bug", aliases: [alias] },
        { ...base, name: "Fix", aliases: [alias] },
      ],
      [{ ...base, name: alias }],
    );

    expect(changes).toEqual([
      Change.cases.Update.make({
        from: alias,
        label: { ...base, name: "Bug" },
      }),
      Change.cases.Create.make({ label: { ...base, name: "Fix" } }),
    ]);
  }),
);

test("a wanted label's name outranks an earlier wanted label's alias for the same current label", () => {
  const base = { color: "d73a4a", description: "" };

  const changes = plan(
    [
      { ...base, name: "Bug", aliases: ["legacy"] },
      { ...base, color: "0075ca", name: "legacy" },
    ],
    [{ ...base, name: "legacy" }],
  );

  expect(changes).toEqual([
    Change.cases.Create.make({ label: { ...base, name: "Bug" } }),
    Change.cases.Update.make({
      from: "legacy",
      label: { ...base, color: "0075ca", name: "legacy" },
    }),
  ]);
});

const bug = { name: "Bug", color: "d73a4a", description: "Something broke" };

test("an alias renames the label in place rather than creating a new one", () => {
  const changes = plan(
    [{ ...bug, name: "Bug Fix", aliases: ["bugfix"] }],
    [{ ...bug, name: "bugfix" }],
  );

  expect(changes).toEqual([
    Change.cases.Update.make({
      from: "bugfix",
      label: { ...bug, name: "Bug Fix" },
    }),
  ]);
});

test("a label that already matches is left alone, ignoring color case", () => {
  expect(plan([bug], [{ ...bug, color: "D73A4A" }])).toEqual([]);
});

test("a name differing only in case is fixed, and unclaimed labels are unknown", () => {
  const changes = plan(
    [bug],
    [
      { ...bug, name: "bug" },
      { ...bug, name: "wontfix" },
    ],
  );

  expect(changes).toEqual([
    Change.cases.Update.make({ from: "bug", label: bug }),
    Change.cases.Unknown.make({ name: "wontfix" }),
  ]);
});

test("a kebab-case name is renamed to the manifest's", () => {
  const web = { ...bug, name: "Web UI" };

  expect(plan([web], [{ ...web, name: "web-ui" }])).toEqual([
    Change.cases.Update.make({ from: "web-ui", label: web }),
  ]);
});

test("a missing label is created", () => {
  expect(plan([bug], [])).toEqual([Change.cases.Create.make({ label: bug })]);
});

test("a label on the keep list is never unknown", () => {
  expect(
    plan([], [{ ...bug, name: "hacktoberfest" }], ["Hacktoberfest"]),
  ).toEqual([]);
});

test("a kept label the manifest wants is updated in place, not created beside", () => {
  expect(
    plan([bug], [{ ...bug, name: "bug", color: "ffffff" }], ["bug"]),
  ).toEqual([Change.cases.Update.make({ from: "bug", label: bug })]);
});
