/**
 * The worker's own configuration: `upkeep/worker.json` under the XDG config
 * directory, or the path `Options.config` names. A missing file means every
 * default; an invalid one fails the layer with `ConfigInvalid`, naming the
 * file and the first thing wrong with it. Steps read their settings through
 * `section`, decoding their part with a schema of their own, so the runtime
 * knows none of them.
 */
import {
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Schema,
} from "effect";
import type { Json } from "@upkeep/api/ids";

export class ConfigInvalid extends Schema.TaggedError<ConfigInvalid>()(
  "ConfigInvalid",
  { path: Schema.String, message: Schema.String },
) {}

const File = Schema.Struct({
  /** The token the CLI's `upkeep worker` passes as `Options.token`, as a plain string in the file. */
  token: Schema.optionalKey(Schema.RedactedFromValue(Schema.NonEmptyString)),
  /** The command `worker.selfUpdate` runs, with `{version}` replaced in each part. */
  selfUpdate: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
  /** Overrides the probe for the tools on `PATH`. */
  tools: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** The step ids this machine takes; empty or absent means every step. */
  steps: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** Read by Checkouts. */
  checkouts: Schema.optionalKey(Schema.Json),
  /** Read by the session runners. */
  runners: Schema.optionalKey(Schema.Json),
  /** Read by the Inbox door. */
  door: Schema.optionalKey(Schema.Json),
  /** The address of this machine's System Bridge, which the dashboard links to. */
  systemBridge: Schema.optionalKey(Schema.NonEmptyString),
  /** A record of step sections, each decoded by the step that owns it. */
  settings: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
});

export type File = typeof File.Type;

const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(File));

export class WorkerConfig extends Context.Service<
  WorkerConfig,
  {
    readonly path: string;
    readonly token: Option.Option<Redacted.Redacted>;
    readonly selfUpdate: Option.Option<ReadonlyArray<string>>;
    readonly tools: Option.Option<ReadonlyArray<string>>;
    readonly systemBridge?: string | undefined;
    /** The step ids this machine takes; empty is every step. */
    readonly steps: ReadonlyArray<string>;
    /**
     * A section decoded with its owner's schema: `checkouts`, `runners` and
     * `door` from the top of the file, any other key from `settings`. An
     * absent section decodes from `{}`, so the schema's own defaults apply.
     */
    readonly section: <S extends Schema.Constraint>(
      key: string,
      schema: S,
    ) => Effect.Effect<S["Type"], ConfigInvalid, S["DecodingServices"]>;
  }
>()("@upkeep/worker/runtime/Config/WorkerConfig") {}

const firstIssue = (message: string) => message.split("\n")[0] ?? message;

const make = (
  path: string,
  file: File,
  token: Option.Option<Redacted.Redacted>,
) => {
  const sections = new Map<string, Json>(Object.entries(file.settings ?? {}));

  for (const [name, value] of Object.entries({
    checkouts: file.checkouts,
    runners: file.runners,
    door: file.door,
  }))
    if (value !== undefined) sections.set(name, value);

  return WorkerConfig.of({
    path,
    token,
    selfUpdate: Option.fromNullishOr(file.selfUpdate),
    tools: Option.fromNullishOr(file.tools),
    systemBridge: file.systemBridge,
    steps: file.steps ?? [],
    section: (key, schema) =>
      Schema.decodeUnknownEffect(schema)(sections.get(key) ?? {}).pipe(
        Effect.mapError(
          (error) =>
            new ConfigInvalid({
              path,
              message: `${key}: ${firstIssue(error.message)}`,
            }),
        ),
      ),
  });
};

export interface Options {
  /** A config file path, instead of `upkeep/worker.json` under the XDG config directory. */
  readonly config?: string | undefined;
  /** The token the CLI passed; the file's own is the fallback. */
  readonly token?: Redacted.Redacted;
}

/** The worker's file: `Options.config`, else `upkeep/worker.json` under `XDG_CONFIG_HOME` or `~/.config`. */
const locate = Effect.fnUntraced(function* (explicit: string | undefined) {
  if (explicit !== undefined) return Option.some(explicit);

  const path = yield* Path.Path;
  const xdg = yield* Config.option(Config.String("XDG_CONFIG_HOME"));
  const home = yield* Config.option(Config.String("HOME"));

  return Option.isSome(xdg)
    ? Option.some(path.join(xdg.value, "upkeep", "worker.json"))
    : Option.map(home, (dir) =>
        path.join(dir, ".config", "upkeep", "worker.json"),
      );
});

export const layer = (options: Options = {}) =>
  Layer.effect(
    WorkerConfig,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;

      const located = yield* locate(options.config).pipe(
        Effect.orElseSucceed(() => Option.none<string>()),
      );

      const path = Option.getOrElse(located, () => "upkeep/worker.json");

      const exists = Option.isSome(located)
        ? yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false))
        : false;

      const file: File = exists
        ? yield* fs.readFileString(path).pipe(
            Effect.flatMap(decodeFile),
            Effect.mapError(
              (error) =>
                new ConfigInvalid({ path, message: firstIssue(error.message) }),
            ),
          )
        : {};

      return make(
        path,
        file,
        Option.orElse(Option.fromNullishOr(options.token), () =>
          Option.fromNullishOr(file.token),
        ),
      );
    }),
  );

/** A configuration made from values, for tests and for a machine with no file. */
export const layerOf = (file: File = {}) =>
  Layer.succeed(
    WorkerConfig,
    make("upkeep/worker.json", file, Option.fromNullishOr(file.token)),
  );
