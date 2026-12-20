/**
 * The `review-settle` step: what a review item's answer does, once Runs has
 * queued it for the answer. The item carries the change (`held.detail`), and
 * the choice says what to do with it:
 *
 * - `approve` applies the stored patch with `git am --3way` onto a fresh
 *   checkout of the branch it was made for (the kept worktree's own commits
 *   when the stored patch was cut to the cap), validates it, and pushes under
 *   the repository's lock. Main having moved is met by applying again on its
 *   new tip, up to four more times, waiting twice as long each time. Anything
 *   else that goes wrong holds the review again with the error, so it never
 *   just vanishes.
 * - `revise-resume` sends the note to the builder's own session in its kept
 *   worktree; `revise-fresh` starts a new builder on a fresh checkout with the
 *   note. Either holds the new change as a review.
 * - `drop` releases the kept worktree and ends the builder.
 *
 * The step is queued only for items that nobody else settles: Shepherd's held
 * fixes name themselves in `detail.handler` and stay with Shepherd's loop.
 */
import { Service as Held } from "@upkeep/api/held/Service";
import type { Held as HeldItem, ReviewDetail } from "@upkeep/api/held/Schema";
import { HeldId } from "@upkeep/api/ids";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import {
  defineStep,
  type Finding,
  Output,
  StepFailed,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Effect, FileSystem, Option, Result, Schedule, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { AgentRun, reviewChoices } from "../../agents/run/AgentRun.ts";
import { patchOf } from "../../agents/run/Patch.ts";
import { Checkouts } from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import type { CurrentRun } from "../../runtime/Steps.ts";
import { hasTask, validation, withoutRunTrailers } from "./validation.ts";

const failure = (message: string, transient = false) =>
  new StepFailed({ step: "review-settle", message, transient });

/** Why a change couldn't land, as the held error says it. */
class Cannot extends Schema.TaggedError<Cannot>()("Cannot", {
  message: Schema.String,
}) {}

/** The branch moved under the push, which another go on its new tip may get past. */
class Moved extends Schema.TaggedError<Moved>()("Moved", {
  message: Schema.String,
}) {}

/** What Runs puts in the firing's payload. */
const Fired = Schema.Struct({ held: HeldId });

const decodeFired = Schema.decodeUnknownOption(Fired);

/** The most of the earlier attempt a fresh builder is shown. */
const shownBytes = 60 * 1024;

const retries = 4;
const backoff = "2 seconds";

interface Answered {
  readonly item: HeldItem;
  readonly detail: ReviewDetail;
  readonly choice: string;
}

const heldIdOf = (
  input: StepInput<"review-settle">,
  payload: StepContext["bindings"]["payload"],
) => input.held ?? Option.getOrUndefined(decodeFired(payload))?.held;

/** The answered item and its change, or nothing when this isn't ours to settle. */
const read = Effect.fnUntraced(function* (
  input: StepInput<"review-settle">,
  context: StepContext,
) {
  const id = heldIdOf(input, context.bindings.payload);

  if (id === undefined)
    return yield* failure("The run names no review item to settle");

  const held = yield* Held;

  const item = yield* held
    .get({ held: id })
    .pipe(Effect.mapError(() => failure(`The item ${id} isn't there`)));

  const choice = item.answer?.choice;

  if (
    item.kind !== "review" ||
    item.state !== "answered" ||
    choice === undefined
  )
    return Option.none<Answered>();

  const detail = yield* held
    .detail({ held: id })
    .pipe(Effect.mapError(() => failure(`The item ${id} isn't there`)));

  return detail === null || detail.handler !== undefined
    ? Option.none<Answered>()
    : Option.some({ item, detail, choice } satisfies Answered);
});

export const check = Effect.fnUntraced(function* (
  input: StepInput<"review-settle">,
  context: StepContext,
) {
  const found = yield* read(input, context);

  return Option.match(found, {
    onNone: (): ReadonlyArray<Finding> => [],
    onSome: ({ item, detail, choice }): ReadonlyArray<Finding> => [
      {
        key: `review-settle:${item.id}`,
        kind: choice,
        summary: `${choice}: ${item.title}`,
        repo: detail.repo,
      },
    ],
  });
});

const outcome = (
  kind: StepOutcome["outcome"],
  summary: string,
  outputs: StepOutcome["outputs"] = [],
  agent = false,
): StepOutcome => ({ outcome: kind, summary, findings: [], outputs, agent });

/** The builder's kept worktree on this machine, when it's still there. */
const keptWorktree = Effect.fnUntraced(function* (detail: ReviewDetail) {
  const checkouts = yield* Checkouts;

  return detail.worktree === undefined
    ? Option.none()
    : yield* checkouts.open(detail.worktree).pipe(Effect.option);
});

/** Lets go of what the builder kept: its worktree here, and its session. */
const releaseBuilder = Effect.fnUntraced(function* (detail: ReviewDetail) {
  const checkouts = yield* Checkouts;
  const sessions = yield* Sessions;

  const kept = yield* keptWorktree(detail);

  if (Option.isSome(kept)) yield* checkouts.release(kept.value);

  if (detail.session !== undefined)
    yield* sessions.end({ session: detail.session }).pipe(Effect.ignore);

  return Option.isSome(kept);
});

/** Holds the review again, with why it didn't go through, for him to answer once more. */
const rehold = Effect.fnUntraced(function* (
  answered: Answered,
  context: StepContext,
  why: string,
) {
  const held = yield* Held;
  const log = yield* RunLog;
  const { item, detail } = answered;

  const made = yield* held.hold({
    key: `${context.run}:settle`,
    kind: "review",
    coordinator: item.coordinator,
    title: item.title,
    summary: `${why}\n\n${item.summary}`,
    choices: item.choices.length > 0 ? item.choices : reviewChoices,
    ...(item.recommendation !== undefined && {
      recommendation: item.recommendation,
    }),
    about: { ...item.about, run: context.run },
    detail,
  });

  yield* log.warn(`Held again: ${why}`);

  return outcome("held", why, [
    Output.cases.Held.make({ held: made.id, title: made.title, summary: why }),
  ]);
});

/** The commit's shell environment for `git am` when the machine has no git identity. */
const identity = Effect.fnUntraced(function* (git: Git.Git, cwd: string) {
  const name = yield* git.attempt(["config", "user.name"], { cwd });
  const email = yield* git.attempt(["config", "user.email"], { cwd });

  return name.exitCode === 0 && email.exitCode === 0
    ? {}
    : {
        GIT_COMMITTER_NAME: "Upkeep",
        GIT_COMMITTER_EMAIL: "upkeep@users.noreply.github.com",
      };
});

const lastLines = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-10)
    .join("\n");

