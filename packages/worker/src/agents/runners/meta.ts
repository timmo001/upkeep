/**
 * Pure: the `upkeep` marking in an OpenCode session's metadata, which is how
 * a session Upkeep started is found again after a restart (the key) and how
 * the relay knows to watch it. The spec's `{ key, role, run?, work?,
 * parent?, coordinator? }`, plus the title, why and runner it was started
 * with, so a restarted worker can say what it was and put a renamed title
 * back. Every field is optional on the way in, since other tools mark their
 * sessions `upkeep` too, such as `{ worker: true }`.
 */
import { CoordinatorId, RunId, SessionId, WorkId } from "@upkeep/api/ids";
import { Role, Runner, type StartSpec } from "@upkeep/api/sessions/Schema";
import { Option, Schema } from "effect";

const Marking = Schema.Struct({
  key: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(Role),
  title: Schema.optionalKey(Schema.String),
  why: Schema.optionalKey(Schema.String),
  runner: Schema.optionalKey(Runner),
  run: Schema.optionalKey(RunId),
  work: Schema.optionalKey(WorkId),
  parent: Schema.optionalKey(SessionId),
  coordinator: Schema.optionalKey(CoordinatorId),
  // On a run's session until its start returns
  unfinished: Schema.optionalKey(Schema.Boolean),
});

export interface Marking extends Schema.Schema.Type<typeof Marking> {}

const Metadata = Schema.Struct({ upkeep: Marking });

const decode = Schema.decodeUnknownOption(Metadata);

/** The marking in a session's metadata, or none when it has none or can't be read. */
export const markingOf = (
  metadata: Schema.Json | null | undefined,
): Option.Option<Marking> =>
  Option.map(decode(metadata), (found) => found.upkeep);

/**
 * The marking a session itself carries. A child (a subagent) gets its
 * parent's metadata copied onto it, key and title included, so it has none of
 * its own.
 */
export const markingOfSession = (info: {
  readonly parentID?: string | null | undefined;
  readonly metadata?: Schema.Json | null | undefined;
}): Option.Option<Marking> =>
  info.parentID === undefined || info.parentID === null
    ? markingOf(info.metadata)
    : Option.none();

/** The marking a new session starts with. */
export const markingFor = (
  key: string,
  spec: StartSpec,
  runner: "headless" | "herdr",
  machineCare = false,
) => ({
  upkeep: {
    key,
    role: spec.role,
    title: spec.title,
    why: spec.why,
    runner,
    ...(machineCare && { machineCare: true }),
    ...(spec.run !== undefined && { run: spec.run, unfinished: true }),
    ...(spec.work !== undefined && { work: spec.work }),
    ...(spec.parent !== undefined && { parent: spec.parent }),
    ...(spec.coordinator !== undefined && { coordinator: spec.coordinator }),
  },
});

/** What a session whose start was given up is left with, so nothing finds it as its own again. */
export const abandonedMetadata = { upkeep: { abandoned: true } };

/** Whether a session is left from a start that never returned. */
export const cutShort = (info: {
  readonly parentID?: string | null | undefined;
  readonly metadata?: Schema.Json | null | undefined;
  readonly time: { readonly archived?: unknown };
}) =>
  info.time.archived === undefined &&
  Option.exists(
    markingOfSession(info),
    (marking) => marking.unfinished === true,
  );

/**
 * Whether a session is from an earlier start of this step of a run. Not by
 * `why`, as some steps put a count in it that can change before the retry.
 */
export const sameStep = (
  info: {
    readonly parentID?: string | null | undefined;
    readonly metadata?: Schema.Json | null | undefined;
    readonly location: { readonly directory: string };
  },
  spec: StartSpec,
) =>
  info.location.directory === spec.directory &&
  Option.exists(
    markingOfSession(info),
    (marking) =>
      marking.run === spec.run &&
      marking.role === spec.role &&
      marking.title === spec.title,
  );

const decodeRecord = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Json),
);

const emptyRecord = (): Readonly<Record<string, Schema.Json>> => ({});

/** The metadata of a session whose start is done, under the key that did it. */
export const finishedStart = (
  metadata: Schema.Json | null | undefined,
  key: string,
): Schema.JsonObject => {
  const all = Option.getOrElse(decodeRecord(metadata), emptyRecord);

  const { unfinished: _, ...upkeep } = Option.getOrElse(
    decodeRecord(all.upkeep),
    emptyRecord,
  );

  return { ...all, upkeep: { ...upkeep, key } };
};

/**
 * The metadata a rename sends so the relay keeps the new title: the session's
 * own metadata with the marking's title changed, every other key and every
 * other marking field as they were. A session whose marking holds a title is
 * the only one the relay puts a title back on, so it's the only one given
 * one; an unmarked session, a plain linked one, or a child (a subagent, which
 * has its parent's metadata copied on) gets none, and `undefined` here means
 * leave `metadata` out, since OpenCode replaces it whole.
 */
export const withTitle = (
  info: {
    readonly parentID?: string | null | undefined;
    readonly metadata?: Schema.Json | null | undefined;
  },
  title: string,
): Schema.JsonObject | undefined => {
  if (
    !Option.exists(
      markingOfSession(info),
      (marking) => marking.title !== undefined,
    )
  )
    return undefined;

  const metadata = decodeRecord(info.metadata);
  const marked = Option.flatMap(metadata, (all) => decodeRecord(all.upkeep));

  return Option.getOrUndefined(
    Option.zipWith(metadata, marked, (all, mark) => ({
      ...all,
      upkeep: { ...mark, title },
    })),
  );
};
