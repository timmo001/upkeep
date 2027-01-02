/**
 * The `commits-since` step: the script check in front of a bug sweep or a
 * docs check, so the agent only starts when people pushed something new. For
 * each repository (the input's, else the firing's, else every tracked one)
 * `check` reads the default branch's commits from its cursor to its head in
 * the worker's bare mirror, and finds one finding per repository with any
 * left after `keep` (`keep.ts`). The first run only seeds the cursor. `act`
 * moves each cursor to the head it read, once the whole run has gone well.
 */
import type { RepoSlug } from "@upkeep/api/ids";
import {
  defineStep,
  type Finding,
  StepFailed,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Effect, FileSystem, Option, Path, Predicate, Schema } from "effect";
import type { ChildProcessSpawner } from "effect/process";
import { Checkouts } from "../../checkouts/Checkouts.ts";
import * as Git from "../../checkouts/Git.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun, OnSuccess } from "../../runtime/Steps.ts";
import { Tracked } from "../../runtime/Tracked.ts";
import { type Commit, keep, loginOf, newest, Plan, plan } from "./keep.ts";

const Cursor = Schema.Struct({ sha: Schema.String });

const Data = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  commits: Schema.Array(
    Schema.Struct({
      sha: Schema.String,
      subject: Schema.String,
      author: Schema.String,
      files: Schema.Array(Schema.String),
    }),
  ),
});

const encodeData = Schema.encodeSync(Data);
const decodeData = Schema.decodeUnknownOption(Data);

const failed = (message: string, transient = false) =>
  new StepFailed({ step: "commits-since", message, transient });

const cursorKey = (repo: string) => `commits-since:${repo}`;

/** The repositories a call reads: its own, else the firing's, else every tracked one. */
export const reposOf = Effect.fn("commits-since.repos")(function* (
  input: StepInput<"commits-since">,
) {
  const current = yield* CurrentRun;
  const tracked = yield* Tracked;

  if (input.repo !== undefined) return [input.repo];

  const fired = current.bindings.repo;

  return fired !== undefined ? [fired] : yield* tracked.repos();
});

const header = "\x1e";
const split = "\x1f";
const bodyEnd = "\x1d";

/** One commit per `\x1e`: its author, subject and message, then the files it touches. */
export const parseLog = (output: string): ReadonlyArray<Commit> =>
  output
    .split(header)
    .filter((record) => record.trim() !== "")
    .flatMap((record) => {
      const [head = "", names = ""] = record.split(bodyEnd);
      const [sha, name, email, subject, message] = head.split(split);

      if (
        sha === undefined ||
        name === undefined ||
        email === undefined ||
        subject === undefined ||
        message === undefined
      )
        return [];

      return [
        {
          sha: sha.trim(),
          name,
          email,
          subject,
          message,
          files: names.split("\n").filter((file) => file.trim() !== ""),
        },
      ];
    });

export const check = Effect.fn("commits-since.check")(function* (
  input: StepInput<"commits-since">,
  context: StepContext,
) {
  const checkouts = yield* Checkouts;
  const state = yield* StepState;
  const runLog = yield* RunLog;
  const git = yield* Git.make;
  const findings: Array<Finding> = [];

  for (const repo of yield* reposOf(input)) {
    const read = Effect.gen(function* () {
      const directory = yield* checkouts.mirror(repo);

      const head = (yield* git.run(
        ["rev-parse", "--verify", "refs/remotes/origin/HEAD^{commit}"],
        { cwd: directory },
      )).trim();

      const cursor = Option.getOrUndefined(
        yield* state.get(cursorKey(repo), Cursor),
      );

      const planned = plan(cursor?.sha, head);

      if (Plan.$is("Seed")(planned)) {
        if (!context.hold)
          yield* state.set(cursorKey(repo), Cursor, { sha: head });

        yield* runLog.info(`${repo}: first look, nothing to read yet`);

        return undefined;
      }

      if (Plan.$is("Quiet")(planned)) return undefined;

      const log = yield* git
        .run(
          [
            "-c",
            "core.quotepath=false",
            "log",
            "--no-merges",
            "--name-only",
            `--format=${header}%H${split}%an${split}%ae${split}%s${split}%B${bodyEnd}`,
            `${planned.from}..${head}`,
          ],
          { cwd: directory },
        )
        .pipe(
          // A cursor the mirror no longer has, such as after a force push, starts over
          Effect.catchTag("GitFailed", (error) =>
            runLog
              .warn(
                `${repo}: ${error.message}, so starting over from ${head.slice(0, 7)}`,
              )
              .pipe(Effect.as(undefined)),
          ),
        );

      if (log === undefined) {
        if (!context.hold)
          yield* state.set(cursorKey(repo), Cursor, { sha: head });

        return undefined;
      }

      const kept = parseLog(log).filter((commit) =>
        keep(commit, {
          ignoreActors: input.ignoreActors ?? [],
          paths: input.paths,
        }),
      );

      if (kept.length === 0) {
        if (!context.hold)
          yield* state.set(cursorKey(repo), Cursor, { sha: head });

        return undefined;
      }

      return {
        key: `commits-since:${repo}:${head}`,
        summary: `${kept.length} ${kept.length === 1 ? "commit" : "commits"} on ${repo} since ${planned.from.slice(0, 7)}`,
        repo,
        data: encodeData({
          from: planned.from,
          to: head,
          commits: kept.slice(0, newest).map((commit) => ({
            sha: commit.sha,
            subject: commit.subject,
            author: loginOf(commit),
            files: commit.files,
          })),
        }),
      } satisfies Finding;
    }).pipe(
      Effect.mapError((error) =>
        failed(
          `${repo}: ${error.message}`,
          Predicate.isTagged(error, "GitFailed"),
        ),
      ),
    );

    const found = yield* read;

    if (found !== undefined) findings.push(found);
  }

  return findings;
});

export const act = Effect.fn("commits-since.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"commits-since">,
  context: StepContext,
) {
  const state = yield* StepState;
  const current = yield* CurrentRun;
  const onSuccess = yield* OnSuccess;
  const moved: Array<RepoSlug> = [];

  for (const finding of findings) {
    const data = decodeData(finding.data);

    if (Option.isNone(data) || finding.repo === undefined)
      return yield* failed("The commits check left a finding it can't read");

    // The agent after this step still has to read these
    if (!context.hold)
      yield* onSuccess(
        state
          .set(cursorKey(finding.repo), Cursor, { sha: data.value.to })
          .pipe(Effect.provideService(CurrentRun, current)),
      );

    moved.push(finding.repo);
  }

  if (context.hold)
    return {
      outcome: "held",
      summary: `Would move the cursor of ${moved.join(", ")}`,
      findings,
      outputs: [],
      agent: false,
    } satisfies StepOutcome;

  return {
    outcome: "done",
    summary: `New commits on ${moved.join(", ")}`,
    findings,
    outputs: [],
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "commits-since",
  | ChildProcessSpawner.ChildProcessSpawner
  | Checkouts
  | CurrentRun
  | FileSystem.FileSystem
  | Path.Path
  | RunLog
  | StepState
  | Tracked
>({ id: "commits-since", check, act });
