/**
 * Throwaway asks: a question to a model that must answer with JSON, for a
 * decision inside a step's `act` (never in a `check`). It's an OpenCode
 * session made directly, not through Sessions, as it isn't a chat session:
 * every permission denied, marked `upkeep.ask`, two minutes at most, and
 * archived whatever happens. A failure is a typed `AskFailed`, which callers
 * read as "unclear".
 */
import {
  Effect,
  FileSystem,
  Path,
  Context,
  Layer,
  Option,
  Result,
  Schema,
} from "effect";
import type { Role } from "@upkeep/api/sessions/Schema";
import { modelsFor } from "@upkeep/api/infra/models";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { RunLog } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { scratchDirectory } from "../runners/Headless.ts";
import { OpenCodeAccess } from "./OpenCodeAccess.ts";

export class AskFailed extends Schema.TaggedError<AskFailed>()("AskFailed", {
  reason: Schema.Literals(["timeout", "bad-json", "unavailable"]),
  message: Schema.String,
}) {}

export const askTimeout = "2 minutes";

/** `<provider>/<id>#<variant>` as OpenCode's provider, model and variant. */
export const splitProfile = (profile: string) => {
  const [model = "", variant] = profile.split("#");
  const slash = model.indexOf("/");

  return {
    providerID: model.slice(0, slash),
    modelID: model.slice(slash + 1),
    ...(variant !== undefined && { variant }),
  };
};

/** The JSON inside a reply, with or without a fence around it. */
export const jsonIn = (text: string) => {
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(text);

  if (fenced?.[1] !== undefined) return fenced[1];

  const from = text.indexOf("{");
  const to = text.lastIndexOf("}");

  return from !== -1 && to > from ? text.slice(from, to + 1) : text;
};

type AskSchema = Schema.Constraint & Schema.ConstraintDecoder<unknown>;

export interface Question<S extends AskSchema> {
  readonly question: string;
  readonly schema: S;
  /** `quick` by default. */
  readonly role?: Role;
}

export interface Interface {
  readonly decide: <S extends AskSchema>(
    input: Question<S>,
  ) => Effect.Effect<S["Type"], AskFailed, CurrentRun>;
}

export class Ask extends Context.Service<Ask, Interface>()(
  "@upkeep/worker/agents/run/Ask",
) {}

export const layer = Layer.effect(
  Ask,
  Effect.gen(function* () {
    const opencode = yield* OpenCodeAccess;
    const infra = yield* Infra;
    const runLog = yield* RunLog;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const decide = Effect.fn("Ask.decide")(function* <S extends AskSchema>(
      input: Question<S>,
    ) {
      const current = yield* CurrentRun;

      const failure = (reason: AskFailed["reason"], message: string) =>
        runLog
          .warn(`Ask failed (${reason}): ${message}`)
          .pipe(Effect.andThen(new AskFailed({ reason, message })));

      const unavailable = (message: string) => failure("unavailable", message);

      const profiles = yield* infra.profiles();

      const profile = splitProfile(
        modelsFor(profiles, input.role ?? "quick", {
          coordinator: current.run.coordinator,
          repos:
            current.run.bindings.repo === undefined
              ? []
              : [current.run.bindings.repo],
        })[0],
      );

      const description = JSON.stringify(
        Schema.toJsonSchemaDocument(input.schema).schema,
      );

      return yield* Effect.scoped(
        Effect.gen(function* () {
          // Not under /tmp, where a run could leave OpenCode settings above it
          const directory = yield* scratchDirectory("ask").pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.andThen((parent) =>
              fs.makeTempDirectoryScoped({ directory: parent, prefix: "ask-" }),
            ),

            Effect.mapError(
              (error) =>
                new AskFailed({
                  reason: "unavailable",
                  message: error.message,
                }),
            ),
          );

          const session = yield* opencode.create({
            title: "Upkeep ask",
            directory,
            model: {
              providerID: profile.providerID,
              modelID: profile.modelID,
            },
            ...(profile.variant !== undefined && { variant: profile.variant }),
            metadata: { upkeep: { ask: true, run: current.run.id } },
            permission: [{ action: "*", resource: "*", effect: "deny" }],
          });

          yield* Effect.addFinalizer(() =>
            opencode
              .interrupt(session.id)
              .pipe(
                Effect.ignore,
                Effect.andThen(
                  opencode.archive(session.id).pipe(Effect.ignore),
                ),
              ),
          );

          yield* opencode.prompt(
            session.id,
            `Answer with only a JSON object matching: ${description}\n\n${input.question}`,
          );

          const waited = yield* opencode
            .wait(session.id)
            .pipe(Effect.timeoutOption(askTimeout));

          if (Option.isNone(waited))
            return yield* failure("timeout", "no answer in 2 minutes");

          const text = yield* opencode.lastAssistantText(session.id);

          const decoded = Schema.decodeUnknownResult(
            Schema.fromJsonString(input.schema),
          )(jsonIn(text));

          if (Result.isFailure(decoded))
            return yield* failure(
              "bad-json",
              decoded.failure.message.slice(0, 300),
            );

          yield* runLog.info(`Ask answered: ${jsonIn(text).slice(0, 200)}`);

          return decoded.success;
        }),
      ).pipe(
        Effect.catchTag("OpenCodeProblem", (error) =>
          unavailable(error.message),
        ),
      );
    });

    return Ask.of({ decide });
  }),
);
