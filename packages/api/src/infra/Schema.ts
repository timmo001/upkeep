/**
 * Infra's shapes: settings, the model profiles map, access tokens, pairing
 * and backups. The store's schema generation marker lives here too: the
 * baseline writes it, and a restore refuses any store without it, so a
 * legacy store can never be restored into this build.
 */
import { Effect, Schema, SchemaGetter } from "effect";
import { CoordinatorId, Instant, MachineId, RepoSlug } from "../ids.ts";
import { ColourName } from "../marks.ts";
import { LeftLimits, Profile, Role } from "../sessions/Schema.ts";

/** The generation the rebuild's baseline writes. Legacy stores have none. */
export const schemaGeneration = "rebuild-1";

export const Weekday = Schema.Literals([
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
  "sun",
]);

export type Weekday = typeof Weekday.Type;

/** A Home Assistant person entity, so Upkeep can tell whether they're home. */
export const Person = Schema.String.check(
  Schema.isPattern(/^person\.[a-z0-9_]+$/),
);

/** A machine's memory and swap, in percent used. */
const MemoryLimit = Schema.Struct({
  memory: Schema.Finite,
  swap: Schema.Finite,
});

const OwnMemoryLimit = Schema.Struct({
  memory: Schema.optionalKey(Schema.Finite),
  swap: Schema.optionalKey(Schema.Finite),
});

/** One machine's own limits; what's left out comes from the general ones. */
export const MachineLimits = Schema.Struct({
  full: Schema.optionalKey(OwnMemoryLimit),
  stressed: Schema.optionalKey(OwnMemoryLimit),
  processorWaiting: Schema.optionalKey(Schema.Finite),
  opencodeAnswerSeconds: Schema.optionalKey(Schema.Finite),
  /** The full limits while someone is at it. Left out, being in use changes nothing. */
  inUse: Schema.optionalKey(
    Schema.Struct({
      memory: Schema.optionalKey(Schema.Finite),
      processorWaiting: Schema.optionalKey(Schema.Finite),
    }),
  ),
  minFreeDiskGb: Schema.optionalKey(Schema.Finite),
});

export interface MachineLimits extends Schema.Schema.Type<
  typeof MachineLimits
> {}

/**
 * When a machine counts as full or stressed. `processorWaiting` is the percent
 * of the time something waits for the processor, and `opencodeAnswerSeconds`
 * how long OpenCode takes to answer, at which it's full.
 */
export const LoadLimits = Schema.Struct({
  full: MemoryLimit,
  stressed: MemoryLimit,
  /** Left out, `defaultLoadLimits`'. */
  processorWaiting: Schema.optionalKey(Schema.Finite),
  /** Left out, `defaultLoadLimits`'. */
  opencodeAnswerSeconds: Schema.optionalKey(Schema.Finite),
  /** Under this much free disk a machine takes nothing new; 0 is no floor. Left out, `defaultMinFreeDiskGb`. */
  minFreeDiskGb: Schema.optionalKey(Schema.Finite),
  /** What's done with the commands an ended agent leaves running. Left out, `defaultLeftLimits`. */
  leftRunning: Schema.optionalKey(LeftLimits),
  /** The machines with limits of their own. */
  machines: Schema.optionalKey(Schema.Record(MachineId, MachineLimits)),
});

export interface LoadLimits extends Schema.Schema.Type<typeof LoadLimits> {}

const defaultProcessorWaiting = 30;
const defaultOpencodeAnswerSeconds = 1;

export const defaultLeftLimits: LeftLimits = {
  idlePercent: 1,
  idleMinutes: 30,
  endedMinutes: 60,
  busyMinutes: 10,
  killSeconds: 60,
  tellSeconds: 3600,
};

export const defaultLoadLimits: LoadLimits = {
  full: { memory: 75, swap: 55 },
  stressed: { memory: 85, swap: 75 },
  processorWaiting: defaultProcessorWaiting,
  opencodeAnswerSeconds: defaultOpencodeAnswerSeconds,
};

