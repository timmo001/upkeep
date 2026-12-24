/**
 * Pure: the handoff a moved session reads first on its new machine, saying
 * where it is now, what came with it, and what to check before carrying on.
 */
import type { CheckoutPack } from "@upkeep/api/moves/Schema";
import { Predicate } from "effect";

/** Where a session's folder landed, and anything its owner should know about it. */
export interface Landing {
  readonly directory: string;
  /** The branch the worktree is on, or none when it's detached. */
  readonly branch: string | null;
  readonly note: string | null;
}

export interface HandoffInput {
  readonly from: string;
  readonly to: string;
  /** Its turn was stopped for the move. */
  readonly running: boolean;
  /** `from` went away and this is its last copy. */
  readonly carriedOn?: boolean;
  readonly landing: Landing | undefined;
  readonly pack: CheckoutPack | undefined;
  /** The workers that moved with the session, for the one the move was asked for. */
  readonly workers: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly directory: string | undefined;
  }>;
}

export const capitalise = (name: string) =>
  name === "" ? name : `${name.slice(0, 1).toUpperCase()}${name.slice(1)}`;

const short = (commit: string) => commit.slice(0, 7);

const plural = (count: number, one: string) =>
  `${count} ${one}${count === 1 ? "" : "s"}`;

const carriedOf = (pack: CheckoutPack | undefined) => {
  if (pack === undefined || !Predicate.isTagged(pack, "Git")) return "";

  if (pack.commits === 0 && pack.files === 0)
    return " It had no unpushed commits or uncommitted changes.";

  const parts = [
    ...(pack.commits > 0 ? [plural(pack.commits, "unpushed commit")] : []),
    ...(pack.files > 0
      ? [`uncommitted changes to ${plural(pack.files, "file")}`]
      : []),
  ];

  return ` Its ${parts.join(" and ")} came with it.`;
};

const landingLine = (landing: Landing, pack: CheckoutPack | undefined) => {
  const where =
    landing.branch !== null
      ? `${landing.directory}, on ${landing.branch}`
      : pack?._tag === "Git"
        ? `${landing.directory}, detached at ${short(pack.head)}`
        : landing.directory;

  return `It now works in ${where}.${carriedOf(pack)}${landing.note === null ? "" : ` ${landing.note}`}`;
};

export const handoffOf = (input: HandoffInput): string =>
  [
    `${
      input.carriedOn === true
        ? `${capitalise(input.from)} went away, so Upkeep carried this session on from its last copy on ${capitalise(input.to)}. Anything done after that copy isn't here.`
        : `Upkeep moved this session from ${capitalise(input.from)} to ${capitalise(input.to)}${
            input.running ? ", stopping the turn it was in" : ""
          }.`
    }${input.landing === undefined ? "" : ` ${landingLine(input.landing, input.pack)}`}`,
    ...(input.workers.length > 0
      ? [
          `Its workers moved with it and are on ${capitalise(input.to)} too, so reach them without a machine: ${input.workers
            .map(
              (worker) =>
                `${worker.title} (${worker.id})${worker.directory === undefined ? "" : ` in ${worker.directory}`}`,
            )
            .join("; ")}.`,
        ]
      : []),
    `Before carrying on, ${
      input.pack?._tag === "Git"
        ? `check git status and that HEAD is ${short(input.pack.head)}, and `
        : ""
    }re-read any files you changed earlier, since their paths may have changed.`,
  ].join("\n\n");
