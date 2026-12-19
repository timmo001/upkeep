/**
 * What `dot up <stage> --json` printing means, as properties: a printed
 * result decodes back to itself, a stage that changed nothing is always
 * `Nothing`, a failed one is always `Failed`, and a change to skills or agent
 * plugins always adds the agents stage, except when the agents stage is the
 * one that ran. Non-results are refused, the command fills `{stage}` and
 * `{machine}` in every argument in one pass and never the program, and only
 * plain names (letters, digits, hyphens) are fit to go into it.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { expect, test } from "bun:test";
import { Predicate, Result } from "effect";
import {
  agentsStage,
  commandFor,
  decide,
  isIdentifier,
  readStage,
  type StageResult,
} from "./stage.ts";

const action = gen.record({
  status: gen.constantFrom("ok", "updated", "skipped"),
  message: gen.string({ maxLength: 12 }),
  notable: gen.bool(),
});

const result = gen.record({
  stage: gen.constantFrom("first-party", "packages", "skills", "agents"),
  changed: gen.bool(),
  failed: gen.bool(),
  actions: gen.array(action, { maxLength: 4 }),
  skillsChanged: gen.bool(),
  pluginsChanged: gen.bool(),
});

const printed = (value: StageResult) => JSON.stringify(value);

propTest(
  "a printed result decodes back to itself",
  property(result, (value) => {
    const read = readStage(printed(value));

    expect(Result.isSuccess(read) && read.success).toEqual(value);
  }),
);

propTest(
  "a failed stage is Failed, and one that changed nothing is Nothing",
  property(result, (value, cx) => {
    const decision = decide(value);

    cx.collect(value.failed ? "failed" : value.changed ? "changed" : "quiet");

    if (value.failed) expect(Predicate.isTagged(decision, "Failed")).toBe(true);
    else if (!value.changed)
      expect(Predicate.isTagged(decision, "Nothing")).toBe(true);
    else expect(Predicate.isTagged(decision, "Changed")).toBe(true);
  }),
);

propTest(
  "a change to skills or plugins always adds the agents stage",
  property(result, (value) => {
    const decision = decide({ ...value, failed: false, changed: true });

    expect(Predicate.isTagged(decision, "Changed")).toBe(true);

    if (!Predicate.isTagged(decision, "Changed")) return;

    expect(decision.agents).toBe(
      value.stage !== agentsStage &&
        (value.skillsChanged || value.pluginsChanged),
    );
    expect(decision.notable).toEqual(
      value.actions.flatMap((each) => (each.notable ? [each.message] : [])),
    );
  }),
);

propTest(
  "text that isn't a result is refused",
  property(gen.string({ maxLength: 20 }), (text) => {
    expect(Result.isFailure(readStage(`not json ${text}`))).toBe(true);
    expect(Result.isFailure(readStage(JSON.stringify({ stage: text })))).toBe(
      true,
    );
  }),
);

propTest(
  "the command fills the stage and machine in every part",
  property(
    gen.constantFrom("first-party", "skills"),
    gen.constantFrom("desktop", "station"),
    (stage, machine) => {
      const [head, ...rest] = commandFor(
        ["ssh", "{machine}", "dot up {stage} --json"],
        stage,
        machine,
      );

      expect(head).toBe("ssh");
      expect(rest).toEqual([machine, `dot up ${stage} --json`]);
    },
  ),
);

test("a result without the skills and plugins fields still reads", () => {
  const read = readStage(
    JSON.stringify({
      stage: "packages",
      changed: true,
      failed: false,
      actions: [],
    }),
  );

  expect(Result.isSuccess(read)).toBe(true);
});

const nameChars = gen.constantFrom(
  ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-".split(
    "",
  ),
);

const unsafe = gen.constantFrom(
  ";",
  "|",
  "&",
  "$",
  "`",
  " ",
  "/",
  "\n",
  "{",
  "}",
  "'",
  '"',
  ".",
  "*",
);

propTest(
  "letters, digits and hyphens are names, and any other character isn't",
  property(gen.array(nameChars, { maxLength: 8 }), unsafe, (chars, bad, cx) => {
    const name = `a${chars.join("")}`;

    expect(isIdentifier(name)).toBe(true);
    expect(isIdentifier(`${name}${bad}b`)).toBe(false);
    expect(isIdentifier(`${bad}${name}`)).toBe(false);
    expect(isIdentifier(`-${name}`)).toBe(false);

    cx.collect(bad === "$" ? "dollar" : "other");
  }),
);

test("shell metacharacters and option-looking names aren't names", () => {
  for (const text of [
    "",
    "first-party; rm -rf /",
    "$(touch pwned)",
    "`id`",
    "a|b",
    "a && b",
    "--help",
    "-rf",
    "../etc",
    "{machine}",
    "a\nb",
  ])
    expect(isIdentifier(text)).toBe(false);

  for (const text of ["first-party", "skills", "A1", "9-lives", "omarchy-xps"])
    expect(isIdentifier(text)).toBe(true);
});

test("a value that reads {machine} isn't filled a second time", () => {
  expect(
    commandFor(["ssh", "{machine}", "dot up {stage}"], "{machine}", "box"),
  ).toEqual(["ssh", "box", "dot up {machine}"]);

  expect(
    commandFor(["dot", "{machine} {stage}"], "{stage}", "{machine}"),
  ).toEqual(["dot", "{machine} {stage}"]);
});

test("the program is never filled", () => {
  expect(commandFor(["{stage}", "{machine}"], "evil", "box")).toEqual([
    "{stage}",
    "box",
  ]);
});

propTest(
  "whatever the values are, an argument gets each exactly as given",
  property(
    gen.string({ maxLength: 12 }),
    gen.string({ maxLength: 12 }),
    (stage, machine) => {
      expect(
        commandFor(["prog", "{stage}", "{machine}"], stage, machine),
      ).toEqual(["prog", stage, machine]);
    },
  ),
);
