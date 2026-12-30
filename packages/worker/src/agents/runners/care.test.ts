import { expect, test } from "bun:test";
import { RunId } from "@upkeep/api/ids";
import { StartSpec } from "@upkeep/api/sessions/Schema";
import { StepCall } from "@upkeep/api/steps";
import { Schema } from "effect";
import { isMachineCare, noteRun } from "./care.ts";
import { markingFor } from "./meta.ts";

const id = Schema.decodeSync(RunId);

const spec = Schema.decodeSync(StartSpec)({
  title: "Disk",
  role: "investigator",
  why: "test",
  prompt: "",
});

test("only a run of an automation with machine stages is machine care", () => {
  noteRun({
    id: id("care"),
    steps: [
      StepCall.cases.noop.make({}),
      StepCall.cases["machine-stages"].make({ stage: "disk" }),
    ],
  });

  noteRun({ id: id("plain"), steps: [StepCall.cases.noop.make({})] });

  expect(isMachineCare(id("care"))).toBe(true);
  expect(isMachineCare(id("plain"))).toBe(false);
  expect(isMachineCare(id("unknown"))).toBe(false);
  expect(isMachineCare(undefined)).toBe(false);
});

test("a session is marked only for machine care", () => {
  expect(markingFor("k", spec, "headless", true).upkeep).toHaveProperty(
    "machineCare",
    true,
  );

  expect(markingFor("k", spec, "headless").upkeep).not.toHaveProperty(
    "machineCare",
  );
});
