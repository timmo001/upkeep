/**
 * What the Inbox tests and Tear model share: its real `layerSql` over S1's
 * `:memory:` store with the real Log, Work, Held, Coordinators, Machines
 * and Channel beside it, a stand-in for Sessions that records the wakes it's
 * asked for and can fail them, and a door: the real mux and a worker end
 * that answers `worker.inboxSend` and `worker.inboxWithdraw` in process (W2
 * builds the real one). Sessions stays a stand-in so a wake can die, which
 * the real one never does, to show a reply whose delivery dies is delivered
 * on its retry; the host's tests route a reply through the real Sessions.
 */
import { Described, InboxSent, WorkerRpcs } from "@upkeep/api/channel";
import { InboxUnreachable } from "@upkeep/api/inbox/Schema";
import type { Send } from "@upkeep/api/inbox/Schema";
import { InboxMessageId, InboxThreadId, MachineId } from "@upkeep/api/ids";
import type { Hello } from "@upkeep/api/machines/Schema";
import { makeLinkServer, openLink, type Link } from "@upkeep/api/mux";
import { protocol } from "@upkeep/api/protocol";
import {
  type Owner,
  SessionEnded,
  SessionNotFound,
  type Wake,
} from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import { Context, Effect, Layer, Schedule, type Scope, Stream } from "effect";
import {
  RpcClient,
  type RpcClientError,
  RpcSerialization,
  RpcServer,
} from "effect/rpc";
import { Socket, SocketServer } from "effect/socket";
import * as CoordinatorsSql from "../coordinators/Sql.ts";
import { layer as hooksLayer } from "../coordinators/Hooks.ts";
import * as HeldSql from "../held/Sql.ts";
import {
  type ServerHooks,
  TestRpcs,
  layer as machinesLayer,
  memoryPair,
} from "../machines/testing.ts";
import { Channel } from "../machines/Channel.ts";
import * as WorkSql from "../work/Sql.ts";
import { layerSql } from "./Sql.ts";

export const machineId = (id: string) => MachineId.make(id);
export const threadId = (id: string) => InboxThreadId.make(id);
export const messageId = (id: string) => InboxMessageId.make(id);

/** How the stand-in Sessions answers a wake for a session. */
export type Outcome = "ok" | "ended" | "unknown" | "die";

/** The wakes the stand-in Sessions took, and what it does with the next ones. */
export class SessionLog extends Context.Service<
  SessionLog,
  {
    readonly wakes: Array<Wake>;
    /** Sessions that answer `SessionEnded`; every other is woken. */
    readonly ended: Set<string>;
    /** The owner chain of the sessions that have one; every other is unknown. */
    readonly owners: Map<string, Owner>;
    /** How many of the next wakes die, whichever session they're for. */
    dieNext: number;
  }
>()("@upkeep/server/inbox/testing/SessionLog") {}

const unused = (name: string) => () =>
  Effect.die(new Error(`The Sessions stand-in doesn't do ${name}`));

const logLayer = Layer.sync(SessionLog, () =>
  SessionLog.of({
    wakes: [],
    ended: new Set(),
    owners: new Map(),
    dieNext: 0,
  }),
);

export const sessionsLayer = Layer.effect(
  Sessions.Service,
  Effect.gen(function* () {
    const sessions = yield* SessionLog;

    return Sessions.Service.of({
      start: unused("start"),
      get: unused("get"),
      list: unused("list"),
      ownerOf: ({ session }) => {
        const owner = sessions.owners.get(session);

        return owner === undefined
          ? Effect.fail(new SessionNotFound({ session }))
          : Effect.succeed(owner);
      },
      subagentModels: unused("subagentModels"),
      link: unused("link"),
      wake: (input) =>
        Effect.gen(function* () {
          if (sessions.dieNext > 0) {
            sessions.dieNext -= 1;

            return yield* Effect.die(new Error("A wake died"));
          }

          if (input.session === "ses_unknown")
            return yield* new SessionNotFound({ session: input.session });

          if (sessions.ended.has(input.session))
            return yield* new SessionEnded({ session: input.session });

          sessions.wakes.push(input);
        }),
      compact: unused("compact"),
      fresh: unused("fresh"),
      end: unused("end"),
      interrupt: unused("interrupt"),
      rename: unused("rename"),
      focus: unused("focus"),
      models: unused("models"),
      setModel: unused("setModel"),
      observe: unused("observe"),
      failed: unused("failed"),
      scriptStuck: unused("scriptStuck"),
      nudgeFailed: unused("nudgeFailed"),
      leftOvers: unused("leftOvers"),
      stopLeft: unused("stopLeft"),
      recordMedia: unused("recordMedia"),
      transcript: unused("transcript"),
      message: unused("message"),
      follow: () =>
        Stream.die(new Error("The Sessions stand-in doesn't follow")),
      say: unused("say"),
      catalog: unused("catalog"),
      command: unused("command"),
      search: unused("search"),
      changes: () =>
        Stream.die(new Error("The Sessions stand-in has no changes")),
    });
  }),
).pipe(Layer.provideMerge(logLayer));