/** The change to apply: the stored patch, or all of the kept worktree's commits when the store cut it short. */
const patchFor = Effect.fnUntraced(function* (detail: ReviewDetail) {
  if (detail.partial !== true) return withoutRunTrailers(detail.patch);

  const git = yield* Git.make;
  const kept = yield* keptWorktree(detail);

  if (Option.isNone(kept))
    return yield* new Cannot({
      message: `Only part of the change was kept, and the worktree it was made in isn't on this machine any more (${detail.worktree ?? "none was kept"})`,
    });

  return withoutRunTrailers(
    yield* patchOf(git, kept.value).pipe(
      Effect.mapError((error) => new Cannot({ message: error.message })),
    ),
  );
});

/**
 * One go at landing: a fresh checkout of the branch's current tip, the patch
 * applied onto it, validated, and pushed.
 */
const attempt = Effect.fnUntraced(function* (
  detail: ReviewDetail,
  patch: string,
  context: StepContext,
) {
  const checkouts = yield* Checkouts;
  const fs = yield* FileSystem.FileSystem;
  const git = yield* Git.make;
  const log = yield* RunLog;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const tree = yield* checkouts
        .worktree({
          repo: detail.repo,
          ref: detail.branch,
          name: "review",
          run: context.run,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new Cannot({
                message: `Couldn't check out ${detail.repo} ${detail.branch}: ${error.message}`,
              }),
          ),
        );

      const file = yield* fs.makeTempFileScoped({ suffix: ".patch" });

      yield* fs.writeFileString(file, patch);

      const applied = yield* git.attempt(["am", "--3way", "--quiet", file], {
        cwd: tree.path,
        env: yield* identity(git, tree.path),
      });

      if (applied.exitCode !== 0) {
        yield* git.attempt(["am", "--abort"], { cwd: tree.path });

        return yield* new Cannot({
          message: `The change doesn't apply to ${detail.branch} any more: ${lastLines(`${applied.stdout}\n${applied.stderr}`)}`,
        });
      }

      const env = {
        MISE_TRUSTED_CONFIG_PATHS: tree.path,
        MISE_YES: "1",
        CI: "1",
      };

      const listing = yield* git
        .exec("mise", ["tasks", "ls", "--no-header"], { cwd: tree.path, env })
        .pipe(Effect.orElseSucceed(() => ({ stdout: "", exitCode: 1 })));

      const command = validation(
        detail.validateCmd,
        listing.exitCode === 0 && hasTask(listing.stdout, "check"),
      );

      if (command === undefined)
        yield* log.info("Landing without validation: it has no check task");
      else {
        yield* log.info(`Validating with ${command}`);

        yield* checkouts.install(tree).pipe(
          Effect.mapError(
            (error) =>
              new Cannot({
                message: `Couldn't set up to validate: ${error.message}`,
              }),
          ),
        );

        const ran = yield* git.exec("sh", ["-c", command], {
          cwd: tree.path,
          env,
        });

        if (ran.exitCode !== 0)
          return yield* new Cannot({
            message: `\`${command}\` failed: ${lastLines(`${ran.stdout}\n${ran.stderr}`)}`,
          });
      }

      return yield* checkouts
        .push(tree, {
          branch: detail.branch,
          run: context.run,
          hold: context.hold,
        })
        .pipe(
          Effect.catchTag("PushRejected", (error) =>
            Effect.fail(
              error.reason === "moved"
                ? new Moved({ message: error.message })
                : new Cannot({ message: error.message }),
            ),
          ),
          Effect.mapError((error) =>
            error instanceof Moved || error instanceof Cannot
              ? error
              : new Cannot({ message: error.message }),
          ),
        );
    }),
  );
});

