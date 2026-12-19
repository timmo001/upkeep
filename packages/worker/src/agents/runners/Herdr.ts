/**
 * The Herdr runner's terminal: the OpenCode session it shares with the
 * headless runner, shown in an `hc` terminal named `upkeep-<session>`, which
 * runs the config's `runners.herdr.attach` command with `{session}` and
 * `{directory}` replaced. Herdr is available only when `hc` is on `PATH`, the
 * config's `tools` (when it sets any) include `hc`, and the attach command is
 * set. `hc` allows 1 to 32 of `a-z 0-9 - _` in a name,
 * so the session's id is lowercased and cut to fit; it is still the one name
 * for the one session, which is how a stop finds the terminal again.
 */
import {
  Config,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Schema,
} from "effect";
import * as Git from "../../checkouts/Git.ts";
import { WorkerConfig } from "../../runtime/Config.ts";

export class TerminalFailed extends Schema.TaggedError<TerminalFailed>()(
  "TerminalFailed",
  { message: Schema.String },
) {}

export const RunnersConfig = Schema.Struct({
  herdr: Schema.optionalKey(
    Schema.Struct({
      attach: Schema.optionalKey(
        Schema.Union([
          Schema.NonEmptyString,
          Schema.NonEmptyArray(Schema.NonEmptyString),
        ]),
      ),
    }),
  ),
});

export const prefix = "upkeep-";

const maxName = 32;

/** The terminal's name for a session. */
export const terminalName = (session: string) =>
  `${prefix}${session.toLowerCase().replaceAll(/[^a-z0-9_-]/g, "-")}`.slice(
    0,
    maxName,
  );

/** The attach command as an argument list, `{session}` and `{directory}` replaced in each part. */
export const attachArgs = (
  attach: string | ReadonlyArray<string>,
  session: string,
  directory: string,
): ReadonlyArray<string> =>
  (Predicate.isString(attach) ? attach.trim().split(/\s+/) : attach).map(
    (part) =>
      part
        .replaceAll("{session}", session)
        .replaceAll("{directory}", directory),
  );

export interface Terminals {
  readonly available: Effect.Effect<boolean>;
  readonly open: (
    session: string,
    directory: string,
  ) => Effect.Effect<void, TerminalFailed>;
  /** A terminal already gone is fine. */
  readonly close: (session: string) => Effect.Effect<void>;
}

const onPath = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const paths = yield* Config.String("PATH").pipe(Config.withDefault(""));

    return yield* Effect.findFirst(
      paths.split(":").filter((dir) => dir !== ""),
      (dir) =>
        fs.exists(path.join(dir, name)).pipe(Effect.orElseSucceed(() => false)),
    ).pipe(Effect.map(Option.isSome));
  }).pipe(Effect.orElseSucceed(() => false));

export const make = (attach: string | ReadonlyArray<string> | undefined) =>
  Effect.gen(function* () {
    const git = yield* Git.make;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* WorkerConfig;

    // A worker whose `tools` leave out `hc` never advertises Herdr, whatever
    // is on `PATH`.
    const allowed =
      Option.isNone(config.tools) || config.tools.value.includes("hc");

    const found = onPath("hc").pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

    return {
      available:
        attach === undefined || !allowed ? Effect.succeed(false) : found,
      open: (session, directory) =>
        Effect.gen(function* () {
          if (attach === undefined)
            return yield* new TerminalFailed({
              message: "runners.herdr.attach isn't set",
            });

          const out = yield* git
            .exec("hc", [
              "run",
              "--bg",
              "--no-parent",
              "--no-notify",
              "--json",
              "--cwd",
              directory,
              "--name",
              terminalName(session),
              "--",
              ...attachArgs(attach, session, directory),
            ])
            .pipe(
              Effect.mapError(
                (error) => new TerminalFailed({ message: error.message }),
              ),
            );

          if (out.exitCode !== 0)
            return yield* new TerminalFailed({
              message: `hc run failed: ${(out.stderr.trim() || out.stdout.trim()).slice(-300)}`,
            });
        }),
      close: (session) =>
        git
          .exec("hc", ["kill", terminalName(session), "--json"])
          .pipe(
            Effect.andThen(
              git.exec("hc", ["rm", terminalName(session), "--json"]),
            ),
            Effect.ignore,
          ),
    } satisfies Terminals;
  });
