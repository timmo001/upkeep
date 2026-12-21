/**
 * The Sessions service's RPC group, and `layerRemote`, the service answered
 * by the server over whichever RPC protocol the caller provides.
 */
import { Effect, Layer, Schema } from "effect";
import { Rpc, RpcClient, RpcGroup } from "effect/rpc";
import { CoordinatorNotFound } from "../coordinators/Schema.ts";
import { Authenticated } from "../auth.ts";
import { call, stream } from "../remote.ts";
import { SearchQuery } from "../search.ts";
import { WorkNotFound } from "../work/Schema.ts";
import {
  Fresh,
  FocusFailed,
  Focus,
  Focused,
  FollowSession,
  Link,
  LinkFailed,
  NoRunner,
  Observed,
  Owner,
  ReadTranscript,
  Rename,
  Say,
  Session,
  SessionEnded,
  SessionFilter,
  SessionNotFound,
  SessionRef,
  StartSpec,
  Transcript,
  TranscriptMessage,
  Wake,
} from "./Schema.ts";
import { Service } from "./Service.ts";

export class Rpcs extends RpcGroup.make(
  Rpc.make("sessions.start", {
    payload: StartSpec,
    success: Session,
    error: Schema.Union([
      LinkFailed,
      NoRunner,
      WorkNotFound,
      CoordinatorNotFound,
    ]),
  }),
  Rpc.make("sessions.get", {
    payload: SessionRef,
    success: Session,
    error: SessionNotFound,
  }),
  Rpc.make("sessions.list", {
    payload: SessionFilter,
    success: Schema.Array(Session),
  }),
  Rpc.make("sessions.ownerOf", {
    payload: SessionRef,
    success: Owner,
    error: SessionNotFound,
  }),
  Rpc.make("sessions.link", {
    payload: Link,
    success: Session,
    error: LinkFailed,
  }),
  Rpc.make("sessions.wake", {
    payload: Wake,
    error: Schema.Union([SessionNotFound, SessionEnded, NoRunner]),
  }),
  Rpc.make("sessions.compact", {
    payload: SessionRef,
    error: Schema.Union([SessionNotFound, SessionEnded, NoRunner]),
  }),
  Rpc.make("sessions.fresh", {
    payload: Fresh,
    success: Session,
    error: Schema.Union([SessionNotFound, NoRunner]),
  }),
  Rpc.make("sessions.end", { payload: SessionRef, error: SessionNotFound }),
  /** Stops the turn that's running and leaves the session open (release-17: 2b). */
  Rpc.make("sessions.interrupt", {
    payload: SessionRef,
    error: Schema.Union([SessionNotFound, SessionEnded, NoRunner]),
  }),
  /** Changes the title in the store and in OpenCode, keeping it through the Watcher's put-back. */
  Rpc.make("sessions.rename", {
    payload: Rename,
    success: Session,
    error: Schema.Union([SessionNotFound, SessionEnded, NoRunner]),
  }),
  /** Opens or focuses the session in a connected desktop's Herdr window. */
  Rpc.make("sessions.focus", {
    payload: Focus,
    success: Focused,
    error: Schema.Union([SessionNotFound, SessionEnded, NoRunner, FocusFailed]),
  }),
  Rpc.make("sessions.observe", {
    payload: Observed,
    success: Session,
    error: SessionNotFound,
  }),
  Rpc.make("sessions.transcript", {
    payload: ReadTranscript,
    success: Transcript,
    error: Schema.Union([SessionNotFound, NoRunner]),
  }),
  Rpc.make("sessions.follow", {
    payload: FollowSession,
    success: TranscriptMessage,
    error: Schema.Union([SessionNotFound, NoRunner]),
    stream: true,
  }),
  Rpc.make("sessions.say", {
    payload: Say,
    error: Schema.Union([SessionNotFound, SessionEnded, NoRunner]),
  }),
  Rpc.make("sessions.search", {
    payload: SearchQuery,
    success: Schema.Array(Session),
  }),
  Rpc.make("sessions.changes", { success: Session, stream: true }),
) {}

export const layerRemote = Layer.effect(
  Service,
  Effect.gen(function* () {
    const client = yield* RpcClient.make(Rpcs.middleware(Authenticated));

    return Service.of({
      start: (input) => call(client["sessions.start"](input)),
      get: (input) => call(client["sessions.get"](input)),
      list: (input) => call(client["sessions.list"](input)),
      ownerOf: (input) => call(client["sessions.ownerOf"](input)),
      link: (input) => call(client["sessions.link"](input)),
      wake: (input) => call(client["sessions.wake"](input)),
      compact: (input) => call(client["sessions.compact"](input)),
      fresh: (input) => call(client["sessions.fresh"](input)),
      end: (input) => call(client["sessions.end"](input)),
      interrupt: (input) => call(client["sessions.interrupt"](input)),
      rename: (input) => call(client["sessions.rename"](input)),
      focus: (input) => call(client["sessions.focus"](input)),
      observe: (input) => call(client["sessions.observe"](input)),
      transcript: (input) => call(client["sessions.transcript"](input)),
      follow: (input) => stream(client["sessions.follow"](input)),
      say: (input) => call(client["sessions.say"](input)),
      search: (input) => call(client["sessions.search"](input)),
      changes: () => stream(client["sessions.changes"]()),
    });
  }),
);
