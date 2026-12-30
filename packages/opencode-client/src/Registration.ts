/**
 * OpenCode's service registration: `opencode/service.json` under the XDG
 * state directory, where its background service says where it listens and
 * with what password. Its `id` and `pid` are new each time the service
 * starts, even at the same address, so it is read again whenever a call
 * can't reach the service.
 */
import { Config, Context, Effect, FileSystem, Path, Schema } from "effect";
import { OpenCodeUnavailable } from "./Errors.ts";

export const Registration = Schema.Struct({
  url: Schema.String,
  password: Schema.String,
  id: Schema.optionalKey(Schema.String),
  pid: Schema.optionalKey(Schema.Int),
});

export interface Registration extends Schema.Schema.Type<typeof Registration> {}

const decodeText = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Registration),
);

/** A registration from the file's text, or why it can't be used. */
export const decode = (text: string) =>
  decodeText(text).pipe(
    Effect.mapError(
      (error) =>
        new OpenCodeUnavailable({
          message: `OpenCode's service registration can't be read: ${error.message}`,
        }),
    ),
  );

/** The address to call: a service listening on every address is called on this machine's own. */
export const baseOf = (registration: Registration) =>
  Effect.try({
    try: () => {
      const url = new URL(registration.url);

      if (url.hostname === "0.0.0.0" || url.hostname === "[::]")
        url.hostname = "127.0.0.1";

      return url.href.replace(/\/$/, "");
    },
    catch: () =>
      new OpenCodeUnavailable({
        message: `OpenCode's service registration has an invalid address: ${registration.url}`,
      }),
  });

/** The registration in a service's file, read now; `missing` when there's none. */
export const readFrom = (
  file: string,
  missing = "OpenCode's service isn't running here",
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const text = yield* fs
      .readFileString(file)
      .pipe(
        Effect.catch((error) =>
          Effect.fail(
            new OpenCodeUnavailable({ message: missing, cause: error }),
          ),
        ),
      );

    return yield* decode(text);
  });

/** The registration as the service wrote it, read now. */
export const read = Effect.gen(function* () {
  const path = yield* Path.Path;
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""));

  const stateHome = yield* Config.String("XDG_STATE_HOME").pipe(
    Config.withDefault(path.join(home, ".local", "state")),
  );

  return yield* readFrom(path.join(stateHome, "opencode", "service.json"));
}).pipe(
  Effect.catchTag("ConfigError", (error) =>
    Effect.fail(new OpenCodeUnavailable({ message: error.message })),
  ),
);

/** What a client reads its service's registration with: `read`, unless given another. */
export const Source = Context.Reference<typeof read>(
  "@upkeep/opencode-client/Registration/Source",
  { defaultValue: () => read },
);
