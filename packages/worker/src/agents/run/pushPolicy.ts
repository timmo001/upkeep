/**
 * Whether an agent's change is pushed before it is reviewed, a pure module.
 * Only a repository whose own rules push first (`Settings.pushFirst`) is, and
 * never under `hold`, where nothing is pushed or posted.
 */

export type Policy = "push-first" | "review-first";

export interface PolicyInput {
  readonly repo: string;
  readonly pushFirst: ReadonlyArray<string>;
  readonly hold: boolean;
}

export const pushPolicy = (input: PolicyInput): Policy =>
  !input.hold &&
  input.pushFirst.some(
    (each) => each.toLowerCase() === input.repo.toLowerCase(),
  )
    ? "push-first"
    : "review-first";
