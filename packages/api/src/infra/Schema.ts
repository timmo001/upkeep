/**
 * Infra's shapes: settings, the model profiles map, access tokens, pairing
 * and backups. The store's schema generation marker lives here too: the
 * baseline writes it, and a restore refuses any store without it, so a
 * legacy store can never be restored into this build.
 */
import { Schema } from "effect";
import { CoordinatorId, Instant, MachineId } from "../ids.ts";
import { Role } from "../sessions/Schema.ts";

/** The generation the rebuild's baseline writes. Legacy stores have none. */
export const schemaGeneration = "rebuild-1";

/** Settings he can change. Every time and rule is a setting, never hard-coded. */
export const Settings = Schema.Struct({
  dailySummary: Schema.Struct({
    enabled: Schema.Boolean,
    /** Local time, such as `21:30`. */
    at: Schema.NonEmptyString,
  }),
  decisionCheck: Schema.Struct({
    enabled: Schema.Boolean,
    cron: Schema.NonEmptyString,
  }),
  /** Wiki decision changes reach him per coordinator at this many, or after this long. */
  wikiBatch: Schema.Struct({ entries: Schema.Int, hours: Schema.Int }),
  /** The personal/work split's default follows work time. */
  quietFollowsWorkTime: Schema.Boolean,
  /** The Herdr connector's optional terminal opener. */
  terminalOpener: Schema.optionalKey(Schema.String),
  /** Coordinators whose fresh session is due after this many days. */
  freshSessionDays: Schema.Int,
});

export interface Settings extends Schema.Schema.Type<typeof Settings> {}

export const Profile = Schema.Struct({
  provider: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  variant: Schema.optionalKey(Schema.NonEmptyString),
});

export interface Profile extends Schema.Schema.Type<typeof Profile> {}

/** One model per role, from the approved models table. No model picks another. */
export const Profiles = Schema.Struct({
  roles: Schema.Record(Role, Profile),
  /** Per coordinator overrides, rarely used. */
  coordinators: Schema.Record(CoordinatorId, Profile),
});

export interface Profiles extends Schema.Schema.Type<typeof Profiles> {}

export const TokenScope = Schema.Literals([
  "dashboard",
  "cli",
  "plugin",
  "worker",
]);

export type TokenScope = typeof TokenScope.Type;

export const AccessToken = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  scope: TokenScope,
  machine: Schema.optionalKey(MachineId),
  createdAt: Instant,
  lastUsed: Schema.optionalKey(Instant),
});

export interface AccessToken extends Schema.Schema.Type<typeof AccessToken> {}

/** A new token; its secret is only ever shown here. */
export const IssuedToken = Schema.Struct({
  token: AccessToken,
  secret: Schema.Redacted(Schema.String),
});

export interface IssuedToken extends Schema.Schema.Type<typeof IssuedToken> {}

export const NewToken = Schema.Struct({
  name: Schema.NonEmptyString,
  scope: TokenScope,
  machine: Schema.optionalKey(MachineId),
});

export interface NewToken extends Schema.Schema.Type<typeof NewToken> {}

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

export const Pairing = Schema.Struct({
  code: Schema.NonEmptyString,
  scope: TokenScope,
  expiresAt: Instant,
});

export interface Pairing extends Schema.Schema.Type<typeof Pairing> {}

export const StartPairing = Schema.Struct({
  scope: TokenScope,
  machine: Schema.optionalKey(MachineId),
});

export interface StartPairing extends Schema.Schema.Type<typeof StartPairing> {}

export const CompletePairing = Schema.Struct({
  code: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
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

export class PairingExpired extends Schema.TaggedError<PairingExpired>()(
  "PairingExpired",
  { code: Schema.NonEmptyString },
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
