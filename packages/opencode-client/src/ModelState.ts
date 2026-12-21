/**
 * OpenCode's saved model picker state, `opencode/model.json` under the XDG
 * state directory beside the service's registration: the models starred and
 * used lately, and the variant last used with each. Only the worker reads it,
 * on the machine OpenCode runs on, since the file is that machine's; a file
 * that's missing or unreadable is an empty state, never a failure.
 */
import { Config, Effect, FileSystem, Path, Schema } from "effect";

const Entry = Schema.Struct({
  providerID: Schema.String,
  modelID: Schema.String,
});

export const ModelState = Schema.Struct({
  recent: Schema.optionalKey(Schema.Array(Entry)),
  favorite: Schema.optionalKey(Schema.Array(Entry)),
  variant: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

export interface ModelState extends Schema.Schema.Type<typeof ModelState> {}

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelState));

/** The state as the file holds it now, or an empty one. */
export const read: Effect.Effect<
  ModelState,
  never,
  FileSystem.FileSystem | Path.Path
> = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* Config.String("HOME").pipe(Config.withDefault(""));

  const stateHome = yield* Config.String("XDG_STATE_HOME").pipe(
    Config.withDefault(path.join(home, ".local", "state")),
  );

  const text = yield* fs.readFileString(
    path.join(stateHome, "opencode", "model.json"),
  );

  return yield* decode(text);
}).pipe(Effect.orElseSucceed((): ModelState => ({})));
