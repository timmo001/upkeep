/**
 * The `wiki-filing` step: lands the queued wiki proposals. Proposals already
 * hold each entry as it should read now, so `check` takes the oldest queued
 * ones that can land together, up to the batch, and `act` asks the Wiki to
 * land exactly those; the Wiki writes the one commit, keeps back a change
 * that would now overturn a decision of the user's and sends the notices.
 * Under `hold` nothing lands and one held item lists them.
 *
 * It never queues another run, however landing went: the next one comes from
 * the trigger, and the gate's backoff after a failure and its hourly cap are
 * what stop a failing filing looping.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import {
  defineStep,
  Output,
  StepFailed,
  type Finding,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import { Effect } from "effect";
import { RunLog } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { batchOf, findingOf, oldestQueued, proposalOf } from "./filing.ts";

const failed = (message: string) =>
  new StepFailed({ step: "wiki-filing", message, transient: false });

export const check = Effect.fn("wiki-filing.check")(function* (
  input: StepInput<"wiki-filing">,
  _context: StepContext,
) {
  const wiki = yield* Wiki;
  const runLog = yield* RunLog;
  const proposals = yield* wiki.proposals();
  const picked = oldestQueued(proposals, batchOf(input.batch));

  if (picked.length === 0) yield* runLog.info("No wiki proposals are queued");

  return picked.map(findingOf);
});

export const act = Effect.fn("wiki-filing.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"wiki-filing">,
  context: StepContext,
) {
  const wiki = yield* Wiki;
  const runLog = yield* RunLog;

  const proposals = findings.flatMap((finding) => {
    const id = proposalOf(finding);

    return id === undefined ? [] : [id];
  });

  if (context.hold) {
    const held = yield* Held;
    const title = `Wiki filing: ${proposals.length} proposals`;
    const summary = findings.map((finding) => finding.summary).join("\n");

    const item = yield* held.hold({
      key: `${context.run}:wiki-filing`,
      kind: "output",
      coordinator: context.coordinator,
      title,
      summary,
      choices: [],
      about: { run: context.run },
    });

    return {
      outcome: "held",
      summary: `Held ${proposals.length} wiki proposals`,
      findings,
      outputs: [Output.cases.Held.make({ held: item.id, title, summary })],
      agent: false,
    } satisfies StepOutcome;
  }

  const landed = yield* wiki
    .land({ proposals })
    .pipe(
      Effect.catchTag("LandingFailed", (error) =>
        runLog
          .error(`Landing failed: ${error.message}`)
          .pipe(Effect.andThen(Effect.fail(failed(error.message)))),
      ),
    );

  for (const proposal of landed.proposals)
    yield* runLog.info(`Landed ${proposal.path}`);

  if (landed.proposals.length === 0)
    return {
      outcome: "nothing",
      summary: "Nothing was left to land",
      findings: [],
      outputs: [],
      agent: false,
    } satisfies StepOutcome;

  return {
    outcome: "done",
    summary: `Landed ${landed.proposals.length} entries in ${landed.commit ?? "no commit"}`,
    findings,
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "wiki-filing",
  Wiki | Held | RunLog | CurrentRun
>({
  id: "wiki-filing",
  check,
  act,
});
