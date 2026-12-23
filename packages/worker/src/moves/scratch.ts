/**
 * Pure: which files a session's transcript says it wrote. A session started
 * with no folder of its own works in a scratch one, which is no checkout, so
 * what it edits elsewhere is found from its `edit` and `write` calls.
 */
import { type Json } from "@upkeep/api/ids";
import { Option, Schema } from "effect";

/** Whether a folder is one Upkeep made for a session with none of its own. */
export const isScratch = (directory: string) =>
  directory.includes("/upkeep/scratch/");

const Written = Schema.Struct({
  type: Schema.Literal("tool"),
  name: Schema.Literals(["edit", "write"]),
  state: Schema.Struct({
    input: Schema.Struct({ path: Schema.NonEmptyString }),
  }),
});

const written = Schema.decodeUnknownOption(Written);

const parts = Schema.decodeUnknownOption(
  Schema.Struct({ content: Schema.Array(Schema.Unknown) }),
);

/** The paths the messages' `edit` and `write` calls named, as they named them, each once. */
export const writtenPaths = (
  messages: ReadonlyArray<Json>,
): ReadonlyArray<string> => [
  ...new Set(
    messages.flatMap((message) =>
      Option.match(parts(message), {
        onNone: () => [],
        onSome: ({ content }) =>
          content.flatMap((part) =>
            Option.match(written(part), {
              onNone: () => [],
              onSome: (call) => [call.state.input.path],
            }),
          ),
      }),
    ),
  ),
];
