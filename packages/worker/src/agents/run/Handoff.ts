/**
 * What an agent run leaves on this machine for its next attempt, after a
 * hand-back (the worker restarting with the run in hand) or a failure: where
 * its workspace is and which session each of its conversations is in, kept in
 * a file per run and request under the XDG cache. The run's next attempt
 * reads it and carries on in that workspace, and in the sessions a hand-back
 * left running; a success or a cancel drops it. Files nothing took back, such
 * as those of a run's last attempt, go after a week, a scratch folder with
 * them (a checkout has its own week).
 */
import { RepoSlug, type RunId, SessionId, Sha } from "@upkeep/api/ids";
import { Finding, StepOutcome } from "@upkeep/api/steps";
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
import { Question } from "./Output.ts";

const Remembered = Schema.Struct({
  session: SessionId,
  /** When the conversation started, in epoch milliseconds, moved on by the time its time-box doesn't count, so the box carries on rather than starting again. */
  at: Schema.Finite,
});

export interface Remembered extends Schema.Schema.Type<typeof Remembered> {}

/** What a review of pushed commits raised. */
const Reviewed = Schema.Struct({
  findings: Schema.Array(Finding),
  question: Schema.optionalKey(Question),
});

/** What a change has done that a later attempt of its run must not do again. */
const Progress = Schema.Struct({
  /** A failed check has gone back to the builder. */
  checkSentBack: Schema.optionalKey(Schema.Boolean),
  /** The change is pushed, and what's left is its review. */
  pushed: Schema.optionalKey(
    Schema.Struct({
      repo: RepoSlug,
      branch: Schema.NonEmptyString,
      sha: Sha,
      /** What the builder said it did. */
      summary: Schema.String,
      /** What's different for the people who use it, when they'll notice. */
      noticeable: Schema.optionalKey(Schema.String),
    }),
  ),
  /** The builder's turn behind the push, for a later attempt to carry on from. */
  built: Schema.optionalKey(
    Schema.Struct({
      session: SessionId,
      text: Schema.String,
      outcome: StepOutcome,
    }),
  ),
  /** What the review of the push raised. */
  review: Schema.optionalKey(Reviewed),
  /** The review's points have gone back to the builder. */
  pointsSentBack: Schema.optionalKey(Schema.Boolean),
  /** The fix, once it's pushed. */
  fixed: Schema.optionalKey(
    Schema.Struct({
      sha: Sha,
      summary: Schema.String,
      /** What the builder said it left, and why. */
      left: Schema.optionalKey(Schema.String),
      noticeable: Schema.optionalKey(Schema.String),
    }),
  ),
  /** What the second review, of a large fix, raised. */
  second: Schema.optionalKey(Reviewed),
  /** The coordinator was woken with what's still open. */
  passedOn: Schema.optionalKey(Schema.Boolean),
  /** A change people will notice has been passed on to be shown. */
  shown: Schema.optionalKey(Schema.Boolean),
});

export interface Progress extends Schema.Schema.Type<typeof Progress> {}

const Stored = Schema.Struct({
  workspace: Schema.Struct({
    kind: Schema.Literals(["checkout", "scratch"]),
    path: Schema.NonEmptyString,
  }),
  /** Each conversation's session, by the conversation's key. */
  sessions: Schema.Record(Schema.String, Remembered),
  progress: Schema.optionalKey(Progress),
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
  /** Time the session spent that its time-box doesn't count. */
  readonly excuse: (
    session: SessionId,
    time: Duration.Duration,
  ) => Effect.Effect<void>;
  /** What this attempt and the ones before it have done to the change. */
  readonly progress: () => Progress;
  readonly note: (done: Progress) => Effect.Effect<void>;
}

export const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const directory = Effect.gen(function* () {
    const cache = yield* cacheDirectory;

    return path.join(cache, "upkeep", "handoffs");
  }).pipe(Effect.orDie);

  const named = Effect.fnUntraced(function* (name: string) {
    return path.join(yield* directory, `${yield* sha16(name)}.json`);
  });

  // By run too, as some keys name a thing (a repository, an issue) that a
  // later run asks about again
  const fileOf = (run: RunId, key: string) => named(`${run}\n${key}`);

  const read = (file: string) =>
    fs
      .readFileString(file)
      .pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(storedJson)),
        Effect.option,
      );

  /** What an earlier attempt of the run left for the request, nothing when it left none or the file can't be read. */
  const load = Effect.fnUntraced(function* (run: RunId, key: string) {
    const file = yield* fileOf(run, key);

    // A restart may have left a record named by its key alone, as they once
    // were: the first run to ask for it takes it over
    if (!(yield* fs.exists(file)))
      yield* fs.rename(yield* named(key), file).pipe(Effect.ignore);

    return yield* read(file);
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
      ) {
        const old = yield* read(file);

        // Nothing else removes a scratch folder that was kept for a retry
        if (Option.isSome(old) && old.value.workspace.kind === "scratch")
          yield* fs.remove(old.value.workspace.path, {
            recursive: true,
            force: true,
          });

        yield* fs.remove(file, { force: true });
      }
    }
  });

  const write = Effect.fnUntraced(function* (file: string, stored: Stored) {
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, Schema.encodeSync(storedJson)(stored));
  });

  const drop = Effect.fnUntraced(function* (run: RunId, key: string) {
    yield* fs.remove(yield* fileOf(run, key), { force: true });
  });

  /**
   * The record for a request in `workspace`, kept as the request goes. A
   * failure to write or read a file is logged and never the run's.
   */
  const ledger = Effect.fnUntraced(function* (
    run: RunId,
    key: string,
    workspace: Stored["workspace"],
    earlier: Option.Option<Stored>,
  ) {
    const file = yield* fileOf(run, key);

    const sessions = new Map<string, Remembered>(
      Option.match(earlier, {
        onNone: () => [],
        onSome: (each) => Object.entries(each.sessions),
      }),
    );

    let progress: Progress = Option.match(earlier, {
      onNone: () => ({}),
      onSome: (each) => each.progress ?? {},
    });

    const save = Effect.suspend(() =>
      write(file, {
        workspace,
        sessions: Object.fromEntries(sessions),
        progress,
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
      excuse: (session, time) =>
        Effect.suspend(() => {
          for (const [conversation, remembered] of sessions)
            if (remembered.session === session)
              sessions.set(conversation, {
                session,
                at: remembered.at + Duration.toMillis(time),
              });

          return save;
        }),
      progress: () => progress,
      note: (done) =>
        Effect.suspend(() => {
          progress = { ...progress, ...done };

          return save;
        }),
    } satisfies Ledger;
  });

  return {
    load: (run: RunId, key: string) =>
      load(run, key).pipe(
        Effect.catchCause(() => Effect.succeed(Option.none<Stored>())),
      ),
    ledger,
    drop: (run: RunId, key: string) => drop(run, key).pipe(Effect.ignore),
  };
});
