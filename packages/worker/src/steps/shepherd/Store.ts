/**
 * `ShepherdStore`: a thin client over the GitHub service's Shepherd
 * operations, which hold the records (S12) so any machine can run a pass. It
 * decodes `seen`, what Shepherd last saw on a pull request and which events
 * a fix has taken up, and writes it back whole, since an update replaces it.
 * It also reads the step's section of the worker's config: who counts as
 * trusted besides people with write access and each repository's setting.
 */
import {
  type ShepherdEnded,
  type ShepherdEvent,
  type ShepherdHours,
  type ShepherdPr,
  type ShepherdSetting,
  ShepherdSetting as ShepherdSettingSchema,
} from "@upkeep/api/github/Schema";
import { Service as GitHubRecords } from "@upkeep/api/github/Service";
import { HeldId, RepoSlug, Sha } from "@upkeep/api/ids";
import { Effect, Option, Schema } from "effect";

export const sectionKey = "shepherd";

/** The step's section of the worker's config. */
export const ShepherdConfig = Schema.Struct({
  /** Logins besides write-access people and Copilot whose comments Shepherd acts on. */
  trusted: Schema.Array(Schema.NonEmptyString).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  /** A repository's setting, where a pull request has none of its own. */
  settings: Schema.Record(RepoSlug, ShepherdSettingSchema).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
  /**
   * No longer read: a pull request with no hours of its own waits for work
   * time wherever it is. Kept so a config that names them still reads.
   */
  workRepos: Schema.Array(RepoSlug).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  /** The command a fix has to pass in a repository, where its mise `check` task isn't it. */
  checks: Schema.Record(RepoSlug, Schema.NonEmptyString).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
});

export interface ShepherdConfig extends Schema.Schema.Type<
  typeof ShepherdConfig
> {}

/** A fix held for him: where its commits are, to push or send back on his answer. */
export const HeldFix = Schema.Struct({
  held: HeldId,
  /** The kept worktree its commits live in. */
  worktree: Schema.NonEmptyString,
  /** The fix's tip in it. */
  commit: Sha,
  /** The pull request's branch. */
  branch: Schema.NonEmptyString,
  /** The commit the pull request's branch was at when the fix started. */
  from: Sha,
  /** The outcome the held fix would have landed as. */
  outcome: Schema.Literals(["ask", "follow-up"]),
  /** The keys of the events it took up. */
  events: Schema.Array(Schema.NonEmptyString),
  /** The items the agent was given, and what it said to do about them on GitHub once the fix lands. */
  items: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        key: Schema.String,
        title: Schema.String,
        author: Schema.NullOr(Schema.String),
        by: Schema.optionalKey(Schema.String),
        quote: Schema.optionalKey(Schema.String),
        url: Schema.optionalKey(Schema.String),
        path: Schema.optionalKey(Schema.String),
        line: Schema.optionalKey(Schema.Int),
      }),
    ),
  ),
  /** The files that were uncommitted in the worktree when it was held. */
  uncommitted: Schema.optionalKey(Schema.Array(Schema.String)),
  talk: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        key: Schema.String,
        action: Schema.Literals(["resolve", "reply", "tell"]),
        text: Schema.NullOr(Schema.String),
      }),
    ),
  ),
});

export interface HeldFix extends Schema.Schema.Type<typeof HeldFix> {}

/** What Shepherd last saw on a pull request and what a fix took up. */
export const Seen = Schema.Struct({
  /** Where the pull request stood at the last full read, as `markOf` says. */
  mark: Schema.optionalKey(Schema.String),
  /** The keys of the events a fix has taken up. */
  takenUp: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  held: Schema.optionalKey(HeldFix),
  /** The keys of the events taken up but still the user's: dropped, not pushed, or no line of the agent's answers them. */
  left: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** What has been said in Inbox threads, so a fix run again says it once. */
  told: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** When it was last read or fixed, in epoch milliseconds, for releasing idle worktrees. */
  at: Schema.optionalKey(Schema.Number),
  /** When a stopped pull request was last read to see whether it has ended, in epoch milliseconds; a failed read counts. */
  checked: Schema.optionalKey(Schema.Number),
});

export interface Seen extends Schema.Schema.Type<typeof Seen> {}

/** `seen` as it was, with the mark of the last read and when it was made. */
export const marked = (seen: Seen, mark: string, at: number): Seen =>
  Object.assign({}, seen, { mark, at });

