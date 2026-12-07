/**
 * The change job: have one agent make a change you asked for across several
 * repositories, in one session over checkouts side by side, each checked and
 * pushed on its own, so the same change isn't made again in each. It runs
 * the last of the heal agents, the one for hard work. A change with a script
 * is tried without an agent first: the worker runs the script in each
 * checkout, runs the checks and pushes, and hands it to the agent only when
 * that fails.
 */
import type { Domain } from "@upkeep/api";
import { Effect, Result } from "effect";
import { reason } from "../Failure";
import { attention, pushed, Reporter, summary } from "../Reporter";
import * as RunLog from "../RunLog";
import * as Settings from "../settings";
import { skipped } from "../Worker";
import * as Worktrees from "../Worktrees";
import { check, run, usesMise } from "./bump";
import { across, containers, inbox, later, type Checkout } from "./fix";
import { prepare, push } from "./worktree-agent";

type Change = Extract<Domain.Command, { readonly kind: "change" }>;

/** How long a change's script may take in each repository. */
const scriptMinutes = 15;

/** What the agent is told: the change, where it's checked out and how far it may go. */
const prompt = (
  change: Change,
  checkouts: ReadonlyArray<Checkout>,
  minutes: number,
  watching: string,
  notes: string,
  failedScript: string | null,
) => {
  const several = checkouts.length > 1;

  return [
    "You've been asked for this change:",
    "",
    change.prompt,
    "",
    ...(change.script === undefined || failedScript === null
      ? []
      : [
          "A script for it was run first, in a clean checkout of each repository, without you:",
          "",
          "```sh",
          change.script,
          "```",
          "",
          `It didn't get through, so nothing it did was pushed: ${failedScript}`,
          "",
          "Start by running it yourself, then finish what it couldn't.",
          "",
        ]),
    ...(several
      ? [
          "Make it in each of these repositories, checked out side by side here:",
          "",
          ...checkouts.map(
            (checkout) =>
              `- ${checkout.repo} in ${checkout.directory} (${checkout.branch})`,
          ),
          "",
          "Make the change once and carry it to each, adapting it where they differ. Run each repository's own checks in its own checkout and push each to its default branch on its own once they pass, so one that can't be done doesn't hold up the rest.",
        ]
      : [
          `Make it in this checkout of ${checkouts[0]?.repo ?? ""}, run its checks and push it to the default branch once they pass.`,
        ]),
    "Never open a pull request. Anything you aren't sure of is for a person: stop and say what you found and what you'd do.",
    containers,
    later,
    inbox,
    watching,
    notes,
    `You have ${minutes} minutes. End with a short summary of what you did${several ? " in each repository" : ""}, for a person reading it cold, then a last line of exactly one of \`Outcome: done\`, \`Outcome: nothing to do\` or \`Outcome: needs you\`${several ? ", which is `needs you` when any of them is left for a person" : ""}.`,
  ].join("\n");
};

/** The longest commit subject a scripted change gives, past which it's cut at a word. */
const subjectMax = 120;

/**
 * The commit subject for a scripted change: the prompt's first line, whole
 * unless it's past `subjectMax`, as a subject cut short can say the opposite
 * of what was meant.
 */
export const subjectOf = (prompt: string) => {
  const line = (prompt.trim().split("\n")[0] ?? "").trim().replace(/\.+$/, "");

  if (line.length <= subjectMax) return line;

  const cut = line.slice(0, subjectMax);
  const space = cut.lastIndexOf(" ");

  return space > subjectMax / 2 ? cut.slice(0, space) : cut;
};

/** What running a change's script came to. */
type Scripted =
  | {
      readonly kind: "done";
      readonly said: string;
      /** A repository it checked but couldn't push, left for you. */
      readonly unpushed: boolean;
    }
  | { readonly kind: "failed"; readonly why: string };

/**
 * Run the change's script in a clean checkout of each repository, then its
 * checks, and commit what it changed. Only once every repository has got
 * that far is anything pushed, so a failure in one leaves them all to the
 * agent rather than half the change landed.
 */
