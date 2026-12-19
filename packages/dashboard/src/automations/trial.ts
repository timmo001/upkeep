/**
 * What a Try it run or a by-hand run came to, as the sheet shows it, a pure
 * module: the gate's answer in the words the server returned it in, the
 * run's end row (`data` of the Log row `run-end:<run>` the Runs service
 * writes, carrying every step's outcome and every output held) read back
 * into a shape, and each output in a line. The sheet never guesses a
 * refusal: `Refused` carries the gate's own reason.
 */
import type { Entry } from "@upkeep/api/log/Schema";
import { GateDecision } from "@upkeep/api/runs/Schema";
import { Output } from "@upkeep/api/steps";
import { DateTime, Option, Schema } from "effect";

const Ended = Schema.Struct({
  result: Schema.String,
  agent: Schema.Boolean,
  /** How many steps ran: the last one is the one that decided. */
  steps: Schema.Int,
  outputs: Schema.Array(Output),
});

export type Ended = typeof Ended.Type;

const decodeEnded = Schema.decodeUnknownOption(Ended);

/** A run's end, from its Log row; nothing for any other row. */
export const endedOf = (entry: Entry): Ended | undefined =>
  entry.kind === "run" && entry.run !== undefined && entry.data !== undefined
    ? Option.getOrUndefined(decodeEnded(entry.data))
    : undefined;

export const decisionWords = (decision: GateDecision): string =>
  GateDecision.match(decision, {
    Refused: (found) => `Refused: ${found.reason}`,
    Deferred: (found) =>
      `Deferred until ${DateTime.toDate(found.until).toLocaleString()}`,
    Merged: (found) => `Merged into ${found.into}`,
    Queued: () => "Queued",
  });

export const outputWords = (output: Output): string =>
  Output.match(output, {
    Push: (found) => `Push to ${found.branch} on ${found.repo}`,
    PullRequest: (found) => `Pull request ${found.repo}#${found.number}`,
    Comment: (found) =>
      `Comment on ${found.repo}#${found.number}: ${found.body}`,
    Labels: (found) => `Labels on ${found.repo}: ${found.changed.join(", ")}`,
    Report: (found) => `Report: ${found.title}`,
    Held: (found) => `Held for you: ${found.title}`,
    Work: (found) => `Work ${found.work}`,
  });

/** The step that decided, counting from 0: the last one that ran, since a script check that finds nothing ends the run. */
export const decidingStep = (ended: Ended) => ended.steps - 1;
