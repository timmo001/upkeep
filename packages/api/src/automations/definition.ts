/**
 * Definition parsing, a pure module: an automation's wiki file in, a
 * `Definition` or its issues out. Named here for the Automations part (S6)
 * to implement; the server's index and the dashboard's editor both use it.
 */
import type { Result } from "effect";
import type { WikiPath } from "../ids.ts";
import type { Definition, Issue } from "./Schema.ts";

export interface ParseInput {
  readonly path: WikiPath;
  /** The file's Markdown, front matter included. */
  readonly text: string;
}

export type ParseDefinition = (
  input: ParseInput,
) => Result.Result<Definition, ReadonlyArray<Issue>>;
