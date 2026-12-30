/**
 * Reading the labels manifest from a checkout of groundwork. The conventions
 * package prints it as JSON through `labels --all`; it runs through mise so it
 * gets groundwork's pinned Bun even when the worker's `PATH` has no mise
 * shims, as a service started before the session's is.
 */
import { Effect, Schema } from "effect";
import { StepFailed } from "@upkeep/api/steps";
import * as Block from "../../checkouts/block.ts";
import * as Git from "../../checkouts/Git.ts";
import { Wanted } from "./plan.ts";

/** One repository's entry, as `labels --all` prints it. */
export const Entry = Schema.Struct({
  repo: Schema.String,
  labels: Schema.Array(Wanted),
  keep: Schema.Array(Schema.String),
});

export interface Entry extends Schema.Schema.Type<typeof Entry> {}

const decode = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Entry)),
);

const firstLine = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line !== "");

const failed = (message: string) =>
  new StepFailed({ step: "labels", message, transient: false });

/** Every repository's entry, from the checkout at `directory` (the conventions package). */
export const read = Effect.fn("labels.Manifest.read")(function* (
  directory: string,
) {
  const git = yield* Git.make;

  const out = yield* git
    .code(
      "mise",
      ["exec", "--", "bun", "run", "src/cli.ts", "labels", "--all"],
      {
        cwd: directory,
        env: {
          MISE_TRUSTED_CONFIG_PATHS: Block.rootOf(directory),
          MISE_YES: "1",
        },
      },
    )
    .pipe(
      Effect.mapError((error) =>
        failed(`Couldn't run the labels manifest: ${error.message}`),
      ),
    );

  const { stdout, stderr, exitCode: code } = out;

  if (code !== 0)
    return yield* failed(
      `The labels manifest exited ${code}: ${firstLine(stderr) ?? "no output"}`,
    );

  return yield* decode(stdout).pipe(
    Effect.mapError((error) =>
      failed(`The labels manifest isn't what was expected: ${error.message}`),
    ),
  );
});
