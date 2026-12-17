/**
 * Marking the OpenCode sessions a job's agents work in with the run they
 * work for, so the server archives each, subagents and all, once its run is
 * resolved. Every job session starts through `createSession` or `ask`, which
 * mark it; a session a job takes over from elsewhere, such as Shepherd's
 * copy of the session a pull request was pushed from, is marked with `mark`.
 */
import { Domain } from "@upkeep/api";
import { Effect, Option, Schema } from "effect";
import { run, type RunOptions } from "./Command";
import { Reporter } from "./Reporter";

/** The metadata for a session started now: the run's, or none outside a run. */
export const metadata = Effect.serviceOption(Reporter).pipe(
  Effect.map((reporter) =>
    Domain.jobSessionMetadata(
      Option.match(reporter, {
        onNone: () => null,
        onSome: ({ runId }) => runId,
      }),
    ),
  ),
);

const Created = Schema.Struct({
  data: Schema.Struct({
    id: Schema.String.check(Schema.isPattern(/^ses[\w-]+$/)),
  }),
});

/**
 * Mark a session this run took over as its own, so it goes with the run,
 * bringing it back if an earlier run's sweep archived it.
 */
export const mark = Effect.fnUntraced(function* (
  opencode: string,
  session: string,
  options: RunOptions,
) {
  yield* run(
    opencode,
    [
      "api",
      "patch",
      `/api/session/${session}`,
      "--data",
      JSON.stringify({ metadata: yield* metadata, archived: false }),
    ],
    options,
  );
});

/**
 * Ask an agent once, in a marked session of its own titled `title`, and
 * return what it printed. `args` are `opencode run`'s, such as the model and
 * the prompt.
 */
export const ask = Effect.fnUntraced(function* (
  opencode: string,
  title: string,
  args: ReadonlyArray<string>,
  options: RunOptions,
) {
  const created = yield* run(
    opencode,
    [
      "api",
      "post",
      "/api/session",
      "--data",
      JSON.stringify({
        location: { directory: options.cwd },
        title,
        metadata: yield* metadata,
      }),
    ],
    options,
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Created))),
  );

  return yield* run(
    opencode,
    ["run", "--session", created.data.id, ...args],
    options,
  );
});
