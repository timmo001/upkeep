/**
 * `plannotator inbox call <action> <json>`, the one way the door talks to this
 * machine's Plannotator Inbox: stdout is one JSON result; on failure stdout is
 * empty and stderr says `<code>: <message>`, with exit 1 (refused, or no
 * Inbox) or 2 (bad usage). Anything that isn't a clean result, including the
 * command being missing, is `PlannotatorFailed` with the code when there is
 * one, never a defect.
 */
import { Effect, Schema } from "effect";
import * as Git from "../checkouts/Git.ts";

export class PlannotatorFailed extends Schema.TaggedError<PlannotatorFailed>()(
  "PlannotatorFailed",
  { message: Schema.String, code: Schema.optionalKey(Schema.String) },
) {}

const failure = /^([a-z_]+): ([\s\S]*)$/;

export const make = (project: string | undefined) =>
  Effect.gen(function* () {
    const git = yield* Git.make;

    const call = <S extends Schema.Constraint>(
      action: string,
      input: Schema.Json,
      schema: S,
    ): Effect.Effect<S["Type"], PlannotatorFailed, S["DecodingServices"]> =>
      git
        .exec(
          "plannotator",
          ["inbox", "call", action, JSON.stringify(input)],
          project === undefined ? {} : { cwd: project },
        )
        .pipe(
          Effect.mapError(
            (error) =>
              new PlannotatorFailed({
                message: `plannotator can't run: ${error.message}`,
              }),
          ),
          Effect.flatMap((out) => {
            if (out.exitCode !== 0) {
              const full = out.stderr.trim() || out.stdout.trim();

              // The code leads the text, so it's read before any cut.
              const parsed = failure.exec(full);

              return Effect.fail(
                new PlannotatorFailed({
                  message: `plannotator inbox call ${action} failed: ${full.slice(-300)}`,
                  ...(parsed?.[1] !== undefined && { code: parsed[1] }),
                }),
              );
            }

            return Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(
              out.stdout,
            ).pipe(
              Effect.mapError(
                (error) =>
                  new PlannotatorFailed({
                    message: `plannotator inbox call ${action} answered something unexpected: ${error.message.split("\n")[0] ?? ""}`,
                  }),
              ),
            );
          }),
        );

    return { call };
  });
