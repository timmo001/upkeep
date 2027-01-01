/**
 * Properties of what Decisions shows: applying the stream's changes one by
 * one gives the server's `HeldOrder` of the final state, and no superseded,
 * withdrawn or answered item is ever visible, whatever the split and
 * coordinator filter.
 */
import { expect } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { heldOrder } from "@upkeep/api/held/order";
import type { Held, HeldKind, HeldState } from "@upkeep/api/held/Schema";
import { CoordinatorId, HeldId } from "@upkeep/api/ids";
import { defaultScope, type Scope } from "@upkeep/api/pull-requests";
import { pushNowSubject, skillsSubject } from "@upkeep/api/runs/heal";
import { DateTime, Schema } from "effect";
import { patched } from "../search/patched.ts";
import {
  applyHeld,
  asksQuestion,
  type Category,
  categories,
  categoryOf,
  chipOf,
  choicesOf,
  isPull,
  countsOf,
  Entry,
  entriesOf,
  type EntryFilter,
  groupsOf,
  neighbour,
  quickChoiceOf,
  revealing,
  reviewOf,
  settleOf,
  shortTitle,
  shownEntries,
  visible,
} from "./view.ts";

const kinds: ReadonlyArray<HeldKind> = [
  "decision",
  "permission",
  "review",
  "failure",
  "output",
  "wiki-change",
  "unowned-session",
  "asks-you",
  "landing",
];

const states: ReadonlyArray<HeldState> = [
  "open",
  "answered",
  "superseded",
  "withdrawn",
];

const general = Schema.decodeUnknownSync(CoordinatorId)("general");

const coordinators = [
  general,
  Schema.decodeUnknownSync(CoordinatorId)("upkeep"),
  Schema.decodeUnknownSync(CoordinatorId)("kestrel"),
];

const splits: ReadonlyArray<Scope> = ["personal", "work", "all"];

interface Row {
  readonly id: number;
  readonly kind: HeldKind;
  readonly state: HeldState;
  readonly urgent: boolean;
  readonly area: "personal" | "work";
  readonly coordinator: number;
  readonly age: number;
}

const rows = gen.record({
  id: gen.int({ min: 0, max: 5 }),
  kind: gen.constantFrom(...kinds),
  state: gen.constantFrom(...states),
  urgent: gen.bool(),
  area: gen.constantFrom("personal" as const, "work" as const),
  coordinator: gen.int({ min: 0, max: coordinators.length - 1 }),
  age: gen.int({ min: 0, max: 4 }),
});

const toHeld = (value: Row): Held => ({
  id: Schema.decodeUnknownSync(HeldId)(`held_${value.id}`),
  kind: value.kind,
  coordinator: coordinators[value.coordinator] ?? general,
  title: `Item ${value.id}`,
  summary: "",
  choices: [],
  about: {},
  urgent: value.urgent,
  area: value.area,
  state: value.state,
  createdAt: DateTime.makeUnsafe(value.age * 1000),
});

const item = rows.map(toHeld);

const loaded = gen
  .array(item, { minLength: 0, maxLength: 6 })
  .map((list) =>
    list
      .filter(
        (held, index) =>
          list.findIndex((other) => other.id === held.id) === index,
      )
      .map((held): Held => patched(held, { state: "open" as const })),
  );

const changes = gen.array(item, { minLength: 0, maxLength: 14 });

propTest(
  "applying the changes one by one is the held order of the final state",
  property(loaded, changes, (start, stream) => {
    const applied = stream.reduce(applyHeld, heldOrder(start));

    const latest = new Map<Held["id"], Held>();

    for (const held of [...start, ...stream]) latest.set(held.id, held);

    const expected = heldOrder(
      [...latest.values()].filter((held) => held.state === "open"),
    );

    expect(applied.map((held) => held.id)).toEqual(
      expected.map((held) => held.id),
    );
  }),
);

propTest(
  "no superseded, withdrawn or answered item is ever visible, under any filter",
  property(
    gen.array(item, { minLength: 0, maxLength: 12 }),
    gen.constantFrom<Scope | undefined>(undefined, ...splits),
    gen.option(gen.int({ min: 0, max: coordinators.length - 1 })),
    gen.constantFrom(...splits),
    (items, split, only, opensOn) => {
      const coordinator =
        only === null ? undefined : (coordinators[only] ?? general);

      const shown = visible(items, { split, coordinator }, opensOn);
      const wanted = split ?? opensOn;

      for (const held of shown) {
        expect(held.state).toBe("open");

        if (coordinator !== undefined)
          expect(held.coordinator).toBe(coordinator);

        if (wanted !== "all") expect(held.area).toBe(wanted);
      }
    },
  ),
);