const approve = Effect.fnUntraced(function* (
  answered: Answered,
  context: StepContext,
) {
  const log = yield* RunLog;
  const { item, detail } = answered;

  yield* log.info(`Landing ${item.title} on ${detail.repo} ${detail.branch}`);

  const landed = yield* patchFor(detail).pipe(
    Effect.flatMap((patch) =>
      attempt(detail, patch, context).pipe(
        Effect.tapError((error) =>
          error instanceof Moved
            ? log.warn(
                `${detail.branch} moved while landing, applying again on its new tip`,
              )
            : Effect.void,
        ),
        Effect.retry({
          schedule: Schedule.exponential(backoff),
          times: retries,
          while: (error) => error instanceof Moved,
        }),
      ),
    ),
    Effect.mapError((error) =>
      error instanceof Moved
        ? new Cannot({
            message: `${detail.branch} kept moving: ${error.message}`,
          })
        : error,
    ),
    Effect.result,
  );

  if (Result.isFailure(landed))
    return yield* rehold(
      answered,
      context,
      `It didn't land: ${landed.failure.message}`,
    );

  if (!("sha" in landed.success)) {
    yield* log.info("Held: the change would have gone to the branch");

    return outcome("done", `Would land ${item.title} on ${detail.branch}`);
  }

  yield* releaseBuilder(detail);

  return outcome(
    "done",
    `Landed ${item.title} on ${detail.repo} ${detail.branch} at ${landed.success.sha}`,
    [landed.success],
  );
});

