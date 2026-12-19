/**
 * Output parsing, a pure module: an agent step's final message in, the
 * outcome its output contract asks for, or what's wrong with it. Named here
 * for AgentRun (W3) to implement and property-test; a message that breaks
 * its contract is a failed step, never a guess.
 */
import type { Result } from "effect";
import type { OutputContract, StepOutcome } from "./steps.ts";

export interface ParseOutputInput {
  readonly contract: OutputContract;
  /** The agent's final message, as OpenCode returned it. */
  readonly text: string;
}

export interface OutputIssue {
  readonly contract: OutputContract;
  readonly message: string;
}

export type ParseOutput = (
  input: ParseOutputInput,
) => Result.Result<StepOutcome, OutputIssue>;
