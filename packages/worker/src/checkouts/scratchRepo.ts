/**
 * Makes a chat's scratch folder: a new one starts as an empty git repository
 * with OpenCode's snapshots off, as OpenCode keeps a copy of each step's
 * request in a folder that isn't one (anomalyco/opencode#77513). Take it out
 * once a release with the fix, anomalyco/opencode#77528, is on every machine;
 * folders made with it can stay.
 */
import { Effect, FileSystem, Path } from "effect";
import * as Git from "./Git.ts";

export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* Git.make;

  /** One that's there already is left alone. */
  return Effect.fnUntraced(function* (directory: string) {
    const there = yield* fs.exists(directory);

    yield* fs.makeDirectory(directory, { recursive: true });

    if (there) return;

    // No commit and no remote, as either changes the chat's project id. No
    // template, so nothing of the user's is copied in
    yield* fs
      .writeFileString(
        path.join(directory, "opencode.json"),
        '{ "snapshots": false }\n',
      )
      .pipe(
        Effect.andThen(
          git.run(["init", "--quiet", "--template="], { cwd: directory }),
        ),
        Effect.catch((error) =>
          Effect.logWarning(
            `${directory} couldn't be set up as a git repository: ${error.message}`,
          ),
        ),
      );
  });
});