const drop = Effect.fnUntraced(function* (answered: Answered) {
  const log = yield* RunLog;

  const released = yield* releaseBuilder(answered.detail);

  yield* log.info(
    released ? "Released the kept worktree" : "No kept worktree was left here",
  );

  return outcome("done", `Dropped ${answered.item.title}`);
});

/** What a fresh builder is told: the earlier attempt, and what he asked for. */
const freshPrompt = (answered: Answered, note: string) => {
  const { item, detail } = answered;

  const patch =
    detail.patch.length > shownBytes
      ? `${detail.patch.slice(0, shownBytes)}\n… cut here, ${detail.patch.length - shownBytes} more characters`
      : detail.patch;

  return [
    `You're making a change to ${detail.repo}, for the branch ${detail.branch}. An earlier builder made one, and it was sent back.`,
    `What it was for: ${detail.reason ?? item.title}`,
    `What the earlier builder said it did: ${detail.agentSummary ?? item.summary}`,
    ...(detail.reviewNotes === undefined
      ? []
      : [`What a reviewer raised about it:\n${detail.reviewNotes}`]),
    `What he asked for:\n${note === "" ? "(no note: make it right)" : note}`,
    `The earlier attempt, as git format-patch output, for you to build on or redo:\n${patch}`,
    "Make the change in this checkout, commit it, and end with your outcome block.",
  ].join("\n\n");
};

const revise = Effect.fnUntraced(function* (
  answered: Answered,
  context: StepContext,
) {
  const agent = yield* AgentRun;
  const log = yield* RunLog;
  const { item, detail, choice } = answered;
  const note = item.answer?.text?.trim() ?? "";
  const resume = choice === "revise-resume";

  const base = {
    key: `${context.run}:revise`,
    role: "builder",
    output: "change",
    title: item.title.replace(/^Review( points)?: /, ""),
    why: detail.reason ?? item.title,
    repo: detail.repo,
    findings: [],
    workspace: "checkout",
    ref: detail.branch,
    edits: true,
    reviewFirst: true,
  } as const;

  if (resume) {
    if (detail.session === undefined || detail.worktree === undefined)
      return yield* rehold(
        answered,
        context,
        "There's no builder session to resume. Start fresh instead.",
      );

    yield* log.info(`Sending the note to the builder, ${detail.session}`);

    const resumed = yield* Effect.scoped(
      agent.run({
        ...base,
        prompt: note === "" ? "Please revise your change." : note,
        resume: { session: detail.session, worktree: detail.worktree },
      }),
    ).pipe(Effect.result);

    return Result.isFailure(resumed)
      ? yield* rehold(
          answered,
          context,
          `The builder couldn't be resumed: ${resumed.failure.message}. Start fresh instead.`,
        )
      : resumed.success.outcome;
  }

  yield* log.info("Starting a new builder with the note");

  const fresh = yield* Effect.scoped(
    agent.run({ ...base, prompt: freshPrompt(answered, note) }),
  ).pipe(Effect.result);

  if (Result.isFailure(fresh))
    return yield* rehold(
      answered,
      context,
      `A new builder couldn't be started: ${fresh.failure.message}`,
    );

  yield* releaseBuilder(detail);

  return fresh.success.outcome;
});

export const act = Effect.fnUntraced(function* (
  _findings: ReadonlyArray<Finding>,
  input: StepInput<"review-settle">,
  context: StepContext,
) {
  const found = yield* read(input, context);

  if (Option.isNone(found)) return outcome("nothing", "Nothing to settle");

  const answered = found.value;

  switch (answered.choice) {
    case "approve":
      return yield* approve(answered, context);
    case "drop":
      return yield* drop(answered);
    case "revise-resume":
    case "revise-fresh":
      return yield* revise(answered, context);
    default:
      return yield* failure(
        `${answered.choice} isn't an answer a review settles`,
      );
  }
});

export const step = defineStep<
  "review-settle",
  | AgentRun
  | Checkouts
  | ChildProcessSpawner.ChildProcessSpawner
  | CurrentRun
  | FileSystem.FileSystem
  | Held
  | RunLog
  | Sessions
>({ id: "review-settle", check, act });
