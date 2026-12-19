/**
 * Where this machine keeps the server it's paired with and its token:
 * `upkeep/client.json` under `XDG_CONFIG_HOME` or `~/.config`, written by
 * `upkeep pair` with mode 0600. `UPKEEP_SERVER` and `UPKEEP_TOKEN` override
 * it, so a script or a session needs no file.
 */
import { MachineId } from "@upkeep/api/ids";
import { TokenScope } from "@upkeep/api/infra/Schema";
import { Config, Effect, FileSystem, Option, Path, Schema } from "effect";
import type { Connection } from "./client.ts";

export class NotPaired extends Schema.TaggedError<NotPaired>()("NotPaired", {
  message: Schema.String,
}) {}

export const ClientFile = Schema.Struct({
  server: Schema.NonEmptyString,
  token: Schema.Redacted(Schema.NonEmptyString),
  scope: TokenScope,
  machine: Schema.optionalKey(MachineId),
});

export type ClientFile = typeof ClientFile.Type;

const decodeFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ClientFile),
);

const encodeFile = Schema.encodeEffect(Schema.fromJsonString(ClientFile));

/** `upkeep/client.json`, under `XDG_CONFIG_HOME` or `~/.config`. */
export const clientPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  const xdg = yield* Config.option(Config.String("XDG_CONFIG_HOME"));
  const home = yield* Config.String("HOME");

  return Option.isSome(xdg)
    ? path.join(xdg.value, "upkeep", "client.json")
    : path.join(home, ".config", "upkeep", "client.json");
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

  return where;
}, Effect.orDie);

/** The server and token to call with: the environment, else the saved pairing. */
export const load = Effect.gen(function* () {
  const server = yield* Config.option(Config.String("UPKEEP_SERVER"));
  const token = yield* Config.option(Config.Redacted("UPKEEP_TOKEN"));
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

  return { server: chosenServer, token: chosenToken } satisfies Connection;
}).pipe(Effect.catchTag("ConfigError", Effect.die));