export const defaultMinFreeDiskGb = 25;

/** What `machine` is held to: its own limits over the general ones, with what both leave out filled in. */
export const resolveLoadLimits = (
  limits: LoadLimits = defaultLoadLimits,
  machine?: MachineId,
) => {
  const own = machine === undefined ? undefined : limits.machines?.[machine];
  const full = { ...limits.full, ...own?.full };

  const processorWaiting =
    own?.processorWaiting ?? limits.processorWaiting ?? defaultProcessorWaiting;

  return {
    full,
    stressed: { ...limits.stressed, ...own?.stressed },
    processorWaiting,
    opencodeAnswerSeconds:
      own?.opencodeAnswerSeconds ??
      limits.opencodeAnswerSeconds ??
      defaultOpencodeAnswerSeconds,
    inUse:
      own?.inUse === undefined
        ? undefined
        : {
            memory: own.inUse.memory ?? full.memory,
            processorWaiting: own.inUse.processorWaiting ?? processorWaiting,
          },
    minFreeDiskGb:
      own?.minFreeDiskGb ?? limits.minFreeDiskGb ?? defaultMinFreeDiskGb,
  };
};

/** What's set for one project's mark; what's left out is found or falls back. */
export const ProjectMark = Schema.Struct({
  /** A Material Design Icons name. */
  icon: Schema.optionalKey(Schema.NonEmptyString),
  colour: Schema.optionalKey(ColourName),
  /** An image in the repository's checkout, from its root. */
  logo: Schema.optionalKey(Schema.NonEmptyString),
});

export interface ProjectMark extends Schema.Schema.Type<typeof ProjectMark> {}

/** By repository slug or coordinator id. */
export const Marks = Schema.Record(Schema.NonEmptyString, ProjectMark);

export type Marks = typeof Marks.Type;

/** By repository slug, then GitHub workflow name: the checks that workflow runs whole. */
export const CiChecks = Schema.Record(
  Schema.NonEmptyString,
  Schema.Record(Schema.NonEmptyString, Schema.Array(Schema.NonEmptyString)),
);

export type CiChecks = typeof CiChecks.Type;

/** Settings he can change. Every time and rule is a setting, never hard-coded. */
export const Settings = Schema.Struct({
  decisionCheck: Schema.Struct({
    enabled: Schema.Boolean,
    cron: Schema.NonEmptyString,
  }),
  /** Wiki decision changes reach him per coordinator at this many, or after this long. */
  wikiBatch: Schema.Struct({ entries: Schema.Int, hours: Schema.Int }),
  /** The personal/work split's default follows work time. */
  quietFollowsWorkTime: Schema.Boolean,
  /**
   * The working hours, in the server's zone: weekdays 07:00 to 22:00 by
   * default. Leave comes from the work-time command, not from here.
   */
  workTime: Schema.Struct({
    days: Schema.Array(Weekday),
    /** Local time, such as `07:00`. */
    start: Schema.NonEmptyString,
    end: Schema.NonEmptyString,
  }),
  /** Where every coordinator's session starts. Left out, a coordinator is placed like any session. */
  coordinatorMachine: Schema.optionalKey(MachineId),
  /** The coordinator that answers the user, light users and speakers. Left out, General. */
  homeCoordinator: Schema.optionalKey(CoordinatorId),
  /** When a machine counts as full or stressed. Left out, `defaultLoadLimits`. */
  loadLimits: Schema.optionalKey(LoadLimits),
  /** The Herdr connector's optional terminal opener. */
  terminalOpener: Schema.optionalKey(Schema.String),
  /** What's set for projects' marks. */
  marks: Schema.optionalKey(Marks),
  /** What a GitHub pass on a commit counts for. Left out, nothing. */
  ciChecks: Schema.optionalKey(CiChecks),
  /** The Herdr workspace each coordinator's visible sessions open in. */
  herdrSpaces: Schema.Record(CoordinatorId, Schema.NonEmptyString),
  /** Coordinators whose fresh session is due after this many days. */
  freshSessionDays: Schema.Int,
  /** Local backups kept; the oldest beyond this are deleted. Defaults to 7. */
  backupsKept: Schema.Int,
  /** Every repository Upkeep follows; those in no remit show as unclaimed. */
  repos: Schema.Array(RepoSlug),
  /** Repositories whose agent changes push first and are reviewed after. */
  pushFirst: Schema.Array(RepoSlug),
  /** What catch-up reads for him beyond his repositories, in plain words. */
  interests: Schema.Array(Schema.NonEmptyString),
  /** The user's name: Just ask's messages are known by it. */
  ownerName: Schema.optionalKey(Schema.NonEmptyString),
  /** The user's Home Assistant person, so a message on Just ask says whether they're home. */
  ownerPerson: Schema.optionalKey(Person),
  /** The Home Assistant satellites a reply to a light user is announced on; none, and nothing is. */
  speakers: Schema.optionalKey(
    Schema.Array(
      Schema.String.check(Schema.isPattern(/^assist_satellite\.[a-z0-9_]+$/)),
    ),
  ),
});

