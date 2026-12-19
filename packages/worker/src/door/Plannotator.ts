/**
 * `plannotator inbox call [--session <id>] <action> <json>`, the way the door
 * talks to this machine's Plannotator Inbox (and `plannotator inbox projects
 * --json`, which lists its folders): stdout is one JSON result; on failure stdout is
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

const Projects = Schema.Struct({
  projects: Schema.Array(Schema.Struct({ root: Schema.String })),
});

const Agents = Schema.Struct({
  agents: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      live: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});

export const make = (project: string | undefined) =>
  Effect.gen(function* () {
    const git = yield* Git.make;

    const run = <S extends Schema.Constraint>(
      label: string,
      args: ReadonlyArray<string>,
      schema: S,
    ): Effect.Effect<S["Type"], PlannotatorFailed, S["DecodingServices"]> =>
      git
        .exec(
          "plannotator",
          args,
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
                  message: `plannotator ${label} failed: ${full.slice(-4000)}`,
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
                    message: `plannotator ${label} answered something unexpected: ${error.message.split("\n")[0] ?? ""}`,
                  }),
              ),
            );
          }),
        );

    /** `session` makes the call as that agent session, for what the Inbox keeps per session: the threads it sent in. */
    const call = <S extends Schema.Constraint>(
      action: string,
      input: Schema.Json,
      schema: S,
      session?: string,
    ) =>
      run(
        `inbox call ${action}`,
        [
          "inbox",
          "call",
          ...(session === undefined ? [] : ["--session", session]),
          action,
          JSON.stringify(input),
        ],
        schema,
      );

    /** The folders the Inbox has projects for, on this machine and linked ones. */
    const projects = run(
      "inbox projects",
      ["inbox", "projects", "--json"],
      Projects,
    ).pipe(
      Effect.map(({ projects: listed }) => listed.map(({ root }) => root)),
    );

    /** The agent sessions the Inbox itself wakes with a reply: the live ones it knows. */
    const watched = run(
      "inbox agents",
      ["inbox", "agents", "list", "--json"],
      Agents,
    ).pipe(
      Effect.map(
        ({ agents }) =>
          new Set(
            agents
              .filter((agent) => agent.live === true)
              .map((agent) => agent.id),
          ),
      ),
    );

    return { call, projects, watched };
  });
