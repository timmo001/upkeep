/**
 * Running `git` in the wiki checkout through `ChildProcessSpawner`, the only
 * way the Wiki writes it, and the vault's own check beside it. Nothing may
 * prompt or wait on stdin, and git speaks C so its messages can be read.
 */
import { Effect, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class GitFailed extends Schema.TaggedError<GitFailed>()("GitFailed", {
  command: Schema.String,
  message: Schema.String,
}) {}

/** Someone else's uncommitted edits are in the way of a git step, which left them alone. */
export class Blocked extends Schema.TaggedError<Blocked>()("Blocked", {
  message: Schema.String,
}) {}

export interface Output {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface Git {
  /** Runs `git` to the end; it fails only when it can't start, never on a non-zero exit. */
  readonly attempt: (
    args: ReadonlyArray<string>,
  ) => Effect.Effect<Output, GitFailed>;
  /** Runs `command` in `cwd` the same way as `attempt`, for the vault's own check. */
  readonly exec: (
    cwd: string,
    command: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<Output, GitFailed>;
  /** Runs `git`, returning its stdout and failing with its output on a non-zero exit. */
  readonly run: (
    args: ReadonlyArray<string>,
  ) => Effect.Effect<string, GitFailed>;
}

const collect = (stream: Stream.Stream<Uint8Array, unknown>) =>
  stream.pipe(Stream.decodeText(), Stream.mkString);

export const make = Effect.fnUntraced(function* (cwd: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const exec = Effect.fnUntraced(function* (
    dir: string,
    command: string,
    args: ReadonlyArray<string>,
  ) {
    const [stdout, stderr, exitCode] = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, [...args], {
            cwd: dir,
            stdin: "ignore",
            detached: true,
            forceKillAfter: "2 seconds",
            extendEnv: true,
            env: {
              LC_ALL: "C",
              GIT_TERMINAL_PROMPT: "0",
              GIT_EDITOR: "true",
              GIT_SEQUENCE_EDITOR: "true",
            },
          }),
        );

        return yield* Effect.all(
          [collect(handle.stdout), collect(handle.stderr), handle.exitCode],
          { concurrency: "unbounded" },
        );
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new GitFailed({
            command: `${command} ${args.join(" ")}`,
            message: String(cause),
          }),
      ),
    );

    return { stdout, stderr, exitCode: Number(exitCode) } satisfies Output;
  });

  const attempt = (args: ReadonlyArray<string>) => exec(cwd, "git", args);

  const run = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
    const out = yield* attempt(args);

    if (out.exitCode === 0) return out.stdout;

    return yield* new GitFailed({
      command: `git ${args.join(" ")}`,
      message: (out.stderr.trim() || out.stdout.trim()).slice(-1000),
    });
  });

  return { attempt, exec, run } satisfies Git;
});