export interface Settings extends Schema.Schema.Type<typeof Settings> {}

/**
 * What a save sends: the whole settings, except that `coordinatorMachine`,
 * `homeCoordinator`, `loadLimits`, `marks` and `ciChecks` keep what's stored
 * when left out, so a client that doesn't know one can't clear it. `null`
 * clears one.
 */
export const SettingsSave = Schema.Struct({
  ...Settings.fields,
  coordinatorMachine: Schema.optionalKey(Schema.NullOr(MachineId)),
  homeCoordinator: Schema.optionalKey(Schema.NullOr(CoordinatorId)),
  loadLimits: Schema.optionalKey(Schema.NullOr(LoadLimits)),
  marks: Schema.optionalKey(Schema.NullOr(Marks)),
  ciChecks: Schema.optionalKey(Schema.NullOr(CiChecks)),
});

export interface SettingsSave extends Schema.Schema.Type<typeof SettingsSave> {}

/**
 * A role's models in the order they're tried: the first that can take the job
 * runs. A lone profile decodes as a list of one, so what an older client or
 * the stored setting holds still reads.
 */
export const Models = Schema.Union([
  Schema.NonEmptyArray(Profile),
  Schema.String.pipe(
    Schema.decodeTo(Schema.NonEmptyArray(Profile), {
      decode: SchemaGetter.transform((profile: string): readonly [string] => [
        profile,
      ]),
      encode: SchemaGetter.forbidden(() => "A lone profile is only ever read"),
    }),
  ),
]);

export type Models = typeof Models.Type;

/** The roles an override sets; the others keep the list one level up. */
export const RoleModels = Schema.Record(Role, Schema.optionalKey(Models));

export type RoleModels = typeof RoleModels.Type;

/**
 * A coordinator's overrides. An older client's lone profile was the
 * coordinator's own model, so it decodes as the `coordinator` role's list.
 */
export const Overrides = Schema.Union([
  RoleModels,
  Schema.String.pipe(
    Schema.decodeTo(RoleModels, {
      decode: SchemaGetter.transform(
        (profile: string): typeof RoleModels.Encoded => ({
          coordinator: [profile],
        }),
      ),
      encode: SchemaGetter.forbidden(() => "A lone profile is only ever read"),
    }),
  ),
]);

/**
 * The model lists, from the approved table in `spec/models.md`: each role's
 * global list, then overrides per coordinator and per repository, each for the
 * roles it sets. A session reads the repository's list, else its
 * coordinator's, else the global one. No model picks another; the lists decide.
 */
export const Profiles = Schema.Struct({
  roles: Schema.Record(Role, Models),
  coordinators: Schema.Record(CoordinatorId, Overrides),
  repos: Schema.Record(RepoSlug, RoleModels).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
});