propTest(
  "a view opens on All, or with the split following work time on work's in work time and not away, personal otherwise",
  property(gen.bool(), gen.bool(), gen.bool(), (follows, workTime, away) => {
    expect(defaultScope(follows, { workTime, away })).toBe(
      !follows ? "all" : workTime && !away ? "work" : "personal",
    );
  }),
);

propTest(
  "closing an item that isn't in the list hands the same list back",
  property(loaded, item, (start, change) => {
    const list = heldOrder(start);
    const present = list.some((held) => held.id === change.id);

    if (!present && change.state !== "open")
      expect(applyHeld(list, change)).toBe(list);
  }),
);

const open = item.map((held) => patched(held, { state: "open" as const }));

const listed = gen.array(open, { minLength: 1, maxLength: 10 }).map((list) =>
  entriesOf(
    list.filter(
      (held, index) =>
        list.findIndex((other) => other.id === held.id) === index,
    ),
    [],
  ),
);

const nameOf = (id: CoordinatorId) => id;

propTest(
  "opening the list for an entry always shows it, whatever the filter was",
  property(
    listed,
    gen.int({ min: 0, max: 9 }),
    gen.constantFrom<Scope | undefined>(undefined, ...splits),
    gen.int({ min: 0, max: coordinators.length - 1 }),
    gen.constantFrom<Category | undefined>(
      undefined,
      ...categories.map((each) => each.id),
    ),
    gen.constantFrom("", "item", "zzz"),
    (entries, at, split, only, category, query) => {
      const wanted = entries[at % entries.length];

      if (wanted === undefined) return;

      const filter: EntryFilter = {
        split,
        coordinator: coordinators[only] ?? general,
        category,
        query,
      };

      const next = revealing(filter, entries, wanted.id, "all", nameOf);

      // Whatever the default turns out to be when work time arrives after the sheet opens
      for (const opensOn of splits) {
        expect(
          shownEntries(entries, next, opensOn, nameOf).map((entry) => entry.id),
        ).toContain(wanted.id);
      }
    },
  ),
);

propTest(
  "every entry is in exactly one group, and the counts add up to the entries",
  property(listed, (entries) => {
    const groups = groupsOf(entries);

    expect(
      groups.flatMap((group) => group.entries.map((entry) => entry.id)).sort(),
    ).toEqual(entries.map((entry) => entry.id).sort());

    const counts = countsOf(entries);

    for (const group of groups)
      expect(counts.get(group.category)).toBe(group.entries.length);
  }),
);

propTest(
  "stepping through the shown ids stays on them and never leaves the ends",
  property(
    gen.array(gen.int({ min: 0, max: 20 }), { minLength: 1, maxLength: 8 }),
    gen.int({ min: -1, max: 9 }),
    gen.constantFrom<1 | -1>(1, -1),
    (numbers, from, by) => {
      const ids = [...new Set(numbers)].map(String);
      const start = ids[from];

      expect(ids).toContain(neighbour(ids, start, by) ?? "");
    },
  ),
);

propTest(
  "a skill change is never called a failure, and a no-choice item that asks nothing gets no text box",
  property(item, gen.bool(), (held, skill) => {
    const made = patched(held, {
      kind: "failure" as const,
      choices: [],
      title: skill ? "Skill change needs you" : held.title,
    });

    const entry = Entry.Held({ id: made.id, item: made });

    expect(chipOf(entry)).toBe(skill ? "Skill change" : "Failure");
    expect(categoryOf(made)).toBe(skill ? "skill" : "failure");
    expect(asksQuestion(made)).toBe(false);
  }),
);

propTest(
  "a skill change keeps its category and chip whichever step held it, by its subject and not its title",
  property(
    item,
    gen.constantFrom(...(["failure", "output", "review"] as const)),
    gen.constantFrom(
      skillsSubject("Skill copies"),
      pushNowSubject("skills-sync"),
    ),
    (held, kind, subject) => {
      const made = patched(held, {
        kind,
        title: "Skill copies for 2 repos",
        about: { subject },
      });

      expect(categoryOf(made)).toBe("skill");
      expect(chipOf(Entry.Held({ id: made.id, item: made }))).toBe(
        "Skill change",
      );
    },
  ),
);

propTest(
  "only a decision with no choices asks for text: a GitHub ask, a failure or an output with none, recommended or not, never gets a box",
  property(item, gen.constantFrom("a", "b", "none"), (held, said) => {
    const bare = patched(held, { choices: [] });

    const made =
      said === "none" ? bare : patched(bare, { recommendation: said });

    expect(asksQuestion(made)).toBe(made.kind === "decision");
  }),
);

