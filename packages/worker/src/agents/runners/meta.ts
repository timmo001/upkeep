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

const decodeRunsMark = Schema.decodeUnknownOption(
  Schema.Struct({
    upkeep: Schema.Struct({ server: Schema.Literal("runs") }),
  }),
);

/**
 * Whether a session was started on the runs server. A subagent's copied
 * metadata counts: it runs where its parent does.
 */
export const onRunsServer = (metadata: Schema.Json | null | undefined) =>
  Option.isSome(decodeRunsMark(metadata));

/** The metadata with the runs server's mark, every other key as it was. */
export const onRuns = (metadata: Schema.Json): Schema.JsonObject => {
  const all = Option.getOrElse(decodeRecord(metadata), emptyRecord);
  const upkeep = Option.getOrElse(decodeRecord(all.upkeep), emptyRecord);

  return { ...all, upkeep: { ...upkeep, server: "runs" } };
};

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
    ...(spec.run !== undefined && { run: spec.run }),
    ...(spec.work !== undefined && { work: spec.work }),
    ...(spec.parent !== undefined && { parent: spec.parent }),
    ...(spec.coordinator !== undefined && { coordinator: spec.coordinator }),
  },
});

const decodeRecord = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Json),
);

const emptyRecord = (): Readonly<Record<string, Schema.Json>> => ({});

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
