/**
 * What an agent run leaves on this machine for the attempt that follows a
 * hand-back (the worker restarting with the run in hand): where its workspace
 * is and which session each of its conversations is in, kept in a file per
 * request under the XDG cache, keyed by the request's key. The run's next
 * attempt reads it and carries on in that workspace and those sessions
 * instead of starting new ones; a run that ends any other way drops it.
 * Files nothing took back, such as those of a worker that was killed, go
 * after a week.
 */
import { SessionId } from "@upkeep/api/ids";
import {
  Clock,
  Config,
  Duration,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
} from "effect";
import { sha16 } from "../runners/Headless.ts";

const Remembered = Schema.Struct({
  session: SessionId,
  /** When the conversation started, in epoch milliseconds, so its time-box carries on rather than starting again. */
  at: Schema.Finite,
});

export interface Remembered extends Schema.Schema.Type<typeof Remembered> {}

const Stored = Schema.Struct({
  workspace: Schema.Struct({
    kind: Schema.Literals(["checkout", "scratch"]),
    path: Schema.NonEmptyString,
  }),
  /** Each conversation's session, by the conversation's key. */
  sessions: Schema.Record(Schema.String, Remembered),
});

export interface Stored extends Schema.Schema.Type<typeof Stored> {}

const storedJson = Schema.fromJsonString(Stored);

const keptFor = Duration.days(7);

const cacheDirectory = Config.String("XDG_CACHE_HOME").pipe(
  Config.orElse(() =>
    Config.String("HOME").pipe(Config.map((home) => `${home}/.cache`)),
  ),
);

/** One request's record: what an earlier attempt left, and what this one adds. */
export interface Ledger {
  /** The session an earlier attempt left running for this conversation. */
  readonly earlier: (key: string) => Option.Option<Remembered>;
  /** Records the conversation's session as soon as it exists. */
  readonly remember: (key: string, session: SessionId) => Effect.Effect<void>;
  /** The conversation's session has ended, so a later attempt must not look for it. */
  readonly forget: (key: string) => Effect.Effect<void>;
}

export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const directory = Effect.gen(function* () {
    const cache = yield* cacheDirectory;

    return path.join(cache, "upkeep", "handoffs");
  }).pipe(Effect.orDie);

  const fileOf = Effect.fnUntraced(function* (key: string) {
    return path.join(yield* directory, `${yield* sha16(key)}.json`);
  });

  /** What an earlier attempt left for the request, nothing when it left none or the file can't be read. */
  const load = Effect.fnUntraced(function* (key: string) {
    const text = yield* fs
      .readFileString(yield* fileOf(key))
      .pipe(Effect.option);

    if (Option.isNone(text)) return Option.none<Stored>();

    return yield* Schema.decodeUnknownEffect(storedJson)(text.value).pipe(
      Effect.option,
    );
  });

  /** Files a week old or more, best effort: nothing took them back. */
  const prune = Effect.fnUntraced(function* () {
    const root = yield* directory;
    const now = yield* Clock.currentTimeMillis;

    for (const name of yield* fs.readDirectory(root)) {
      const file = path.join(root, name);
      const info = yield* fs.stat(file);

      if (
        Option.isSome(info.mtime) &&
        now - info.mtime.value.getTime() > Duration.toMillis(keptFor)
      )
        yield* fs.remove(file, { force: true });
    }
  });

  const write = Effect.fnUntraced(function* (key: string, stored: Stored) {
    const file = yield* fileOf(key);

    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, Schema.encodeSync(storedJson)(stored));
  });

  const drop = Effect.fnUntraced(function* (key: string) {
    yield* fs.remove(yield* fileOf(key), { force: true });
  });

  /**
   * The record for a request in `workspace`, kept as the request goes. A
   * failure to write or read a file is logged and never the run's.
   */
  const ledger = Effect.fnUntraced(function* (
    key: string,
    workspace: Stored["workspace"],
    earlier: Option.Option<Stored>,
  ) {
    const sessions = new Map<string, Remembered>(
      Option.match(earlier, {
        onNone: () => [],
        onSome: (each) => Object.entries(each.sessions),
      }),
    );

    const save = Effect.suspend(() =>
      write(key, {
        workspace,
        sessions: Object.fromEntries(sessions),
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Couldn't keep a record of an agent run", cause),
      ),
    );

    yield* save;
    yield* prune().pipe(Effect.ignore);

    return {
      earlier: (conversation) =>
        Option.fromUndefinedOr(sessions.get(conversation)),
      remember: (conversation, session) =>
        Effect.gen(function* () {
          sessions.set(conversation, {
            session,
            at: yield* Clock.currentTimeMillis,
          });

          yield* save;
        }),
      forget: (conversation) =>
        Effect.suspend(() => {
          sessions.delete(conversation);

          return save;
        }),
    } satisfies Ledger;
  });

  return {
    load: (key: string) =>
      load(key).pipe(
        Effect.catchCause(() => Effect.succeed(Option.none<Stored>())),
      ),
    ledger,
    drop: (key: string) => drop(key).pipe(Effect.ignore),
  };
});
