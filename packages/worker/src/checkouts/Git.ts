/**
 * Running `git`, and the other commands a checkout needs, through
 * `ChildProcessSpawner`. Nothing may prompt or wait on stdin, git speaks C so
 * its messages can be read, and a token goes in the environment as an extra
 * HTTP header, never argv or disk. A failure quotes the command's output with
 * every secret in it replaced by `***`.
 */
import { Effect, FileSystem, Path, Redacted, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Block from "./block.ts";
import { copyingInstalls } from "./ownFiles.ts";
import { inRunGroup } from "./runGroup.ts";
import { shielded } from "./settingsFiles.ts";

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

export interface CodeOptions extends Options {
  readonly cwd: string;
  /** Other worktrees the command writes. */
  readonly writable?: ReadonlyArray<string>;
}

/** Every hook event git knows (githooks(5)). */
const hookEvents = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "pre-receive",
  "update",
  "proc-receive",
  "post-receive",
  "post-update",
  "reference-transaction",
  "receive-report",
  "push-to-checkout",
  "pre-auto-gc",
  "post-rewrite",
  "sendemail-validate",
  "fsmonitor-watchman",
  "p4-changelist",
  "p4-prepare-changelist",
  "p4-post-changelist",
  "p4-pre-submit",
  "post-index-change",
];

type Setting = readonly [key: string, value: string];

/**
 * No git Upkeep runs starts a hook or a helper an agent could have written.
 * `core.hooksPath` alone leaves the hooks configured as `hook.<name>.command`,
 * so each event is switched off too.
 */
const guarded: ReadonlyArray<Setting> = [
  ["core.hooksPath", "/dev/null"],
  ...hookEvents.map((event): Setting => [`hook.${event}.enabled`, "false"]),
  ["core.fsmonitor", "false"],
  // Looking for changes inside a nested repository runs that one's filters
  ["diff.ignoreSubmodules", "dirty"],
  ["protocol.ext.allow", "never"],
];

/**
 * The environment every git, and every git it starts, is given: the settings
 * the process already has, then {@link guarded}, then `extra`. The only place
 * that numbers `GIT_CONFIG_KEY_<n>`.
 */
export const gitEnv = (extra: ReadonlyArray<Setting> = []) => {
  const inherited = Array.from(
    { length: Number(process.env["GIT_CONFIG_COUNT"] ?? 0) },
    (_, index): Setting => [
      process.env[`GIT_CONFIG_KEY_${index}`] ?? "",
      process.env[`GIT_CONFIG_VALUE_${index}`] ?? "",
    ],
  );

  const settings = [...inherited, ...guarded, ...extra];

  return {
    HK: "0",
    ...Object.fromEntries(
      settings.flatMap(([key, value], index) => [
        [`GIT_CONFIG_KEY_${index}`, key],
        [`GIT_CONFIG_VALUE_${index}`, value],
      ]),
    ),
    GIT_CONFIG_COUNT: String(settings.length),
  };
};

const header = "http.https://github.com/.extraheader";

const authorization = (token: Redacted.Redacted): Setting => [
  header,
  `AUTHORIZATION: basic ${btoa(`x-access-token:${Redacted.value(token)}`)}`,
];

/** The environment that gives git a token for github.com over HTTPS. */
export const authEnv = (token: Redacted.Redacted) => ({
  // A token is for HTTPS, so nothing it goes with reaches for the user's SSH key
  GIT_SSH_COMMAND: "false",
  ...gitEnv([authorization(token)]),
});

/**
 * {@link authEnv} with every other credential git could use turned off: a
 * configured header, a credential helper, an askpass program and, for a remote
 * rewritten to SSH, the machine's keys. A push goes as the token's login or
 * not at all.
 */
export const onlyAuthEnv = (token: Redacted.Redacted) => ({
  ...gitEnv([[header, ""], authorization(token), ["credential.helper", ""]]),
  GIT_ASKPASS: "",
  GIT_SSH_COMMAND: "false",
});

/**
 * Flags for what the settings can't say, placed before the caller's own so
 * those still win. An empty `diff.external` breaks every diff, and a
 * `.gitmodules` an agent wrote overrides `diff.ignoreSubmodules`.
 */
const flags = new Map<string, ReadonlyArray<string>>([
  ["diff", ["--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty"]],
  ["format-patch", ["--no-ext-diff", "--no-textconv"]],
  ["show", ["--no-textconv"]],
  ["log", ["--no-textconv"]],
  ["range-diff", ["--no-textconv"]],
  ["status", ["--ignore-submodules=dirty"]],
  ["checkout", ["--quiet"]],
]);

const flagged = (args: ReadonlyArray<string>) => {
  const at = args.findIndex(
    (arg, index) =>
      !arg.startsWith("-") &&
      !["-c", "-C", "--git-dir"].includes(args[index - 1] ?? ""),
  );

  const extra = flags.get(args[at] ?? "");

  return extra === undefined ? args : args.toSpliced(at + 1, 0, ...extra);
};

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
  /**
   * Runs a repository's code to its end, inside the block unless its folder is
   * still one to run outside it (`block.ts`).
   */
  readonly code: (
    command: string,
    args: ReadonlyArray<string>,
    options: CodeOptions,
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
  /** `git add -A` of `paths`, or everything, without looking inside a nested repository. */
  readonly stage: (
    paths: ReadonlyArray<string>,
    options?: Options,
  ) => Effect.Effect<void, GitFailed>;
}

