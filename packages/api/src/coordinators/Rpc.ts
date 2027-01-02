/**
 * The Coordinators service's RPC group, and `layerRemote`, the service
 * answered by the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { Authenticated } from "../auth.ts";
import { call, stream } from "../remote.ts";
import { NotDelivered } from "../requests/Schema.ts";
import { LinkFailed, NoRunner, Session } from "../sessions/Schema.ts";
import {
  AlreadyDeclined,
  AttachSession,
  Brief,
  CannotRetire,
  CannotSleep,
  CheckpointRequest,
  Coordinator,
  CoordinatorChange,
  CoordinatorExists,
  BadMachineList,
  CoordinatorNotFound,
  CoordinatorRef,
  CoordinatorRetired,
  Decline,
  FreshSession,
  Message,
  MessageClosed,
  MessageNotFound,
  MessageRef,
  MessagesOf,
  NewCoordinator,
  RemitClash,
  Reply,
  Retire,
  SleepRequest,
  Routed,
  RouteSubject,
  Send,
  SetStatus,
  Tile,
  UpdateCoordinator,
} from "./Schema.ts";
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("coordinators.list", { success: Schema.Array(Coordinator) }),
  Rpc.make("coordinators.get", {
    payload: CoordinatorRef,
    success: Coordinator,
    error: CoordinatorNotFound,
  }),
  Rpc.make("coordinators.create", {
    payload: NewCoordinator,
    success: Coordinator,
    error: Schema.Union([CoordinatorExists, RemitClash, BadMachineList]),
  }),
  Rpc.make("coordinators.update", {
    payload: UpdateCoordinator,
    success: Coordinator,
    error: Schema.Union([CoordinatorNotFound, RemitClash, BadMachineList]),
  }),
  Rpc.make("coordinators.route", { payload: RouteSubject, success: Routed }),
  Rpc.make("coordinators.send", {
    payload: Send,
    success: Message,
    error: Schema.Union([CoordinatorNotFound, CoordinatorRetired]),
  }),
  Rpc.make("coordinators.reply", {
    payload: Reply,
    success: Message,
    error: Schema.Union([MessageNotFound, MessageClosed]),
  }),
  Rpc.make("coordinators.accept", {
    payload: MessageRef,
    success: Message,
    error: Schema.Union([MessageNotFound, MessageClosed]),
  }),
  Rpc.make("coordinators.decline", {
    payload: Decline,
    success: Message,
    error: Schema.Union([MessageNotFound, MessageClosed, AlreadyDeclined]),
  }),
  Rpc.make("coordinators.markRead", {
    payload: MessageRef,
    error: MessageNotFound,
  }),
  Rpc.make("coordinators.messages", {
    payload: MessagesOf,
    success: Schema.Array(Message),
    error: CoordinatorNotFound,
  }),
  Rpc.make("coordinators.brief", {
    payload: CoordinatorRef,
    success: Brief,
    error: CoordinatorNotFound,
  }),
  Rpc.make("coordinators.status", {
    payload: SetStatus,
    success: Schema.Array(Tile),
    error: CoordinatorNotFound,
  }),
  Rpc.make("coordinators.attachSession", {
    payload: AttachSession,
    success: Coordinator,
    error: CoordinatorNotFound,
  }),
  Rpc.make("coordinators.freshSession", {
    payload: FreshSession,
    success: Session,
    error: Schema.Union([
      CoordinatorNotFound,
      CoordinatorRetired,
      NoRunner,
      LinkFailed,
      NotDelivered,
    ]),
  }),
  Rpc.make("coordinators.checkpoint", {
    payload: CheckpointRequest,
    success: Coordinator,
    error: Schema.Union([CoordinatorNotFound, CoordinatorRetired, NoRunner]),
  }),
  Rpc.make("coordinators.sleep", {
    payload: SleepRequest,
    success: Coordinator,
    error: Schema.Union([CoordinatorNotFound, CoordinatorRetired, CannotSleep]),
  }),
  Rpc.make("coordinators.retire", {
    payload: Retire,
    success: Coordinator,
    error: Schema.Union([CoordinatorNotFound, CannotRetire]),
  }),
  Rpc.make("coordinators.changes", {
    success: CoordinatorChange,
    stream: true,
  }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      list: () => call(client["coordinators.list"]()),
      get: (input) => call(client["coordinators.get"](input)),
      create: (input) => call(client["coordinators.create"](input)),
      update: (input) => call(client["coordinators.update"](input)),
      route: (input) => call(client["coordinators.route"](input)),
      send: (input) => call(client["coordinators.send"](input)),
      reply: (input) => call(client["coordinators.reply"](input)),
      accept: (input) => call(client["coordinators.accept"](input)),
      decline: (input) => call(client["coordinators.decline"](input)),
      markRead: (input) => call(client["coordinators.markRead"](input)),
      messages: (input) => call(client["coordinators.messages"](input)),
      brief: (input) => call(client["coordinators.brief"](input)),
      status: (input) => call(client["coordinators.status"](input)),
      attachSession: (input) =>
        call(client["coordinators.attachSession"](input)),
      freshSession: (input) => call(client["coordinators.freshSession"](input)),
      checkpoint: (input) => call(client["coordinators.checkpoint"](input)),
      sleep: (input) => call(client["coordinators.sleep"](input)),
      retire: (input) => call(client["coordinators.retire"](input)),
      changes: () => stream(client["coordinators.changes"]()),
    });
  }),
);