const scripted = Effect.fnUntraced(function* (change: Change, script: string) {
  const id = crypto.randomUUID();
  const subject = subjectOf(change.prompt);
  const made: Array<string> = [];

  const ready = yield* Effect.forEach(
    change.repos,
    Effect.fnUntraced(function* (repo) {
      const step =
        (name: string) =>
        <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.fail(`${repo}: ${name}: ${reason(cause)}`),
            ),
          );

      const prepared = yield* prepare(repo, "change", id).pipe(
        step("checking it out"),
      );

      made.push(prepared.directory);

      yield* RunLog.info(`${repo}: running the script`);
      yield* run("sh", ["-c", script], prepared.options).pipe(
        Effect.timeoutOrElse({
          duration: `${scriptMinutes} minutes`,
          orElse: () => Effect.fail(`it ran past its ${scriptMinutes} minutes`),
        }),
        step("the script"),
      );

      yield* run("git", ["add", "--all"], prepared.options).pipe(
        step("staging"),
      );

      const status = yield* run(
        "git",
        ["status", "--porcelain"],
        prepared.options,
      ).pipe(step("reading what changed"));

      if (status.trim() === "") {
        yield* RunLog.info(`${repo}: the script changed nothing`);

        return { repo, prepared, changed: false, ran: [] };
      }

      const ran = yield* usesMise(prepared.directory).pipe(
        Effect.flatMap((mise) =>
          check(undefined, { ...prepared.options, mise }),
        ),
        step("the checks"),
      );

      yield* run(
        "git",
        ["commit", "--quiet", "--no-verify", "-m", subject],
        prepared.options,
      ).pipe(step("committing"));

      return { repo, prepared, changed: true, ran };
    }),
  ).pipe(Effect.result);

  if (Result.isFailure(ready)) {
    yield* Effect.forEach(made, (directory) => Worktrees.discard(directory), {
      discard: true,
    });

    return { kind: "failed", why: ready.failure } satisfies Scripted;
  }

  const lines: Array<string> = [];
  let unpushed = false;

  for (const { repo, prepared, changed, ran } of ready.success) {
    if (!changed) {
      lines.push(`- ${repo}: the script changed nothing`);
      continue;
    }

    const sha = yield* push(repo, prepared.branch, prepared.options).pipe(
      Effect.catchCause((cause) =>
        RunLog.warn(`${repo}: the push failed: ${reason(cause)}`).pipe(
          Effect.as(null),
        ),
      ),
    );

    if (sha === null) {
      unpushed = true;
      lines.push(`- ${repo}: checked, but the push failed`);
      continue;
    }

    yield* pushed(repo, sha, subject);
    lines.push(
      `- ${repo}: pushed ${sha.slice(0, 7)}${ran.length === 0 ? ", with no checks to run" : `, after ${ran.join(" and ")}`}`,
    );
  }

  yield* Effect.forEach(made, (directory) => Worktrees.discard(directory), {
    discard: true,
  });

  return {
    kind: "done",
    said: ["The script made the change, with no agent:", ...lines].join("\n"),
    unpushed,
  } satisfies Scripted;
});

export const change = Effect.fnUntraced(function* (
  command: Domain.Command | null,
) {
  if (command?.kind !== "change") {
    yield* RunLog.info("No change to make");

    return skipped;
  }

  yield* RunLog.info(`Changing ${command.repos.join(", ")}: ${command.prompt}`);

  let failedScript: string | null = null;

  if (command.script !== undefined) {
    const outcome = yield* scripted(command, command.script);

    if (outcome.kind === "done") {
      yield* summary(outcome.said);

      // A push that failed leaves the change unfinished for you
      if (outcome.unpushed) yield* attention;

      return;
    }

    failedScript = outcome.why;
    yield* RunLog.warn(`The script didn't get through: ${outcome.why}`);
  }

  const agent = ((yield* Settings.load()).heal?.agents ?? []).at(-1);

  if (agent === undefined) {
    yield* summary(
      failedScript === null
        ? "Left for you: there's no agent in heal.agents to make it"
        : `Left for you: the script didn't get through (${failedScript}), and there's no agent in heal.agents to take it over`,
    );
    yield* attention;

    return;
  }

  const reporter = yield* Reporter;

  const result = yield* across(
    "change",
    command.repos,
    agent,
    "change",
    (checkouts, minutes, watching, notes) =>
      prompt(command, checkouts, minutes, watching, notes, failedScript),
    // The session goes on the run as soon as there is one, so its page can
    // open it while the agent works
    ({ session, directory }) =>
      session === undefined || directory === undefined
        ? Effect.void
        : reporter.report({ session: { session, directory } }),
  );

  yield* summary(
    [
      result.said === null
        ? result.action
        : `${result.action}.\n\n${result.said}`,
      `Its session is ${result.session}, in ${result.directory}.`,
    ].join("\n\n"),
  );

  if (result.attention) yield* attention;
});
