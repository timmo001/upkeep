/**
 * What a machine may set about its checkouts, under `checkouts` in the
 * worker's config, and the defaults a missing field gets. A machine can point
 * `worktrees` at Herdr's worktree folder so agents' worktrees sit beside its
 * own; tests point `remote` at bare repositories on `file://`.
 */
import { Config, Effect, Path, Schema } from "effect";

export const CheckoutsConfig = Schema.Struct({
  /** Where each repository's one bare clone lives. */
  mirrors: Schema.optionalKey(Schema.NonEmptyString),
  /** Where worktrees are made. */
  worktrees: Schema.optionalKey(Schema.NonEmptyString),
  /** A repository's remote, with `{repo}` replaced by `owner/name`. */
  remote: Schema.optionalKey(Schema.NonEmptyString),
  /** Who commits, else git's own identity. */
  author: Schema.optionalKey(
    Schema.Struct({
      name: Schema.NonEmptyString,
      email: Schema.NonEmptyString,
    }),
  ),
});

export interface CheckoutsConfig extends Schema.Schema.Type<
  typeof CheckoutsConfig
> {}

/** A config with every default filled in. */
export interface Resolved {
  readonly mirrors: string;
  readonly worktrees: string;
  readonly remote: string;
  readonly author: CheckoutsConfig["author"];
}

export const defaultRemote = "https://github.com/{repo}.git";

const cacheDirectory = Config.String("XDG_CACHE_HOME").pipe(
  Config.orElse(() =>
    Config.String("HOME").pipe(Config.map((home) => `${home}/.cache`)),
  ),
);

/** Where Upkeep makes folders for sessions with none of their own. */
export const scratchRoot = Effect.gen(function* () {
  const path = yield* Path.Path;

  return path.join(yield* cacheDirectory, "upkeep", "scratch");
});

export const resolve = Effect.fnUntraced(function* (config: CheckoutsConfig) {
  const path = yield* Path.Path;

  if (config.mirrors !== undefined && config.worktrees !== undefined)
    return {
      mirrors: config.mirrors,
      worktrees: config.worktrees,
      remote: config.remote ?? defaultRemote,
      author: config.author,
    } satisfies Resolved;

  const cache = yield* cacheDirectory;

  return {
    mirrors: config.mirrors ?? path.join(cache, "upkeep", "git"),
    worktrees: config.worktrees ?? path.join(cache, "upkeep", "worktrees"),
    remote: config.remote ?? defaultRemote,
    author: config.author,
  } satisfies Resolved;
});
