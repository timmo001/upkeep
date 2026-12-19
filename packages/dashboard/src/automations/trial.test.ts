/**
 * What a run came to, as the sheet reads it: an end row decodes into its
 * result, agent flag, steps and held outputs, any other row decodes to
 * nothing, the gate's answer keeps the server's own reason, and every output
 * has a line.
 */
import { expect, test } from "bun:test";
import {
  HeldId,
  type Json,
  LogEntryId,
  RepoSlug,
  RunId,
} from "@upkeep/api/ids";
import { DateTime } from "effect";
import type { Entry } from "@upkeep/api/log/Schema";
import { GateDecision } from "@upkeep/api/runs/Schema";
import { Output } from "@upkeep/api/steps";
import { decidingStep, decisionWords, endedOf, outputWords } from "./trial.ts";

const row = (data: Json, kind: Entry["kind"] = "run"): Entry => ({
  id: LogEntryId.make("log_1"),
  at: DateTime.makeUnsafe(0),
  kind,
  text: "Demo done",
  notable: true,
  level: "info",
  run: RunId.make("run_1"),
  data,
});

test("an end row decodes into what the run came to", () => {
  const ended = endedOf(
    row({
      result: "held",
      merged: 0,
      agent: false,
      steps: 1,
      outputs: [
        Output.cases.Held.make({
          held: HeldId.make("held_1"),
          title: "Merge it?",
          summary: "A bump",
        }),
      ],
    }),
  );

  expect(ended?.result).toEqual("held");
  expect(ended?.agent).toEqual(false);
  expect(ended?.outputs.length).toEqual(1);
  expect(ended === undefined ? -1 : decidingStep(ended)).toEqual(0);
});

test("a row that isn't an end decodes to nothing", () => {
  expect(endedOf(row(null))).toBeUndefined();
  expect(endedOf(row({ result: "done" }))).toBeUndefined();
  expect(endedOf(row({ result: "done" }, "system"))).toBeUndefined();
});

test("the gate's reason is shown as the server gave it", () => {
  expect(
    decisionWords(GateDecision.cases.Refused.make({ reason: "off" })),
  ).toEqual("Refused: off");
  expect(
    decisionWords(GateDecision.cases.Refused.make({ reason: "own push" })),
  ).toEqual("Refused: own push");
  expect(decisionWords(GateDecision.cases.Queued.make({}))).toEqual("Queued");
});

test("every output has a line", () => {
  const outputs = [
    Output.cases.PullRequest.make({
      repo: RepoSlug.make("timmo001/upkeep"),
      number: 4,
    }),
    Output.cases.Held.make({
      held: HeldId.make("held_1"),
      title: "Merge it?",
      summary: "",
    }),
  ];

  for (const output of outputs)
    expect(outputWords(output).length).toBeGreaterThan(0);
});
