/**
 * The `machine-stages` step: runs one `dot up` stage headless on this machine
 * so it keeps itself current, with no agent, ever. `check` only confirms the
 * stage can run here (the run is placed on this machine, and `dot` or the
 * configured command is there); the stage is the check itself, as it does
 * nothing when nothing changed. `act` runs it, streaming its log into the
 * run's, and reads the JSON it prints: a failure fails the step, no change is
 * `nothing`, and a change logs each notable action for the run's coordinator
 * and, when it changed skills or agent plugins, runs the `agents` stage
 * straight after so running agents reload. Under `hold` the stage isn't run.
 */
import { Service as Log } from "@upkeep/api/log/Service";
import {
  defineStep,
  StepFailed,
  type Finding,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Effect, Predicate, Result, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { WorkerConfig } from "../../runtime/Config.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { MachinesConfig, sectionKey } from "./config.ts";
import {
  agentsStage,
  commandFor,
  decide,
  defaultCommand,
  isIdentifier,
  readStage,
} from "./stage.ts";

const failed = (message: string) =>
  new StepFailed({ step: "machine-stages", message, transient: false });

const settings = Effect.gen(function* () {
  const worker = yield* WorkerConfig;

  return yield* worker
    .section(sectionKey, MachinesConfig)
    .pipe(Effect.mapError((error) => failed(error.message)));
});

/** The stage and machine go into a command, so they have to be plain names. */
const validated = (stage: string, machine: string) =>
  isIdentifier(stage) && isIdentifier(machine)
    ? Effect.void
    : Effect.fail(
        failed(
          `${JSON.stringify(stage)} on ${JSON.stringify(machine)} isn't a stage and machine name (letters, digits and hyphens)`,
        ),
      );

export const check = Effect.fn("machine-stages.check")(function* (
  input: StepInput<"machine-stages">,
  context: StepContext,
) {
  const runLog = yield* RunLog;
  const config = yield* settings;

  yield* validated(input.stage, context.machine);

  if (input.machine !== undefined && input.machine !== context.machine)
    return yield* failed(`${input.stage} for ${input.machine} can't run here`);

  if (config.command === undefined && Bun.which("dot") === null) {
    yield* runLog.info("There's no dot here");

    return [];
  }

  return [
    {
      key: `machine-stage:${context.machine}:${input.stage}`,
      kind: "machine-stage",
      summary: `Run the ${input.stage} stage on ${context.machine}`,
      data: { machine: context.machine, stage: input.stage },
    },
  ] satisfies ReadonlyArray<Finding>;
});

/** Runs one stage, logging what it prints on stderr, and reads the JSON on stdout. */
const runStage = Effect.fnUntraced(function* (
  command: readonly [string, ...Array<string>],
  stage: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const runLog = yield* RunLog;
  const [head, ...rest] = command;
  const printed: Array<string> = [];

  const [stdout, code] = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(head, rest, {
          stdin: "ignore",
          detached: true,
          forceKillAfter: "2 seconds",
          extendEnv: true,
          env: { GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" },
        }),
      );

      const [out, , exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
          handle.stderr.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runForEach((line) => {
              printed.push(line);

              return line.trim() === "" ? Effect.void : runLog.info(line);
            }),
          ),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );

      return [out, Number(exitCode)] as const;
    }),
  ).pipe(
    Effect.mapError((error) =>
      failed(`${head} couldn't run here: ${error.message}`),
    ),
  );

  const result = readStage(stdout);

  if (Result.isFailure(result)) {
    const last = printed.findLast((line) => line.trim() !== "")?.trim();

    return yield* failed(
      `dot up ${stage} gave no result: ${last === undefined ? `exited with ${code}, printing nothing` : `exited with ${code}: ${last}`}`,
    );
  }

  return result.success;
});

export const act = Effect.fn("machine-stages.act")(function* (
  findings: ReadonlyArray<Finding>,
  input: StepInput<"machine-stages">,
  context: StepContext,
) {
  const runLog = yield* RunLog;
  const log = yield* Log;
  const config = yield* settings;

  yield* validated(input.stage, context.machine);

  if (context.hold) {
    yield* runLog.info(`Held: ${input.stage} wasn't run`);

    return {
      outcome: "nothing",
      summary: `Held: ${input.stage} wasn't run on ${context.machine}`,
      findings,
      outputs: [],
      agent: false,
    } satisfies StepOutcome;
  }

  const command = config.command ?? defaultCommand;

  const run = (stage: string) =>
    runStage(commandFor(command, stage, context.machine), stage);

  const first = yield* run(input.stage);
  const decision = decide(first);

  if (Predicate.isTagged(decision, "Failed"))
    return {
      outcome: "failed",
      summary: decision.error,
      findings,
      outputs: [],
      agent: false,
    } satisfies StepOutcome;

  if (!Predicate.isTagged(decision, "Changed"))
    return {
      outcome: "nothing",
      summary: `Nothing to update for ${input.stage}`,
      findings: [],
      outputs: [],
      agent: false,
    } satisfies StepOutcome;

  const notable = [...decision.notable];

  if (decision.agents) {
    const followed = decide(yield* run(agentsStage));

    if (Predicate.isTagged(followed, "Failed"))
      return {
        outcome: "failed",
        summary: `${input.stage} changed, but ${agentsStage} failed: ${followed.error}`,
        findings,
        outputs: [],
        agent: false,
      } satisfies StepOutcome;

    if (Predicate.isTagged(followed, "Changed"))
      notable.push(...followed.notable);
  }

  for (const [index, text] of notable.entries())
    yield* log.append({
      key: `${context.run}:machine-stages:${index}`,
      kind: "system",
      text,
      notable: true,
      level: "info",
      coordinator: context.coordinator,
    });

  return {
    outcome: "done",
    summary:
      notable.length === 0 ? `Updated ${input.stage}` : notable.join("; "),
    findings,
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "machine-stages",
  | Log
  | RunLog
  | WorkerConfig
  | CurrentRun
  | ChildProcessSpawner.ChildProcessSpawner
>({ id: "machine-stages", check, act });
