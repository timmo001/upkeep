/**
 * What a `dot up <stage> --json` run means, a pure module lifted from
 * `pre-rebuild`'s machine job: the result it prints, the command to run for a
 * stage, and what to do with the result. A stage that changed nothing is
 * `nothing`; one that changed skills or agent plugins is followed by the
 * `agents` stage so running agents reload.
 */
import { Result, Schema } from "effect";

/** The fields of `dot up <stage> --json` the step reads. */
export const StageResult = Schema.Struct({
  stage: Schema.String,
  changed: Schema.Boolean,
  failed: Schema.Boolean,
  error: Schema.optionalKey(Schema.String),
  actions: Schema.Array(
    Schema.Struct({
      status: Schema.String,
      message: Schema.String,
      notable: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  skillsChanged: Schema.optionalKey(Schema.Boolean),
  pluginsChanged: Schema.optionalKey(Schema.Boolean),
});

export type StageResult = typeof StageResult.Type;

const decodeStage = Schema.decodeUnknownResult(
  Schema.fromJsonString(StageResult),
);

/** The result a stage printed, or why it isn't one. */
export const readStage = (stdout: string) =>
  Result.mapError(decodeStage(stdout), (error) => error.message);

export const defaultCommand: readonly [string, ...Array<string>] = [
  "dot",
  "up",
  "{stage}",
  "--json",
];

const identifier = /^[a-z0-9][a-z0-9-]*$/i;

/** Whether a stage or machine name is safe to put into a command: letters, digits and hyphens, not leading with one. */
export const isIdentifier = (name: string) => identifier.test(name);

/**
 * The command with `{stage}` and `{machine}` replaced in each argument, in one
 * pass so a value that itself reads `{machine}` stays as it is. The program
 * (the first part) is never filled.
 */
export const commandFor = (
  command: readonly [string, ...Array<string>],
  stage: string,
  machine: string,
): readonly [string, ...Array<string>] => {
  const [head, ...rest] = command;

  const fill = (part: string) =>
    part.replace(/\{(stage|machine)\}/g, (_, name: string) =>
      name === "stage" ? stage : machine,
    );

  return [head, ...rest.map(fill)];
};

/** The stage that reloads running agents after skills or plugins change. */
export const agentsStage = "agents";

export const Decision = Schema.TaggedUnion({
  Failed: { error: Schema.String },
  Nothing: {},
  Changed: {
    /** What to log for the run's coordinator. */
    notable: Schema.Array(Schema.String),
    /** Whether the `agents` stage runs straight after. */
    agents: Schema.Boolean,
  },
});

export type Decision = typeof Decision.Type;

/** What a stage's result calls for. */
export const decide = (result: StageResult): Decision => {
  if (result.failed)
    return Decision.cases.Failed.make({
      error: result.error ?? `${result.stage} failed`,
    });

  if (!result.changed) return Decision.cases.Nothing.make({});

  return Decision.cases.Changed.make({
    notable: result.actions.flatMap((action) =>
      action.notable === true ? [action.message] : [],
    ),
    agents:
      result.stage !== agentsStage &&
      (result.skillsChanged === true || result.pluginsChanged === true),
  });
};
