/**
 * The Infra service's RPC group, and `layerRemote`, the service answered by
 * the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { Authenticated } from "../auth.ts";
import { call, callKeepingUnauthorized, stream } from "../remote.ts";
import { Recommendations } from "./Recommendations.ts";
import {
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
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("infra.settings", { success: Settings }),
  Rpc.make("infra.changes", { success: Settings, stream: true }),
  Rpc.make("infra.setSettings", {
    payload: SettingsSave,
    success: Settings,
    error: SettingsRefused,
  }),
  Rpc.make("infra.profiles", { success: Profiles }),
  Rpc.make("infra.setProfiles", { payload: Profiles, success: Profiles }),
  Rpc.make("infra.recommendations", { success: Recommendations }),
  Rpc.make("infra.setRecommendations", {
    payload: Recommendations,
    success: Recommendations,
  }),
  Rpc.make("infra.tokens", { success: Schema.Array(AccessToken) }),
  Rpc.make("infra.issueToken", { payload: NewToken, success: IssuedToken }),
  Rpc.make("infra.revokeToken", { payload: TokenRef, error: TokenNotFound }),
  Rpc.make("infra.setTokenScope", {
    payload: SetTokenScope,
    success: AccessToken,
    error: TokenNotFound,
  }),
  Rpc.make("infra.countToken", {
    payload: TokenRef,
    success: AccessToken,
    error: TokenNotFound,
  }),
  Rpc.make("infra.claimTokens", {
    payload: ClaimTokens,
    success: Schema.Array(AccessToken),
  }),
  Rpc.make("infra.whoami", { success: Whoami }),
  Rpc.make("infra.verify", {
    payload: Verify,
    success: Caller,
    error: Unauthorized,
  }),
  Rpc.make("infra.startPairing", { payload: StartPairing, success: Pairing }),
  Rpc.make("infra.completePairing", {
    payload: CompletePairing,
    success: IssuedToken,
    error: Schema.Union([PairingExpired, PairingWrongKind]),
  }),
  Rpc.make("infra.backups", { success: Schema.Array(Backup) }),
  Rpc.make("infra.backup", { success: Backup, error: BackupFailed }),
  Rpc.make("infra.checkRestore", {
    payload: BackupRef,
    success: RestoreCheck,
    error: Schema.Union([BackupNotFound, RestoreRefused]),
  }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      settings: () => call(client["infra.settings"]()),
      changes: () => stream(client["infra.changes"]()),
      setSettings: (input) => call(client["infra.setSettings"](input)),
      profiles: () => call(client["infra.profiles"]()),
      setProfiles: (input) => call(client["infra.setProfiles"](input)),
      recommendations: () => call(client["infra.recommendations"]()),
      setRecommendations: (input) =>
        call(client["infra.setRecommendations"](input)),
      tokens: () => call(client["infra.tokens"]()),
      issueToken: (input) => call(client["infra.issueToken"](input)),
      revokeToken: (input) => call(client["infra.revokeToken"](input)),
      setTokenScope: (input) => call(client["infra.setTokenScope"](input)),
      countToken: (input) => call(client["infra.countToken"](input)),
      claimTokens: (input) => call(client["infra.claimTokens"](input)),
      whoami: () => call(client["infra.whoami"]()),
      verify: (input) => callKeepingUnauthorized(client["infra.verify"](input)),
      startPairing: (input) => call(client["infra.startPairing"](input)),
      completePairing: (input) => call(client["infra.completePairing"](input)),
      backups: () => call(client["infra.backups"]()),
      backup: () => call(client["infra.backup"]()),
      checkRestore: (input) => call(client["infra.checkRestore"](input)),
    });
  }),
);
