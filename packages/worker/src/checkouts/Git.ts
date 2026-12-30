/**
 * Running `git`, and the other commands a checkout needs, through
 * `ChildProcessSpawner`. Nothing may prompt or wait on stdin, git speaks C so
 * its messages can be read, and a token goes in the environment as an extra
 * HTTP header, never argv or disk. A failure quotes the command's output with
 * every secret in it replaced by `***`.
 */
import { Effect, Redacted, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class GitFailed extends Schema.TaggedError<GitFailed>()("GitFailed", {
  command: Schema.String,
  exitCode: Schema.Int,
  message: Schema.String,
}) {}

/**
 * Whether git was told the repository isn't there, which no retry changes:
 * it's deleted, or hidden from these credentials (GitHub answers 404 to both).
 */
export const isRepositoryGone = (error: GitFailed) =>
  /\bRepository not found\b|\brepository '[^']*' not found\b/.test(
    error.message,
  );

export interface Output {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export interface Options {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly token?: Redacted.Redacted;
  /** Give git no other credential than `token`; see {@link onlyAuthEnv}. */
  readonly onlyToken?: boolean;
  /** Written to the command's stdin, which is otherwise closed. */
  readonly stdin?: string;
}

/** The environment that gives git a token for github.com over HTTPS. */
export const authEnv = (token: Redacted.Redacted) => ({
  // A token is for HTTPS, so nothing it goes with reaches for the user's SSH key
  GIT_SSH_COMMAND: "false",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
  GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${btoa(`x-access-token:${Redacted.value(token)}`)}`,
});

/**
 * {@link authEnv} with every other credential git could use turned off: a
 * configured header, a credential helper, an askpass program and, for a remote
 * rewritten to SSH, the machine's keys. A push goes as the token's login or
 * not at all.
 */
export const onlyAuthEnv = (token: Redacted.Redacted) => ({
  GIT_CONFIG_COUNT: "3",
  GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
  GIT_CONFIG_VALUE_0: "",
  GIT_CONFIG_KEY_1: "http.https://github.com/.extraheader",
  GIT_CONFIG_VALUE_1: authEnv(token).GIT_CONFIG_VALUE_0,
  GIT_CONFIG_KEY_2: "credential.helper",
  GIT_CONFIG_VALUE_2: "",
  GIT_ASKPASS: "",
  GIT_SSH_COMMAND: "false",
});

/** The submodule commits in `git ls-files --stage -z` output, by path. */
export const gitlinksOf = (output: string): ReadonlyMap<string, string> =>
  new Map(
    output.split("\0").flatMap((entry) => {
      const link = /^160000 (?<sha>[a-f\d]{40}) \d\t(?<file>.+)$/.exec(
        entry,
      )?.groups;

      return link?.sha === undefined || link.file === undefined
        ? []
        : [[link.file, link.sha] as const];
    }),
  );

/** Text with every secret in it replaced by `***`. */
export const redact = (text: string, secrets: ReadonlyArray<string>) =>
  secrets.reduce(
    (out, secret) => (secret === "" ? out : out.replaceAll(secret, "***")),
    text,
  );

const secretsOf = (token: Redacted.Redacted | undefined) =>
  token === undefined
    ? []
    : [Redacted.value(token), btoa(`x-access-token:${Redacted.value(token)}`)];

const collect = (stream: Stream.Stream<Uint8Array, unknown>) =>
  stream.pipe(Stream.decodeText(), Stream.mkString);

export interface Git {
  /** Runs any command to the end; it fails only when it can't start, never on a non-zero exit. */
  readonly exec: (
    command: string,
    args: ReadonlyArray<string>,
    options?: Options,
  ) => Effect.Effect<Output, GitFailed>;
  /** `git`, reading its output without failing on a non-zero exit. */
  readonly attempt: (
    args: ReadonlyArray<string>,
    options?: Options,
  ) => Effect.Effect<Output, GitFailed>;
  /** `git`, returning its stdout and failing with its output on a non-zero exit. */
  readonly run: (
    args: ReadonlyArray<string>,
    options?: Options,
  ) => Effect.Effect<string, GitFailed>;
}

export const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const exec = Effect.fnUntraced(function* (
    command: string,
    args: ReadonlyArray<string>,
    options: Options = {},
  ) {
    const secrets = secretsOf(options.token);
    const label = redact([command, ...args].join(" "), secrets);

    const [stdout, stderr, exitCode] = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(command, [...args], {
            ...(options.cwd !== undefined && { cwd: options.cwd }),
            stdin:
              options.stdin === undefined
                ? "ignore"
                : Stream.make(new TextEncoder().encode(options.stdin)),
            detached: true,
            forceKillAfter: "2 seconds",
            extendEnv: true,
            env: {
              ...options.env,
              ...(options.token !== undefined &&
                (options.onlyToken === true ? onlyAuthEnv : authEnv)(
                  options.token,
                )),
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
            command: label,
            exitCode: -1,
            message: redact(String(cause), secrets),
          }),
      ),
    );

    return {
      stdout: redact(stdout, secrets),
      stderr: redact(stderr, secrets),
      exitCode: Number(exitCode),
    } satisfies Output;
  });

  const attempt = (args: ReadonlyArray<string>, options: Options = {}) =>
    exec("git", args, {
      ...options,
      env: {
        LC_ALL: "C",
        GIT_TERMINAL_PROMPT: "0",
        GIT_EDITOR: "true",
        GIT_SEQUENCE_EDITOR: "true",
        ...options.env,
      },
    });

  const run = Effect.fnUntraced(function* (
    args: ReadonlyArray<string>,
    options: Options = {},
  ) {
    const out = yield* attempt(args, options);

    if (out.exitCode === 0) return out.stdout;

    return yield* new GitFailed({
      command: redact(`git ${args.join(" ")}`, secretsOf(options.token)),
      exitCode: out.exitCode,
      message: (out.stderr.trim() || out.stdout.trim()).slice(-1000),
    });
  });

  return { exec, attempt, run } satisfies Git;
});

/** The committer environment for a rebase or `git am` when the machine has no git identity of its own. */
export const identityEnv = Effect.fnUntraced(function* (git: Git, cwd: string) {
  const name = yield* git.attempt(["config", "user.name"], { cwd });
  const email = yield* git.attempt(["config", "user.email"], { cwd });

  return name.exitCode === 0 && email.exitCode === 0
    ? {}
    : {
        GIT_COMMITTER_NAME: "Upkeep",
        GIT_COMMITTER_EMAIL: "upkeep@users.noreply.github.com",
      };
});
