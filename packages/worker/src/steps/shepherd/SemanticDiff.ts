/**
 * Semantic diffs with sem-jiff, the engine behind Plannotator's Sem view: it
 * reads both versions of a file with tree-sitter and labels what really
 * happened (moved, renamed, reformatted, extracted, inlined), so `judge` can
 * tell a rebase that only reshuffled code from one that changed it, and a
 * review's sheet draw a change with what moved, was renamed or reformatted
 * labelled. Its
 * grammars are WebAssembly files embedded in the binary, so a compiled
 * worker has them without the package installed. A file it can't read, or a
 * failure, gives no semantic diff, never an error: the plain diff is still
 * there.
 */
// oxlint-disable-next-line typescript/triple-slash-reference -- the cli, dashboard and system harness compile this file too, and need its asset declarations
/// <reference path="./assets.d.ts" />
import {
  configure,
  languageForPath,
  semanticDiffFile,
} from "@plannotator/sem-jiff";
import { reviewSummary } from "@plannotator/sem-jiff/summary";
import csharp from "@plannotator/sem-jiff/wasm/tree-sitter-c_sharp.wasm" with { type: "file" };
import go from "@plannotator/sem-jiff/wasm/tree-sitter-go.wasm" with { type: "file" };
import java from "@plannotator/sem-jiff/wasm/tree-sitter-java.wasm" with { type: "file" };
import kotlin from "@plannotator/sem-jiff/wasm/tree-sitter-kotlin.wasm" with { type: "file" };
import php from "@plannotator/sem-jiff/wasm/tree-sitter-php.wasm" with { type: "file" };
import python from "@plannotator/sem-jiff/wasm/tree-sitter-python.wasm" with { type: "file" };
import ruby from "@plannotator/sem-jiff/wasm/tree-sitter-ruby.wasm" with { type: "file" };
import rust from "@plannotator/sem-jiff/wasm/tree-sitter-rust.wasm" with { type: "file" };
import swift from "@plannotator/sem-jiff/wasm/tree-sitter-swift.wasm" with { type: "file" };
import tsx from "@plannotator/sem-jiff/wasm/tree-sitter-tsx.wasm" with { type: "file" };
import typescript from "@plannotator/sem-jiff/wasm/tree-sitter-typescript.wasm" with { type: "file" };
import runtime from "@plannotator/sem-jiff/wasm/web-tree-sitter.wasm" with { type: "file" };
import { Effect } from "effect";

/** Each grammar, by the file name the engine asks for. */
const grammars = new Map([
  ["tree-sitter-c_sharp.wasm", csharp],
  ["tree-sitter-go.wasm", go],
  ["tree-sitter-java.wasm", java],
  ["tree-sitter-kotlin.wasm", kotlin],
  ["tree-sitter-php.wasm", php],
  ["tree-sitter-python.wasm", python],
  ["tree-sitter-ruby.wasm", ruby],
  ["tree-sitter-rust.wasm", rust],
  ["tree-sitter-swift.wasm", swift],
  ["tree-sitter-tsx.wasm", tsx],
  ["tree-sitter-typescript.wasm", typescript],
]);

configure({
  locateGrammar: (file) => grammars.get(file.split("/").at(-1) ?? "") ?? file,
  locateRuntime: () => runtime,
});

/** Above this many characters, old and new together, a file gets no labels. */
const maxChars = 600_000;

/** Whether sem-jiff reads a file, by its path. */
export const reads = (path: string) => languageForPath(path) !== null;

/** One file's semantic diff, as a review's sheet draws it. */
export interface SemanticFile {
  /** The patch its operations sit on. */
  readonly patch: string;
  readonly operations: ReadonlyArray<unknown>;
  readonly folds: ReadonlyArray<unknown>;
  /** How many operations change what the code does, and how many can be skimmed. */
  readonly read: number;
  readonly skim: number;
}

/**
 * A file's semantic diff, or undefined when sem-jiff doesn't read its
 * language, it's too big, or the engine fails.
 */
export const semanticOf = (path: string, oldText: string, newText: string) => {
  const language = languageForPath(path);

  if (language === null || oldText.length + newText.length > maxChars) {
    return Effect.succeed(undefined);
  }

  return Effect.tryPromise(() =>
    semanticDiffFile(language, oldText, newText, path, { maxChars }),
  ).pipe(
    Effect.map((diff): SemanticFile => {
      const summary = reviewSummary(diff.semanticOperations);

      return {
        patch: diff.patch,
        operations: diff.semanticOperations,
        folds: diff.semanticFolds,
        read: summary.read.length,
        skim: summary.skim.length,
      };
    }),
    Effect.orElseSucceed(() => undefined),
  );
};
