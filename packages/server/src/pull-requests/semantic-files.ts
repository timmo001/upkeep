/**
 * sem-jiff's semantic diff of each changed file it reads, from both whole
 * texts GitHub gives at two commits: a pull request's page and a commit's are
 * both drawn with it. A file that can't be read is left out.
 */
import type { GitHub } from "@timmo001/effect-gh";
import { Effect } from "effect";
import * as SemanticDiff from "./SemanticDiff.ts";

type Client = GitHub["Service"];

/** A file as a change has it: where it was, where it is, and whether it's on both sides. */
export interface ChangedFile {
  readonly oldPath: string;
  readonly path: string;
  /** Only a file on both sides has something to compare. */
  readonly bothSides: boolean;
}

/** The first `most` of the changed files sem-jiff reads. */
export const readable = (files: ReadonlyArray<ChangedFile>, most: number) =>
  files
    .filter((file) => file.bothSides && SemanticDiff.reads(file.path))
    .slice(0, most);

/** A file's text at a commit, or undefined when it can't be read. */
const textAt = (client: Client, repo: string, path: string, ref: string) =>
  client
    .send({
      method: "GET",
      endpoint: `repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`,
      query: { ref },
      headers: { accept: "application/vnd.github.raw" },
    })
    .pipe(
      Effect.map((response) => response.text),
      Effect.orElseSucceed(() => undefined),
    );

/** Each file's semantic diff between `from` and `to`. */
export const semanticFiles = Effect.fn("SemanticFiles.read")(function* (
  client: Client,
  repo: string,
  files: ReadonlyArray<ChangedFile>,
  from: string,
  to: string,
) {
  const found = yield* Effect.forEach(
    files,
    Effect.fn(function* (file) {
      const oldText = yield* textAt(client, repo, file.oldPath, from);
      const newText = yield* textAt(client, repo, file.path, to);

      if (oldText === undefined || newText === undefined) return [];

      const semantic = yield* SemanticDiff.semanticOf(
        file.path,
        oldText,
        newText,
      );

      return semantic === undefined
        ? []
        : [
            {
              ...semantic,
              path: file.path,
              oldPath: file.oldPath,
              oldText,
              newText,
            },
          ];
    }),
    { concurrency: 4 },
  );

  return found.flat();
});
