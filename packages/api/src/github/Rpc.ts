/**
 * The GitHub service's RPC group, and `layerRemote`, the service answered by
 * the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { Authenticated } from "../auth.ts";
import { call, stream } from "../remote.ts";
import {
  AddShepherd,
  AttentionChange,
  AttentionItem,
  AttentionOf,
  Event,
  EventFilter,
  GitHubUnavailable,
  Ingest,
  Ingested,
  NewShepherdEvent,
  NoInstallation,
  NotShepherded,
  RemoveShepherd,
  ShepherdEvent,
  ShepherdEventsOf,
  ShepherdFilter,
  ShepherdPr,
  ShepherdRef,
  ShepherdRefused,
  Token,
  TokenRequest,
  UpdateShepherd,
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
  Rpc.make("github.coAuthor", {
    success: Schema.String,
    error: GitHubUnavailable,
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
  Rpc.make("github.attentionChanges", {
    payload: AttentionOf,
    success: AttentionChange,
    stream: true,
  }),
  Rpc.make("github.shepherdList", {
    payload: ShepherdFilter,
    success: Schema.Array(ShepherdPr),
  }),
  Rpc.make("github.shepherdAdd", {
    payload: AddShepherd,
    success: ShepherdPr,
    error: ShepherdRefused,
  }),
  Rpc.make("github.shepherdUpdate", {
    payload: UpdateShepherd,
    success: ShepherdPr,
    error: NotShepherded,
  }),
  Rpc.make("github.shepherdStop", {
    payload: ShepherdRef,
    success: ShepherdPr,
    error: NotShepherded,
  }),
  Rpc.make("github.shepherdRemove", {
    payload: RemoveShepherd,
    success: Schema.Void,
  }),
  Rpc.make("github.shepherdRecord", {
    payload: NewShepherdEvent,
    success: ShepherdEvent,
    error: NotShepherded,
  }),
  Rpc.make("github.shepherdEvents", {
    payload: ShepherdEventsOf,
    success: Schema.Array(ShepherdEvent),
  }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      ingest: (input) => call(client["github.ingest"](input)),
      events: (input) => call(client["github.events"](input)),
      token: (input) => call(client["github.token"](input)),
      coAuthor: () => call(client["github.coAuthor"]()),
      attention: (input) => call(client["github.attention"](input)),
      refreshAttention: (input) =>
        call(client["github.refreshAttention"](input)),
      attentionChanges: (input) =>
        stream(client["github.attentionChanges"](input)),
      shepherdList: (input) => call(client["github.shepherdList"](input)),
      shepherdAdd: (input) => call(client["github.shepherdAdd"](input)),
      shepherdUpdate: (input) => call(client["github.shepherdUpdate"](input)),
      shepherdStop: (input) => call(client["github.shepherdStop"](input)),
      shepherdRemove: (input) => call(client["github.shepherdRemove"](input)),
      shepherdRecord: (input) => call(client["github.shepherdRecord"](input)),
      shepherdEvents: (input) => call(client["github.shepherdEvents"](input)),
    });
  }),
);