/** What a door was asked, and how it answers. */
export interface DoorState {
  readonly sends: Array<{
    readonly key: string;
    readonly send: Send;
    readonly thread: string;
    readonly message: string;
  }>;
  readonly withdrawals: Array<{
    readonly thread: string;
    readonly message: string;
    readonly reason: string;
    readonly archive?: boolean;
    readonly read?: ReadonlyArray<string>;
  }>;
  /** How many of the next sends the door refuses with its own `InboxUnreachable`. */
  failSends: number;
  /** The key of every `worker.inboxSend` call that arrived, answered or not. */
  readonly calls: Array<string>;
  /** How many of the next sends hang after arriving, so a test can drop the link under them. */
  hang: number;
  /** How many of the next withdraws die on the worker's side, with nothing said to the Inbox, as a worker restarting under one would. */
  dieWithdraws: number;
  /** How many of the next withdraws the door refuses with its own `InboxUnreachable`, as one does while its Plannotator is down. */
  failWithdraws: number;
  /** Threads this door's Inbox doesn't have. */
  readonly missing: Set<string>;
  /** Threads where the next send is asked already, so it lands in a new thread. */
  readonly repeats: Set<string>;
  /** Sends already answered by key, kept across reconnects as a real worker's would be. */
  readonly answered: Map<string, InboxSent>;
}

export const newDoorState = (): DoorState => ({
  missing: new Set(),
  repeats: new Set(),
  sends: [],
  withdrawals: [],
  failSends: 0,
  calls: [],
  hang: 0,
  dieWithdraws: 0,
  failWithdraws: 0,
  answered: new Map(),
});

/** The part of `WorkerRpcs` a door answers. */
export const DoorRpcs = WorkerRpcs.omit(
  "worker.nudge",
  "worker.cancelRun",
  "worker.followRun",
  "worker.startSession",
  "worker.message",
  "worker.catalog",
  "worker.command",
  "worker.transcript",
  "worker.transcriptMessage",
  "worker.followSession",
  "worker.compact",
  "worker.stopSession",
  "worker.stopLeft",
  "worker.interruptSession",
  "worker.stopScript",
  "worker.renameSession",
  "worker.focusSession",
  "worker.models",
  "worker.setSessionModel",
  "worker.checkMove",
  "worker.packSession",
  "worker.unpackSession",
  "worker.notify",
  "worker.selfUpdate",
  "worker.scanRepos",
  "worker.gatherPull",
);

export interface Door {
  readonly machine: MachineId;
  readonly state: DoorState;
  readonly server: RpcClient.FromGroup<
    typeof TestRpcs,
    RpcClientError.RpcClientError
  >;
  readonly link: Link;
  readonly drop: Effect.Effect<void>;
}