propTest(
  "Review is offered for a wiki change, a review and a skill-change failure, and for nothing else, always opening the review sheet at the item",
  property(item, gen.bool(), (held, skill) => {
    const made = patched(held, {
      about: skill ? { subject: "skills:plannotator" } : {},
    });

    const link = reviewOf(made);

    const reviewable =
      made.kind === "wiki-change" ||
      made.kind === "review" ||
      (made.kind === "failure" && skill);

    expect(link !== undefined).toBe(reviewable);

    if (link !== undefined)
      expect(link.place).toEqual({ kind: "review", held: made.id });
  }),
);

propTest(
  "a row offers its recommendation as one press only when it's a choice the card answers with, never for a permission or a wiki change's Approve",
  property(
    item,
    gen.constantFrom("approve", "reject", "other"),
    (held, recommendation) => {
      const made = patched(held, {
        choices: [
          { id: "approve", label: "Approve all" },
          { id: "reject", label: "Reject all" },
        ],
        recommendation,
      });

      const quick = quickChoiceOf(made);

      if (made.kind === "permission") expect(quick).toBeUndefined();
      else if (made.kind === "wiki-change")
        expect(quick?.id === "reject").toBe(recommendation === "reject");
      else
        expect(quick?.id).toEqual(
          recommendation === "other" ? undefined : recommendation,
        );
    },
  ),
);

propTest(
  "a permission that carries a pull request is answered only on its full card: Review opens it, no answer is drawn or given from its card or row, and any press leads there; without the mark it's answered as it was",
  property(
    item,
    gen.constantFrom("allow-once", "deny", "other", undefined),
    gen.constantFrom(true, false),
    (held, picked, pull) => {
      const made = patched(held, {
        kind: "permission" as const,
        choices: [
          { id: "allow-once", label: "Allow once" },
          { id: "deny", label: "Deny" },
        ],
        recommendation: "allow-once",
        permission: {
          code: "gh.pr_create octocat/repo",
          sentence: "Open a pull request",
          required: true,
          ...(pull && { pull: true }),
        },
      });

      expect(isPull(made)).toBe(pull);
      expect(quickChoiceOf(made)).toBeUndefined();
      expect(reviewOf(made)?.place).toEqual(
        pull ? { kind: "review", held: made.id } : undefined,
      );
      expect(choicesOf(made).map((choice) => choice.id)).toEqual(
        pull ? [] : ["allow-once", "deny"],
      );
      expect(settleOf(made, picked)?.kind).toBe(
        pull
          ? "review"
          : picked === "allow-once" || picked === "deny"
            ? "answer"
            : undefined,
      );
    },
  ),
);

propTest(
  "a wiki-change batch and a pull request are never settled with Approve from a card, whatever is selected or recommended: Approve is not offered, and Do it or an empty Answer opens the Review sheet; every other kind answers exactly the choices it offers",
  property(
    item,
    gen.constantFrom("approve", "reject", "other"),
    gen.constantFrom("approve", "reject", "other", undefined),
    gen.constantFrom(true, false),
    (held, recommendation, picked, pull) => {
      const made = patched(held, {
        choices: [
          { id: "approve", label: "Approve all" },
          { id: "reject", label: "Reject all" },
        ],
        recommendation,
        ...(pull && { about: { subject: "pull:octocat/repo:branch" } }),
      });

      const wiki = made.kind === "wiki-change" || isPull(made);

      expect(choicesOf(made).some((choice) => choice.id === "approve")).toBe(
        !wiki,
      );

      for (const choice of [picked, made.recommendation]) {
        const settling = settleOf(made, choice);

        if (!wiki) {
          expect(settling).toEqual(
            choice === "approve" || choice === "reject"
              ? { kind: "answer", choice }
              : undefined,
          );

          continue;
        }

        expect(
          settling?.kind === "answer" && settling.choice === "approve",
        ).toBe(false);

        if (choice !== "reject") {
          expect(settling?.kind).toBe("review");
          expect(settling?.kind === "review" && settling.link.place).toEqual({
            kind: "review",
            held: made.id,
          });
        }
      }
    },
  ),
);

propTest(
  "a title is only shortened when it lists four or more repos, and never lengthened",
  property(gen.int({ min: 0, max: 8 }), (count) => {
    const repos = Array.from({ length: count }, (_, at) => `own/repo${at}`);
    const title = `A fix for Dependencies on ${repos.join(", ")} needs you`;
    const shown = shortTitle(title);

    if (count < 4) expect(shown).toBe(title);
    else
      expect(shown).toBe(`A fix for Dependencies on ${count} repos needs you`);

    expect(shown.length).toBeLessThanOrEqual(title.length);
  }),
);
