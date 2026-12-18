/**
 * The GitHub service's RPC group, and `layerRemote`, the service answered by
 * the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { call } from "../remote.ts";
import {
  AttentionItem,
  AttentionOf,
  Event,
  EventFilter,
  GitHubUnavailable,
  Ingest,
  Ingested,
  NoInstallation,
  Token,
  TokenRequest,
} from "./Schema.ts";
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("github.ingest", { payload: Ingest, success: Ingested }),
  Rpc.make("github.events", {
    payload: EventFilter,
    success: Schema.Array(Event),
  }),
  Rpc.make("github.token", {
    payload: TokenRequest,
    success: Token,
    error: Schema.Union([NoInstallation, GitHubUnavailable]),
  }),
  Rpc.make("github.attention", {
    payload: AttentionOf,
    success: Schema.Array(AttentionItem),
  }),
  Rpc.make("github.refreshAttention", {
    payload: AttentionOf,
    success: Schema.Array(AttentionItem),
    error: GitHubUnavailable,
  }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs);

    return Service.of({
      ingest: (input) => call(client["github.ingest"](input)),
      events: (input) => call(client["github.events"](input)),
      token: (input) => call(client["github.token"](input)),
      attention: (input) => call(client["github.attention"](input)),
      refreshAttention: (input) =>
        call(client["github.refreshAttention"](input)),
    });
  }),
);