/** A door's worker end over `socket`, as `machine`; sends are keyed, so a repeated key returns the first answer. */
export const doorEnd = Effect.fnUntraced(function* (
  socket: Socket.Socket,
  machine: MachineId,
  state: DoorState,
): Effect.fn.Return<Door, Socket.SocketError, Scope.Scope> {
  const link = yield* openLink(socket, "W");

  const clientContext = yield* Effect.gen(function* () {
    return yield* Layer.build(
      RpcClient.layerProtocolSocket({
        retryPolicy: Schedule.recurs(0),
        pingInterval: "10 seconds",
      }).pipe(
        Layer.provide(Layer.succeed(Socket.Socket, link.calls)),
        Layer.provide(RpcSerialization.layerJson),
      ),
    );
  });

  const server = yield* RpcClient.make(TestRpcs).pipe(
    Effect.provideContext(clientContext),
  );

  const { server: linkServer, accept } = yield* makeLinkServer;

  yield* Layer.build(
    RpcServer.layer(DoorRpcs).pipe(
      Layer.provide(RpcServer.layerProtocolSocketServer),
      Layer.provide(Layer.succeed(SocketServer.SocketServer, linkServer)),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(
        DoorRpcs.toLayer({
          "worker.describe": () =>
            Effect.succeed(
              Described.make({
                machine,
                version: "stand-in",
                protocol,
                freeLanes: 2,
                runs: [],
                sessions: [],
              }),
            ),
          "worker.inboxSend": ({ key, send }) =>
            Effect.gen(function* () {
              state.calls.push(key);

              const first = state.answered.get(key);

              if (first !== undefined) return first;

              if ("thread" in send && state.missing.has(send.thread))
                return yield* new InboxUnreachable({
                  door: machine,
                  message: "message_not_found: no such message",
                  threadMissing: true,
                });

              if (state.hang > 0) {
                state.hang -= 1;

                return yield* Effect.never;
              }

              if (state.failSends > 0) {
                state.failSends -= 1;

                return yield* new InboxUnreachable({
                  door: machine,
                  message: "Plannotator isn't answering",
                });
              }

              const n = state.sends.length + 1;

              const reply = InboxSent.make({
                thread:
                  "thread" in send && !state.repeats.delete(send.thread)
                    ? send.thread
                    : threadId(`${machine}-thr-${n}`),
                message: messageId(`${machine}-msg-${n}`),
              });

              state.sends.push({
                key,
                send,
                thread: reply.thread,
                message: reply.message,
              });
              state.answered.set(key, reply);

              return reply;
            }),
          "worker.inboxWithdraw": (input) =>
            Effect.gen(function* () {
              if (state.dieWithdraws > 0) {
                state.dieWithdraws -= 1;

                return yield* Effect.die(new Error("The withdraw died"));
              }

              if (state.failWithdraws > 0) {
                state.failWithdraws -= 1;

                return yield* new InboxUnreachable({
                  door: machine,
                  message: "Plannotator isn't answering",
                });
              }

              state.withdrawals.push(input);
            }),
        }),
      ),
    ),
  );

  yield* accept(link);

  const writer = yield* socket.writer;

  return {
    machine,
    state,
    server,
    link,
    drop: writer
      .write(new Socket.CloseEvent(1000, "dropped"))
      .pipe(Effect.ignore),
  };
});

export const capabilities: Hello["capabilities"] = {
  os: "linux",
  arch: "x64",
  runners: ["headless"],
  tools: ["plannotator"],
  steps: [],
};

/** Connects a door for `machine` in the caller's scope and says hello, so it's a connected door. */
export const attachDoor = Effect.fnUntraced(function* (
  machine: MachineId,
  state: DoorState = newDoorState(),
  tools: Hello["capabilities"]["tools"] = capabilities.tools,
) {
  const channel = yield* Channel;
  const pair = yield* memoryPair;

  yield* Effect.forkScoped(
    channel.connect(TestRpcs, pair.server, {
      token: `tok_${machine}`,
      scope: "worker",
      machine,
    }),
  );

  const door = yield* doorEnd(pair.worker, machine, state);

  yield* door.server["machines.hello"]({
    machine,
    protocol,
    version: "1.0.0",
    instance: `${machine}-process`,
    capabilities: { ...capabilities, tools },
  });

  return door;
});

/** The real `layerSql` and its neighbours over a `:memory:` store. */
export const layer = (hooks: ServerHooks) =>
  layerSql.pipe(
    Layer.provideMerge(sessionsLayer),
    Layer.provideMerge(CoordinatorsSql.layerSql),
    Layer.provideMerge(hooksLayer),
    Layer.provideMerge(HeldSql.layerSql),
    Layer.provideMerge(WorkSql.layerSql),
    Layer.provideMerge(machinesLayer(hooks)),
  );