export const make = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const present = (file: string) =>
    fs.exists(file).pipe(Effect.orElseSucceed(() => false));

  /**
   * What keeps git, run in `cwd`, to that repository's own config. In a bare
   * mirror a run can write `commondir`, or a `.git` of its own, so both folders
   * are named outright. In a checkout a `commondir` is refused, not removed, as
   * the folder is the user's.
   */
  const pinned = Effect.fnUntraced(function* (cwd: string, label: string) {
    const bare = cwd.endsWith(".git") && path.basename(cwd) !== ".git";

    // `config`, as a run can delete the rest of a mirror but not that
    if (bare && (yield* present(path.join(cwd, "config"))))
      return { GIT_DIR: cwd, GIT_COMMON_DIR: cwd };

    for (let at = path.resolve(cwd); ; at = path.dirname(at)) {
      const dot = path.join(at, ".git");

      if (yield* present(dot)) {
        const planted = path.join(dot, "commondir");

        if (yield* present(planted))
          return yield* new GitFailed({
            command: label,
            exitCode: -1,
            message: `Nothing was run: ${planted} points git at another config. Delete it if you didn't make it.`,
          });

        return {};
      }

      if (at === path.dirname(at)) return {};
    }
  });

  const exec = Effect.fnUntraced(function* (
    command: string,
    args: ReadonlyArray<string>,
    options: Options = {},
    /** The command is a block of the worker's own. */
    block = false,
    /** A repository's code, which a run keeps in a group of its own. */
    code = false,
  ) {
    const secrets = secretsOf(options.token);
    const label = redact([command, ...args].join(" "), secrets);
    const git = command === "git";

    const own =
      git && options.cwd !== undefined ? yield* pinned(options.cwd, label) : {};

    const [stdout, stderr, exitCode] = yield* Effect.scoped(
      Effect.gen(function* () {
        const under =
          git && options.cwd !== undefined ? shielded(options.cwd) : undefined;

        const argv = git ? [...flagged(args)] : [...args];

        const spawnOptions = {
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
            // Every command, as a check or a task can start an install
            ...copyingInstalls(
              options.env?.["BUN_OPTIONS"] ?? process.env["BUN_OPTIONS"],
            ),
            ...(git && gitEnv()),
            ...own,
            ...(options.token !== undefined &&
              (options.onlyToken === true ? onlyAuthEnv : authEnv)(
                options.token,
              )),
          },
        } satisfies ChildProcess.CommandOptions;

        const program = {
          command: under?.command ?? command,
          args: under === undefined ? argv : [...under.args, command, ...argv],
        };

        const spawned = code
          ? yield* inRunGroup(program.command, program.args, spawnOptions).pipe(
              Effect.provideService(
                ChildProcessSpawner.ChildProcessSpawner,
                spawner,
              ),
              Effect.provideService(FileSystem.FileSystem, fs),
            )
          : program;

        const spawn = spawner.spawn(
          ChildProcess.make(spawned.command, spawned.args, spawnOptions),
        );

        const handle = yield* block ? Block.known(spawn) : spawn;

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

  const stage = Effect.fnUntraced(function* (
    paths: ReadonlyArray<string>,
    options: Options = {},
  ) {
    const listed = yield* run(
      ["ls-files", "--stage", "-z", "--", ...paths],
      options,
    );

    // Only a checked-out one has a repository to look inside
    const nested = yield* Effect.filter(
      [...gitlinksOf(listed).keys()],
      (link) => present(path.join(options.cwd ?? ".", link, ".git")),
    );

    yield* run(
      [
        "add",
        "-A",
        "--",
        ...(paths.length === 0 ? ["."] : paths),
        ...nested.map((link) => `:(exclude,literal)${link}`),
      ],
      options,
    );

    // Records a commit it moved to, which reads only its HEAD
    if (nested.length > 0)
      yield* run(["update-index", "--", ...nested], options);
  });

  const code = Effect.fnUntraced(function* (
    command: string,
    args: ReadonlyArray<string>,
    options: CodeOptions,
  ) {
    const label = [command, ...args].join(" ");

    const made = yield* Block.prepare(command, args, options).pipe(
      Effect.mapError(
        (error) =>
          new GitFailed({
            command: label,
            exitCode: -1,
            message: error.message,
          }),
      ),
    );

    // No token goes inside
    const run: Options = { cwd: options.cwd, env: made.env };
    const token = made.inside ? undefined : options.token;

    const out = yield* exec(
      made.command,
      made.args,
      token === undefined ? run : { ...run, token },
      made.inside,
      true,
    ).pipe(
      Effect.mapError(
        (error) =>
          new GitFailed({
            command: label,
            exitCode: error.exitCode,
            message: error.message,
          }),
      ),
    );

    if (!made.inside || out.exitCode === 0) return out;

    // On the end of the last line, which is what a failure is reported by
    return out.stderr.trim() === ""
      ? { ...out, stdout: `${out.stdout.trimEnd()} ${Block.insideNote}` }
      : { ...out, stderr: `${out.stderr.trimEnd()} ${Block.insideNote}` };
  });

  return { exec, attempt, run, stage, code } satisfies Git;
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
