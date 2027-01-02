/**
 * Running a check (a test, lint or suite command) in a worktree unless it
 * already passed at this commit with these inputs, and reporting it to
 * Checks either way. Steps that run checks, such as deps and Shepherd, go
 * through here so a suite that just passed isn't run again. A failure is
 * never skipped; Checks' own freshness rule already says so.
 */
import { Service as Checks } from "@upkeep/api/checks/Service";
import {
  Freshness,
  Ran,
  type CheckKind,
  type Speed,
} from "@upkeep/api/checks/Schema";
import type { RepoSlug, Sha } from "@upkeep/api/ids";
import {
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Random,
} from "effect";
import { Digest } from "effect/crypto";
import { withFault } from "../../checkouts/faults.ts";
import * as Git from "../../checkouts/Git.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";

/** What a check's result depends on besides the commit. */
export const inputFiles = [
  "mise.toml",
  "mise.lock",
  "bun.lock",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
] as const;

export const summaryLines = 20;

export interface CheckInput {
  readonly worktree: { readonly path: string };
  readonly repo: RepoSlug;
  readonly commit: Sha;
  /** The command, such as `mise run check`. */
  readonly command: string;
  readonly kind: CheckKind;
  readonly speed: Speed;
  /** How long it may run before it and everything it started are stopped. */
  readonly limit?: Duration.Duration;
}

/** Why a command that reached its time limit failed. */
export const stoppedAt = (limit: Duration.Duration) =>
  `it was still running after ${Duration.toMinutes(limit)} minutes, so it was stopped`;

export interface CheckResult {
  readonly passed: boolean;
  /** It had already passed, so nothing ran. */
  readonly skipped: boolean;
  /** The last 20 lines of its output, or what said it was fresh. */
  readonly summary: string;
}

export interface Interface {
  readonly run: (
    input: CheckInput,
  ) => Effect.Effect<CheckResult, never, CurrentRun>;
}

export class CheckRunner extends Context.Service<CheckRunner, Interface>()(
  "@upkeep/worker/agents/run/Checks/CheckRunner",
) {}

/** The repository's own check: `mise run check` when its mise config has a `check` task, else none. */
export const miseCheckOf = (fs: FileSystem.FileSystem, directory: string) =>
  fs.readFileString(`${directory}/mise.toml`).pipe(
    Effect.orElseSucceed(() => ""),
    Effect.map((mise) =>
      /^\s*\[tasks\.("?)check\1\]/m.test(mise)
        ? Option.some("mise run check")
        : Option.none<string>(),
    ),
  );

export const lastLines = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-summaryLines)
    .join("\n");

export const layer = Layer.effect(
  CheckRunner,
  Effect.gen(function* () {
    const checks = yield* Checks;
    const runLog = yield* RunLog;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* Git.make;

    const sha256 = (text: string) =>
      Effect.gen(function* () {
        const digest = yield* Digest.Digest;

        return yield* digest.digestHex(
          Digest.sha256,
          new TextEncoder().encode(text),
        );
      }).pipe(Effect.provide(Digest.layerWebCrypto), Effect.orDie);

    const inputsOf = Effect.fnUntraced(function* (worktree: string) {
      const files = yield* Effect.forEach(inputFiles, (name) =>
        fs.readFileString(path.join(worktree, name)).pipe(
          Effect.flatMap(sha256),
          Effect.map((hash) => `${name}:${hash}`),
          Effect.orElseSucceed(() => `${name}:-`),
        ),
      );

      const status = yield* git
        .attempt(["status", "--porcelain"], { cwd: worktree })
        .pipe(
          Effect.map((out) => out.stdout),
          Effect.orElseSucceed(() => "unreadable"),
        );

      return yield* sha256([...files, `status:${status}`].join("\n"));
    });

    const run = Effect.fn("CheckRunner.run")(function* (input: CheckInput) {
      const current = yield* CurrentRun;
      const inputs = yield* inputsOf(input.worktree.path);

      const freshness = yield* checks.fresh({
        repo: input.repo,
        commit: input.commit,
        name: input.command,
        speed: input.speed,
        inputs,
      });

      if (Freshness.guards.Fresh(freshness)) {
        yield* runLog.info(
          `${input.command} passed at ${input.commit} already`,
        );

        return {
          passed: true,
          skipped: true,
          summary: freshness.check.summary,
        } satisfies CheckResult;
      }

      const attempt = (yield* Random.nextIntBetween(0, 0xfffffffe)).toString(
        16,
      );

      const started = yield* checks.start({
        key: `${current.run.id}:${input.repo}@${input.commit}:${input.command}:${inputs.slice(0, 16)}:${attempt}`,
        repo: input.repo,
        commit: input.commit,
        name: input.command,
        kind: input.kind,
        speed: input.speed,
        inputs,
        ran: Ran.cases.Run.make({ run: current.run.id }),
      });

      yield* runLog.info(`Running ${input.command} (${freshness.reason})`);

      const finish = (passed: boolean, summary: string) =>
        checks
          .finish({ check: started.id, passed, summary })
          .pipe(Effect.orDie);

      const out = yield* git
        .code("sh", ["-c", input.command], {
          cwd: input.worktree.path,
          env: {
            MISE_TRUSTED_CONFIG_PATHS: input.worktree.path,
            MISE_YES: "1",
            CI: "1",
          },
        })
        .pipe(
          Effect.map((each) => {
            const output = `${each.stdout}\n${each.stderr}`;

            return {
              passed: each.exitCode === 0,
              summary: withFault(output, lastLines(output)),
            };
          }),
          Effect.catchTag("GitFailed", (error) =>
            Effect.succeed({ passed: false, summary: error.message }),
          ),
          Effect.timeoutOrElse({
            duration: input.limit ?? Duration.infinity,
            orElse: () =>
              Effect.succeed({
                passed: false,
                summary: `${input.command}: ${stoppedAt(input.limit ?? Duration.infinity)}`,
              }),
          }),
          Effect.onInterrupt(() => finish(false, "Interrupted")),
        );

      yield* finish(out.passed, out.summary);

      yield* (out.passed ? runLog.info : runLog.warn)(
        `${input.command} ${out.passed ? "passed" : "failed"}`,
      );

      return { ...out, skipped: false } satisfies CheckResult;
    });

    return CheckRunner.of({ run });
  }),
);
