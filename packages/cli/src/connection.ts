/**
 * Where this machine keeps the server it's paired with and its token:
 * `upkeep/client.json` under `XDG_CONFIG_HOME` or `~/.config`, written by
 * `upkeep pair` with mode 0600. `UPKEEP_SERVER` and `UPKEEP_TOKEN` override
 * it, so a script or a session needs no file; `UPKEEP_PLUGIN_TOKEN` stands in
 * for the token when `UPKEEP_TOKEN` isn't set.
 */
import { MachineId } from "@upkeep/api/ids";
import { TokenScope } from "@upkeep/api/infra/Schema";
import { toolCallEnv } from "@upkeep/api/protocol";
import {
  Config,
  Effect,
  FileSystem,
  Option,
  Path,
  Redacted,
  Schema,
} from "effect";
import type { Connection } from "./client.ts";

export class NotPaired extends Schema.TaggedError<NotPaired>()("NotPaired", {
  message: Schema.String,
}) {}

export const ClientFile = Schema.Struct({
  server: Schema.NonEmptyString,
  token: Schema.RedactedFromValue(Schema.NonEmptyString),
  scope: TokenScope,
  machine: Schema.optionalKey(MachineId),
});

export type ClientFile = typeof ClientFile.Type;

const decodeFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ClientFile),
);

const encodeFile = Schema.encodeEffect(Schema.fromJsonString(ClientFile));

/** `upkeep/client.json`, under `XDG_CONFIG_HOME` (when set and not empty) or `~/.config`. */
export const clientPath = Effect.gen(function* () {
  const path = yield* Path.Path;

  const xdg = Option.filter(
    yield* Config.option(Config.String("XDG_CONFIG_HOME")),
    (value) => value !== "",
  );

  if (Option.isSome(xdg)) return path.join(xdg.value, "upkeep", "client.json");

  return path.join(
    yield* Config.String("HOME"),
    ".config",
    "upkeep",
    "client.json",
  );
}).pipe(Effect.orDie);

/** The saved pairing, or none when there's no file. */
export const loadFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* clientPath;

  if (!(yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false))))
    return Option.none<ClientFile>();

  const text = yield* fs.readFileString(path).pipe(Effect.orDie);

  return Option.some(
    yield* decodeFile(text).pipe(
      Effect.mapError(
        (error) =>
          new NotPaired({
            message: `${path} isn't a pairing: ${error.message.split("\n")[0]}`,
          }),
      ),
    ),
  );
});

export const saveFile = Effect.fn("connection.saveFile")(function* (
  file: ClientFile,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const where = yield* clientPath;

  yield* fs.makeDirectory(path.dirname(where), { recursive: true });
  yield* fs.writeFileString(where, yield* encodeFile(file), { mode: 0o600 });

  // The mode above applies only to a file it creates; an older one keeps its own
  yield* fs.chmod(where, 0o600);

  return where;
}, Effect.orDie);

const tokenFrom = (name: string) =>
  Config.option(Config.Redacted(name)).pipe(
    Effect.map(Option.filter((value) => Redacted.value(value) !== "")),
  );

/**
 * The server and token to call with: the environment (`UPKEEP_TOKEN`, else
 * the plugin's `UPKEEP_PLUGIN_TOKEN`, which is how a session's shell calls as
 * the plugin does), else the saved pairing.
 */
export const load = Effect.gen(function* () {
  const server = Option.filter(
    yield* Config.option(Config.String("UPKEEP_SERVER")),
    (value) => value !== "",
  );

  const given = yield* tokenFrom("UPKEEP_TOKEN");

  const token = Option.isSome(given)
    ? given
    : yield* tokenFrom("UPKEEP_PLUGIN_TOKEN");

  const marked = Option.exists(
    yield* Config.option(Config.String(toolCallEnv)),
    (value) => value !== "",
  );

  const mark = marked ? { tool: true } : undefined;

  // Both given: there's no file to read, and no HOME needed to find it
  if (Option.isSome(server) && Option.isSome(token))
    return {
      server: server.value,
      token: token.value,
      ...mark,
    } satisfies Connection;

  const saved = yield* loadFile;

  const chosenServer = Option.isSome(server)
    ? server.value
    : Option.map(saved, (file) => file.server).pipe(Option.getOrUndefined);

  const chosenToken = Option.isSome(token)
    ? token.value
    : Option.map(saved, (file) => file.token).pipe(Option.getOrUndefined);

  if (chosenServer === undefined || chosenToken === undefined)
    return yield* new NotPaired({
      message:
        "This machine isn't paired: run `upkeep pair <code> --server <url>`, or set UPKEEP_SERVER and UPKEEP_TOKEN",
    });

  return {
    server: chosenServer,
    token: chosenToken,
    ...mark,
  } satisfies Connection;
}).pipe(Effect.catchTag("ConfigError", Effect.die));
