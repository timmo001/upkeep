/**
 * The Automations sheet's wording, as property tests: any five-field cron
 * line reads as words without throwing, a line `cronstrue` can't read comes
 * back as written, and every trigger, `when` and coalescing mode has a
 * non-empty line.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  Trigger,
  type Coalesce,
  type When,
} from "@upkeep/api/automations/Schema";
import { RepoSlug } from "@upkeep/api/ids";
import {
  coalesceWords,
  cronWords,
  shortTriggerWords,
  triggerWords,
  whenWords,
} from "./schedule.ts";

const field = (min: number, max: number) =>
  gen.oneOf(
    gen.int({ min, max }).map(String),
    gen.constant("*"),
    gen.int({ min, max }).map((n) => `*/${Math.max(1, n)}`),
  );

const cronGen = gen
  .tuple(field(0, 59), field(0, 23), field(1, 28), field(1, 12), field(0, 6))
  .map((fields) => fields.join(" "));

propTest(
  "a five-field cron line reads as words",
  property(cronGen, (cron) => {
    const words = cronWords(cron);

    expect(words.length).toBeGreaterThan(0);
    expect(words).not.toEqual(cron);
  }),
);

propTest(
  "a trigger always has a line",
  property(cronGen, (cron) => {
    expect(
      triggerWords(Trigger.cases.Schedule.make({ cron })).length,
    ).toBeGreaterThan(0);
  }),
);

test("a line cronstrue can't read comes back as written", () => {
  expect(cronWords("not a cron")).toEqual("not a cron");
});

test("a row's trigger is short: kinds named once, nothing of the filters", () => {
  expect(
    shortTriggerWords([
      Trigger.cases.GitHub.make({ event: "push", defaultBranch: true }),
      Trigger.cases.GitHub.make({ event: "push" }),
      Trigger.cases.ByHand.make({}),
    ]),
  ).toEqual("GitHub push · By hand");
  expect(shortTriggerWords([])).toEqual("");
});

test("every trigger, when and coalescing mode has a line", () => {
  const triggers = [
    Trigger.cases.GitHub.make({
      event: "push",
      repos: [RepoSlug.make("timmo001/upkeep")],
      defaultBranch: true,
    }),
    Trigger.cases.Upkeep.make({ event: "release" }),
    Trigger.cases.ByHand.make({}),
  ];

  for (const trigger of triggers)
    expect(triggerWords(trigger).length).toBeGreaterThan(0);

  const whens: ReadonlyArray<When> = ["work-time", "any-time", "overnight"];

  const modes: ReadonlyArray<Coalesce> = [
    "none",
    "head-sha",
    "release-burst",
    "repo",
  ];

  for (const when of whens) expect(whenWords(when).length).toBeGreaterThan(0);

  for (const coalesce of modes)
    expect(coalesceWords(coalesce).length).toBeGreaterThan(0);

  expect(
    triggerWords(
      Trigger.cases.GitHub.make({ event: "push", defaultBranch: true }),
    ),
  ).toEqual("GitHub push, default branch only");
});
