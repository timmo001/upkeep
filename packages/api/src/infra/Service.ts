/**
 * The Infra service: settings, the model profiles map, access tokens,
 * pairing and backups. The SQL layer and the baseline migration are also
 * Infra's, but server-only, in `server/src/store/`. The server implements
 * the rest in `server/src/{settings,tokens,pairing,backups}/`.
 */
import { Context, type Effect, type Stream } from "effect";
import type { Recommendations } from "./Recommendations.ts";
import type {
  AccessToken,
  Backup,
  BackupFailed,
  BackupNotFound,
  BackupRef,
  Caller,
  ClaimTokens,
  CompletePairing,
  IssuedToken,
  NewToken,
  Pairing,
  PairingExpired,
  PairingWrongKind,
  Profiles,
  RestoreCheck,
  RestoreRefused,
  Settings,
  SettingsRefused,
  SettingsSave,
  SetTokenScope,
  StartPairing,
  TokenNotFound,
  TokenRef,
  Unauthorized,
  Verify,
  Whoami,
} from "./Schema.ts";

export interface Interface {
  readonly settings: () => Effect.Effect<Settings>;
  /** The settings as they are, then again after each save. */
  readonly changes: () => Stream.Stream<Settings>;
  /**
   * Refuses to empty a filled list of tracked repositories, which would stop
   * every sweep. What `SettingsSave` says is kept when left out.
   */
  readonly setSettings: (
    input: SettingsSave,
  ) => Effect.Effect<Settings, SettingsRefused>;
  readonly profiles: () => Effect.Effect<Profiles>;
  readonly setProfiles: (input: Profiles) => Effect.Effect<Profiles>;
  /** What model-check recommends; empty until it has run. */
  readonly recommendations: () => Effect.Effect<Recommendations>;
  readonly setRecommendations: (
    input: Recommendations,
  ) => Effect.Effect<Recommendations>;
  readonly tokens: () => Effect.Effect<ReadonlyArray<AccessToken>>;
  readonly issueToken: (input: NewToken) => Effect.Effect<IssuedToken>;
  /** A sign-in that counts is only revoked by one that does. */
  readonly revokeToken: (
    input: TokenRef,
  ) => Effect.Effect<void, TokenNotFound | Unauthorized>;
  /**
   * Only a light or dashboard token changes, between those two. A sign-in that
   * counts is only made light by one that does.
   */
  readonly setTokenScope: (
    input: SetTokenScope,
  ) => Effect.Effect<AccessToken, TokenNotFound | Unauthorized>;
  /**
   * Makes a sign-in count for approving what's opened in the user's name,
   * from one that already does.
   */
  readonly countToken: (
    input: TokenRef,
  ) => Effect.Effect<AccessToken, TokenNotFound | Unauthorized>;
  /**
   * The one time older sign-ins are asked about, from any of them: the ones
   * picked count, and it's closed. Once none counts it opens again, once, from
   * any dashboard sign-in.
   */
  readonly claimTokens: (
    input: ClaimTokens,
  ) => Effect.Effect<ReadonlyArray<AccessToken>, Unauthorized>;
  /** The token of whoever is calling. */
  readonly whoami: () => Effect.Effect<Whoami>;
  /** Used by the RPC middleware and the HTTP host on every request. */
  readonly verify: (input: Verify) => Effect.Effect<Caller, Unauthorized>;
  readonly startPairing: (input: StartPairing) => Effect.Effect<Pairing>;
  readonly completePairing: (
    input: CompletePairing,
  ) => Effect.Effect<IssuedToken, PairingExpired | PairingWrongKind>;
  readonly backups: () => Effect.Effect<ReadonlyArray<Backup>>;
  /** A consistent copy with its hash and integrity check. */
  readonly backup: () => Effect.Effect<Backup, BackupFailed>;
  readonly checkRestore: (
    input: BackupRef,
  ) => Effect.Effect<RestoreCheck, BackupNotFound | RestoreRefused>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@upkeep/api/infra/Service",
) {}
