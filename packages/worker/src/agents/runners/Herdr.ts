/**
 * The Herdr runner's terminal: the OpenCode session it shares with the
 * headless runner, shown in an `hc` terminal named `upkeep-<session>`, which
 * runs the config's `runners.herdr.attach` command with `{session}` and
 * `{directory}` replaced. Herdr is available only when `hc` is on `PATH`, the
 * config's `tools` (when it sets any) include `hc`, and the attach command is
 * set. `hc` allows 1 to 32 of `a-z 0-9 - _` in a name,
 * so the session's id is lowercased and cut to fit; it is still the one name
 * for the one session, which is how a stop finds the terminal again. Bringing a
 * session to the front is `herdr-app`'s, in `focus`, with `hc` finding its
 * terminal (`focus.ts` holds the pure parts).
 */
import {
  Config,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Result,
  Schema,
} from "effect";
import * as Git from "../../checkouts/Git.ts";
import { WorkerConfig } from "../../runtime/Config.ts";
import {
  focusArgs,
  hcMachineFor,
  isOn,
  newSpaceArgs,
  outcomeOf,
  terminalOf,
} from "./focus.ts";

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
  /** A second OpenCode server, where the agents that automations' runs start go. */
  runsServer: Schema.optionalKey(
    Schema.Struct({ registration: Schema.NonEmptyString }),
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
  /**
   * Brings the session to the front in this machine's Herdr window, through
   * `herdr-app`: its terminal when it has a live one, else the opencode
   * terminal already holding it, else a new space running the attach command.
   * A session on another machine is reached through hc's name for it.
   */
  readonly focus: (input: {
    readonly session: string;
    readonly machine: string;
    readonly localMachine: string;
    readonly runner: "headless" | "herdr";
    readonly directory: string;
    readonly title: string;
  }) => Effect.Effect<{ readonly opened: boolean }, TerminalFailed>;
}

/** The command a new space runs when the config's `runners.herdr.attach` isn't set. */
export const defaultAttach = ["opencode2", "--session", "{session}"] as const;

const HcMachines = Schema.Struct({
  machines: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      host: Schema.optionalKey(Schema.NullOr(Schema.String)),
      target: Schema.optionalKey(Schema.NullOr(Schema.String)),
      state: Schema.String,
      why: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
});

const HcTerminalEntry = Schema.Struct({
  address: Schema.String,
  agent: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: Schema.optionalKey(Schema.String),
  records: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

const HcTerminals = Schema.Struct({ terminals: Schema.Array(HcTerminalEntry) });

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

    /** A command to its end, its output read; failing as `TerminalFailed` when it can't run or takes too long. */
    const cli = (command: string, args: ReadonlyArray<string>) =>
      git.exec(command, args).pipe(
        Effect.timeout("15 seconds"),
        Effect.mapError(
          (error) =>
            new TerminalFailed({
              message: `Couldn't run ${command}: ${error.message}`,
            }),
        ),
      );

    const run = (command: string, args: ReadonlyArray<string>) =>
      cli(command, args).pipe(
        Effect.flatMap((out) =>
          out.exitCode === 0
            ? Effect.succeed(out.stdout)
            : Effect.fail(
                new TerminalFailed({
                  message: `${command} ${args[0] ?? ""} failed: ${(out.stderr.trim() || out.stdout.trim()).slice(-300)}`,
                }),
              ),
        ),
      );

    const readJson =
      <S extends Schema.Decoder<unknown>>(schema: S) =>
      (stdout: string) =>
        Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(stdout).pipe(
          Effect.mapError(
            (error) =>
              new TerminalFailed({
                message: `Unexpected output from hc: ${error.message}`,
              }),
          ),
        );

    /** `herdr-app do ...`, which says its own refusals in the JSON it prints. */
    const appDo = (args: ReadonlyArray<string>) =>
      cli("herdr-app", args).pipe(
        Effect.flatMap((out) => {
          const outcome = outcomeOf(out.stdout);

          return out.exitCode === 0 && outcome.error === undefined
            ? Effect.succeed(outcome)
            : Effect.fail(
                new TerminalFailed({
                  message: `Herdr: ${outcome.error ?? (out.stderr.trim() || out.stdout.trim()).slice(-300)}`,
                }),
              );
        }),
      );

    /** hc's name for one of Upkeep's machines. */
    const hcName = (machine: string) =>
      run("hc", ["machine", "ls", "--json"]).pipe(
        Effect.flatMap(readJson(HcMachines)),
        Effect.flatMap((listed) =>
          Result.match(hcMachineFor(machine, listed.machines), {
            onFailure: (message) =>
              Effect.fail(new TerminalFailed({ message })),
            onSuccess: (each) => Effect.succeed(each.name),
          }),
        ),
      );

    /** The folder a new space starts in: the directory, else its nearest ancestor that exists, else home. */
    const folderFor = Effect.fnUntraced(function* (directory: string) {
      for (
        let current = directory;
        current !== "" && path.isAbsolute(current);
        current = path.dirname(current)
      ) {
        if (yield* fs.exists(current).pipe(Effect.orElseSucceed(() => false)))
          return current;

        if (path.dirname(current) === current) break;
      }

      return yield* Config.String("HOME").pipe(
        Effect.tapError(Effect.logError),
        Effect.mapError(
          () =>
            new TerminalFailed({
              message: "There's no folder to open it in",
            }),
        ),
      );
    });

    const focus: Terminals["focus"] = Effect.fnUntraced(function* (input) {
      const remote =
        input.machine.toLowerCase() !== input.localMachine.toLowerCase();

      const name = remote ? yield* hcName(input.machine) : null;
      const on = name === null ? "" : `${name}/`;

      const toFront = (address: string) =>
        appDo(focusArgs(address)).pipe(Effect.as({ opened: false }));

      const detail = (target: string) =>
        run("hc", ["get", target, "--json"]).pipe(
          Effect.flatMap(readJson(HcTerminalEntry)),
          Effect.map((terminal) => ({
            ...terminal,
            address: terminal.address.startsWith(on)
              ? terminal.address
              : `${on}${terminal.address}`,
          })),
          Effect.option,
        );

      if (input.runner === "herdr") {
        const own = yield* detail(`${on}${terminalName(input.session)}`);

        if (Option.isSome(own) && own.value.state === "live")
          return yield* toFront(own.value.address);
      }

      const listed = yield* run("hc", ["ls", "--json"]).pipe(
        Effect.flatMap(readJson(HcTerminals)),
      );

      // Only OpenCode's own terminals can be running the session
      const details = yield* Effect.forEach(
        listed.terminals.filter(
          (each) => isOn(each, on) && each.agent === "opencode",
        ),
        (each) => detail(each.address),
        { concurrency: 4 },
      );

      const existing = terminalOf(
        details.flatMap((each) => Option.toArray(each)),
        on,
        input.session,
      );

      if (Option.isSome(existing))
        return yield* toFront(existing.value.address);

      const folder = remote
        ? input.directory
        : yield* folderFor(input.directory);

      yield* appDo(
        newSpaceArgs({
          title: input.title === "" ? input.session : input.title,
          folder,
          machine: name,
          argv: attachArgs(
            attach ?? defaultAttach,
            input.session,
            input.directory,
          ),
        }),
      );

      return { opened: true };
    });

    return {
      available:
        attach === undefined || !allowed ? Effect.succeed(false) : found,
      focus,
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