export interface Profiles extends Schema.Schema.Type<typeof Profiles> {}

/**
 * `light` is for someone at home who only asks for things: the server lets it
 * reach its own thread of requests and its own pushes, and nothing else.
 * `home-assistant` is for Home Assistant's integration: it's refused every
 * RPC, and takes only the plain HTTP routes that name it.
 */
export const TokenScope = Schema.Literals([
  "dashboard",
  "cli",
  "plugin",
  "worker",
  "light",
  "home-assistant",
]);

export type TokenScope = typeof TokenScope.Type;

export const AccessToken = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  scope: TokenScope,
  machine: Schema.optionalKey(MachineId),
  person: Schema.optionalKey(Person),
  createdAt: Instant,
  lastUsed: Schema.optionalKey(Instant),
  /** The token it was issued with, or paired from; absent where that isn't known. */
  madeBy: Schema.optionalKey(Schema.NonEmptyString),
  /**
   * Whether it can approve what's opened in the user's name; absent for one
   * from before this was recorded, which can't until the user says it's theirs.
   */
  approves: Schema.optionalKey(Schema.Boolean),
});

export interface AccessToken extends Schema.Schema.Type<typeof AccessToken> {}

/**
 * The sign-ins the user says are theirs: the older ones the first time, any
 * dashboard sign-in once none that counts is left.
 */
export const ClaimTokens = Schema.Struct({
  ids: Schema.NonEmptyArray(Schema.NonEmptyString),
});

export interface ClaimTokens extends Schema.Schema.Type<typeof ClaimTokens> {}

/** A new token; its secret is only ever shown here. */
export const IssuedToken = Schema.Struct({
  token: AccessToken,
  secret: Schema.Redacted(Schema.String),
});

export interface IssuedToken extends Schema.Schema.Type<typeof IssuedToken> {}

/** A worker token names its machine, and a light one may name its person; no other scope does either. */
export const NewToken = Schema.Union([
  Schema.Struct({
    name: Schema.NonEmptyString,
    scope: Schema.Literals(["dashboard", "cli", "plugin", "home-assistant"]),
  }),
  Schema.Struct({
    name: Schema.NonEmptyString,
    scope: Schema.Literal("worker"),
    machine: MachineId,
  }),
  Schema.Struct({
    name: Schema.NonEmptyString,
    scope: Schema.Literal("light"),
    person: Schema.optionalKey(Person),
  }),
]).annotate({
  description:
    "Issues a token. A token an agent issues ends up in its transcript, secret and all",
});

export type NewToken = typeof NewToken.Type;

export const TokenRef = Schema.Struct({ id: Schema.NonEmptyString });

export interface TokenRef extends Schema.Schema.Type<typeof TokenRef> {}

export const Verify = Schema.Struct({ secret: Schema.Redacted(Schema.String) });

export interface Verify extends Schema.Schema.Type<typeof Verify> {}

/** Who a verified token belongs to, which the RPC middleware provides to handlers. */
export const Caller = Schema.Struct({
  token: Schema.NonEmptyString,
  scope: TokenScope,
  machine: Schema.optionalKey(MachineId),
});

export interface Caller extends Schema.Schema.Type<typeof Caller> {}

/** The caller's own token, which tells the dashboard which page to draw. */
export const Whoami = Schema.Struct({
  token: Schema.NonEmptyString,
  scope: TokenScope,
  name: Schema.NonEmptyString,
  person: Schema.optionalKey(Person),
  /** Whether this sign-in can approve what's opened in the user's name. */
  approves: Schema.optionalKey(Schema.Boolean),
  /** Whether the user can say from here which sign-ins are theirs. */
  claims: Schema.optionalKey(Schema.Boolean),
  /** With `claims`: it was said once already, and is open again as none counts. */
  reopened: Schema.optionalKey(Schema.Boolean),
});

export interface Whoami extends Schema.Schema.Type<typeof Whoami> {}