const decodeSeen = Schema.decodeUnknownOption(Seen);

/** A pull request's record with its `seen` decoded and its setting and hours settled. */
export interface Tracked {
  readonly record: ShepherdPr;
  readonly seen: Seen;
  readonly setting: ShepherdSetting;
  readonly hours: ShepherdHours;
}

export const seenOf = (record: ShepherdPr): Seen =>
  Option.getOrElse(decodeSeen(record.seen), (): Seen => ({}));

/** The setting a pull request is under: its own, else its repository's, else `standard`. */
export const settingOf = (
  record: ShepherdPr,
  config: ShepherdConfig,
): ShepherdSetting =>
  record.setting ?? config.settings[record.repo] ?? "standard";

/** The hours a pull request is read in: its own, else work time only. */
export const hoursOf = (record: ShepherdPr): ShepherdHours =>
  record.hours ?? "work";

export const track = (record: ShepherdPr, config: ShepherdConfig): Tracked => ({
  record,
  seen: seenOf(record),
  setting: settingOf(record, config),
  hours: hoursOf(record),
});

/** The step's store: its records are the GitHub service's, so any machine can run a pass. */
export const make = (config: ShepherdConfig) =>
  Effect.gen(function* () {
    const records = yield* GitHubRecords;

    const list = Effect.fn("ShepherdStore.list")(function* (
      filter: { readonly repo?: RepoSlug } = {},
    ) {
      const all = yield* records.shepherdList({
        ...(filter.repo !== undefined && { repo: filter.repo }),
      });

      return all.map((record) => track(record, config));
    });

    /** One pull request's record, or none when Shepherd isn't looking after it. */
    const find = Effect.fn("ShepherdStore.find")(function* (
      repo: RepoSlug,
      number: number,
    ) {
      const all = yield* records.shepherdList({ repo });
      const record = all.find((each) => each.number === number);

      return record === undefined ? undefined : track(record, config);
    });

    const update = Effect.fn("ShepherdStore.update")(function* (
      tracked: Tracked,
      patch: {
        readonly state?: ShepherdPr["state"];
        readonly stopped?: string;
        readonly seen?: Seen;
      },
    ) {
      const seen = patch.seen === undefined ? undefined : patch.seen;

      const updated = yield* records
        .shepherdUpdate({
          repo: tracked.record.repo,
          number: tracked.record.number,
          ...(patch.state !== undefined && { state: patch.state }),
          ...(patch.stopped !== undefined && { stopped: patch.stopped }),
          ...(seen !== undefined && { seen: Schema.encodeSync(Seen)(seen) }),
        })
        .pipe(
          Effect.catchTag("NotShepherded", () =>
            Effect.succeed(tracked.record),
          ),
        );

      return track(updated, config);
    });

    /** Drops a pull request that has merged or closed from Shepherd's list; the server says so in the Log. */
    const remove = Effect.fn("ShepherdStore.remove")(function* (
      tracked: Tracked,
      ended: ShepherdEnded,
    ) {
      yield* records.shepherdRemove({
        repo: tracked.record.repo,
        number: tracked.record.number,
        ended,
      });
    });

    const events = Effect.fn("ShepherdStore.events")(function* (
      repo: RepoSlug,
      number: number,
    ) {
      return yield* records.shepherdEvents({ repo, number, limit: 200 });
    });

    /** Remember the mark of the last read, on the record as it is now, so what a fix took up since isn't lost. */
    const mark = Effect.fn("ShepherdStore.mark")(function* (
      tracked: Tracked,
      read: string,
      at: number,
    ) {
      const latest =
        (yield* find(tracked.record.repo, tracked.record.number)) ?? tracked;

      return yield* update(latest, { seen: marked(latest.seen, read, at) });
    });

    return {
      list,
      find,
      update,
      remove,
      mark,
      events,
      record: records.shepherdRecord,
    };
  });

export type ShepherdStore = Effect.Success<ReturnType<typeof make>>;

/** The trusted, noticed events of a pull request a fix hasn't taken up, oldest first. */
export const waiting = (
  events: ReadonlyArray<ShepherdEvent>,
  seen: Seen,
): ReadonlyArray<ShepherdEvent> => {
  const taken = new Set(seen.takenUp ?? []);

  return events
    .filter(
      (event) =>
        event.kind === "noticed" &&
        event.trusted === true &&
        !taken.has(event.key),
    )
    .toReversed();
};