/** Makes a light token a full one, or back again. */
export const SetTokenScope = Schema.Struct({
  id: Schema.NonEmptyString,
  scope: Schema.Literals(["light", "dashboard"]),
});

export interface SetTokenScope extends Schema.Schema.Type<
  typeof SetTokenScope
> {}

export const Pairing = Schema.Struct({
  code: Schema.NonEmptyString,
  scope: TokenScope,
  expiresAt: Instant,
});

export interface Pairing extends Schema.Schema.Type<typeof Pairing> {}

/**
 * As for `NewToken`: pairing a worker names its machine. Pairing a light user
 * or Home Assistant names it here, and that name is the token's, whatever the
 * device calls itself.
 */
export const StartPairing = Schema.Union([
  Schema.Struct({ scope: Schema.Literals(["dashboard", "cli", "plugin"]) }),
  Schema.Struct({ scope: Schema.Literal("worker"), machine: MachineId }),
  Schema.Struct({
    scope: Schema.Literal("light"),
    name: Schema.NonEmptyString,
    person: Schema.optionalKey(Person),
  }),
  Schema.Struct({
    scope: Schema.Literal("home-assistant"),
    name: Schema.NonEmptyString,
  }),
]).annotate({
  description:
    "Starts a pairing and answers its code. A code an agent asks for ends up in its transcript, and whoever holds it can trade it for a token",
});

export type StartPairing = typeof StartPairing.Type;

export const CompletePairing = Schema.Struct({
  code: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  /** The kinds of token the device takes; a code for another stays unused. */
  scopes: Schema.optionalKey(Schema.Array(TokenScope)),
});

export interface CompletePairing extends Schema.Schema.Type<
  typeof CompletePairing
> {}

export const Backup = Schema.Struct({
  id: Schema.NonEmptyString,
  at: Instant,
  bytes: Schema.Int,
  sha256: Schema.NonEmptyString,
  generation: Schema.NonEmptyString,
  integrity: Schema.Literals(["ok", "failed"]),
});

export interface Backup extends Schema.Schema.Type<typeof Backup> {}

export const BackupRef = Schema.Struct({ id: Schema.NonEmptyString });

export interface BackupRef extends Schema.Schema.Type<typeof BackupRef> {}

/** What a restore would bring in, checked before anything is replaced. */
export const RestoreCheck = Schema.Struct({
  backup: Backup,
  tables: Schema.Record(Schema.String, Schema.Int),
});

export interface RestoreCheck extends Schema.Schema.Type<typeof RestoreCheck> {}

export class TokenNotFound extends Schema.TaggedError<TokenNotFound>()(
  "TokenNotFound",
  { id: Schema.NonEmptyString },
) {}

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  { message: Schema.String },
) {}

/** A settings change Upkeep won't save, with why in words to show the person. */
export class SettingsRefused extends Schema.TaggedError<SettingsRefused>()(
  "SettingsRefused",
  { message: Schema.String },
) {}

export class PairingExpired extends Schema.TaggedError<PairingExpired>()(
  "PairingExpired",
  { code: Schema.NonEmptyString },
) {}

/** The code is for a kind of token the device didn't ask for, and still works. */
export class PairingWrongKind extends Schema.TaggedError<PairingWrongKind>()(
  "PairingWrongKind",
  { scope: TokenScope },
) {}

export class BackupNotFound extends Schema.TaggedError<BackupNotFound>()(
  "BackupNotFound",
  { id: Schema.NonEmptyString },
) {}

export class BackupFailed extends Schema.TaggedError<BackupFailed>()(
  "BackupFailed",
  { message: Schema.String },
) {}

/** A store from another generation, such as the legacy store, or one that fails its integrity check. */
export class RestoreRefused extends Schema.TaggedError<RestoreRefused>()(
  "RestoreRefused",
  {
    reason: Schema.Literals(["no-generation", "other-generation", "integrity"]),
    generation: Schema.optionalKey(Schema.String),
  },
) {}
