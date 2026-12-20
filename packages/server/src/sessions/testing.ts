/**
 * Layers for Sessions' and Live's tests and Tear model: their real services
 * over S1's `:memory:` store, with the real Log, Work, Held, Coordinators,
 * Infra, Runs and Checks, and one stand-in worker: Machines and the Channel
 * over in-process `WorkerRpcs` clients that start, message, compact and stop
 * sessions, recording each call. A test or model drives which machines are
 * connected, and makes the next calls fail as a dropped link would. The test
 * clock is set before any service builds, by Runs' base layer.
 */
import { NotRunningHere, RunnerFailed, WorkerRpcs } from "@upkeep/api/channel";
import { CoordinatorId, MachineId, SessionId } from "@upkeep/api/ids";
import { MachineNotFound, type Machine } from "@upkeep/api/machines/Schema";
import { NoMachine } from "@upkeep/api/machines/Schema";
import * as Machines from "@upkeep/api/machines/Service";
import {
  MoveStepFailed,
  type PackRequest,
  type UnpackRequest,
} from "@upkeep/api/moves/Schema";
import {
  Profile,
  type Runner,
  type Session,
  type TranscriptMessage,
} from "@upkeep/api/sessions/Schema";
import {
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  PubSub,
  Ref,
  Schema,
  Scope,
  Stream,
} from "effect";
import { RpcClientError, RpcTest } from "effect/rpc";
import { layerSql as checksLayer } from "../checks/Sql.ts";
import {
  Channel,
  type Change,
  type WorkerClient,
} from "../machines/Channel.ts";
import { place } from "../machines/place.ts";
import * as RunsTesting from "../runs/testing.ts";
import { layerSql } from "./Sql.ts";

export { start } from "../runs/testing.ts";

export type { Options } from "../runs/testing.ts";

export interface ConnectOptions {
  readonly runners?: ReadonlyArray<Runner>;
  readonly lanes?: number;
  readonly takesSessions?: boolean;
  /** The tools the machine says it has, such as `opencode` for a machine a session can move to. */
  readonly tools?: ReadonlyArray<string>;
}

export interface Delivery {
  readonly machine: string;
  readonly key: string;
  readonly session: string;
  readonly message: string;
  readonly attachments?: ReadonlyArray<{ readonly name: string }> | undefined;
  readonly steer?: boolean | undefined;
}

interface Connection {
  readonly machine: Machine;
  readonly client: WorkerClient | undefined;
}

const droppedLink = () =>
  new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({
      message: "the link dropped",
      cause: "the link dropped",
    }),
  });

/** What a test drives: the stand-in worker's state, and what it recorded. */
export class Fixture extends Context.Service<
  Fixture,
  {
    readonly connect: (
      machine: string,
      options?: ConnectOptions,
    ) => Effect.Effect<void>;
    readonly disconnect: (machine: string) => Effect.Effect<void>;
    /** The next this many `startSession` and `message` calls fail as a dropped link does. */
    readonly drop: Ref.Ref<number>;
    /** `startSession` fails `RunnerFailed` while this is set. */
    readonly runnerFails: Ref.Ref<boolean>;
    /** Every `worker.message` call that reached a worker, dropped or not, by key. */
    readonly attempts: Effect.Effect<ReadonlyArray<string>>;
    /** Every `worker.startSession` call, dropped or not, by key. */
    readonly startAttempts: Effect.Effect<ReadonlyArray<string>>;
    /** What a worker delivered: a repeated key is delivered once. */
    readonly delivered: Effect.Effect<ReadonlyArray<Delivery>>;
    /** Sessions started, by key. */
    readonly started: Effect.Effect<
      ReadonlyArray<{ readonly key: string; readonly session: string }>
    >;
    /** The `brief` each start was given, in order. */
    readonly briefs: Effect.Effect<ReadonlyArray<string | undefined>>;
    readonly compacts: Effect.Effect<ReadonlyArray<string>>;
    readonly stops: Effect.Effect<ReadonlyArray<string>>;
    /** The sessions whose turn a worker was asked to stop, leaving them open. */
    readonly interrupts: Effect.Effect<ReadonlyArray<string>>;
    /** A session the worker runs, though the server didn't start it, as for a linked session. */
    readonly adopt: (machine: string, session: string) => Effect.Effect<void>;
    /** The worker no longer runs this session: calls for it fail `NotRunningHere`. */
    readonly forget: (session: string) => Effect.Effect<void>;
    readonly transcript: Ref.Ref<ReadonlyArray<TranscriptMessage>>;
    /** Every `worker.packSession` call, by the machine it reached. */
    readonly packs: Effect.Effect<
      ReadonlyArray<{ readonly machine: string } & PackRequest>
    >;
    /** Every `worker.unpackSession` call, by the machine it reached. */
    readonly unpacks: Effect.Effect<
      ReadonlyArray<{ readonly machine: string } & UnpackRequest>
    >;
    /** `packSession` fails with this reason while it's set. */
    readonly packFails: Ref.Ref<string | undefined>;
    /** `unpackSession` fails with this reason while it's set. */
    readonly unpackFails: Ref.Ref<string | undefined>;
    /** What the workers were asked to do for moves, in order: `pack`, `unpack` and `stop`, each with its machine and session. */
    readonly events: Effect.Effect<ReadonlyArray<string>>;
  }
>()("@upkeep/server/sessions/testing/Fixture") {}

const unused = () => Effect.die("not used by Sessions");

export const standIns = Layer.effectContext(
  Effect.gen(function* () {
    const scope = yield* Effect.scope;

    const connections = yield* Ref.make<ReadonlyMap<string, Connection>>(
      new Map(),
    );

    const running = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

    const starts = yield* Ref.make<
      ReadonlyMap<
        string,
        { readonly session: string; readonly machine: string }
      >
    >(new Map());

    const briefs = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
    const attempts = yield* Ref.make<ReadonlyArray<string>>([]);
    const startAttempts = yield* Ref.make<ReadonlyArray<string>>([]);
    const delivered = yield* Ref.make<ReadonlyArray<Delivery>>([]);
    const compacts = yield* Ref.make<ReadonlyArray<string>>([]);
    const stops = yield* Ref.make<ReadonlyArray<string>>([]);
    const interrupts = yield* Ref.make<ReadonlyArray<string>>([]);
    const drop = yield* Ref.make(0);
    const runnerFails = yield* Ref.make(false);

    const transcript = yield* Ref.make<ReadonlyArray<TranscriptMessage>>([]);

    const packs = yield* Ref.make<
      ReadonlyArray<{ readonly machine: string } & PackRequest>
    >([]);

    const unpacks = yield* Ref.make<
      ReadonlyArray<{ readonly machine: string } & UnpackRequest>
    >([]);

    const packFails = yield* Ref.make<string | undefined>(undefined);
    const unpackFails = yield* Ref.make<string | undefined>(undefined);
    const events = yield* Ref.make<ReadonlyArray<string>>([]);

    const changes = yield* Effect.acquireRelease(
      PubSub.unbounded<Change>(),
      PubSub.shutdown,
    );

    const hereOrGone = (machine: string, session: string) =>
      Ref.get(running).pipe(
        Effect.flatMap((all) =>
          all.get(session) === machine
            ? Effect.void
            : Effect.fail(
                new NotRunningHere({ session: SessionId.make(session) }),
              ),
        ),
      );

    const handlers = (machine: string) =>
      WorkerRpcs.toLayer({
        "worker.describe": unused,
        "worker.nudge": unused,
        "worker.cancelRun": unused,
        "worker.followRun": () => Stream.die("not used by Sessions"),
        "worker.startSession": ({ key, spec, brief }) =>
          Effect.gen(function* () {
            if (yield* Ref.get(runnerFails))
              return yield* new RunnerFailed({ message: "OpenCode is down" });

            const known = (yield* Ref.get(starts)).get(key);

            const id =
              known?.session ??
              `ses_w${(yield* Ref.get(starts)).size + 1}_${machine}`;

            if (known === undefined) {
              yield* Ref.update(starts, (all) =>
                new Map(all).set(key, { session: id, machine }),
              );
              yield* Ref.update(running, (all) =>
                new Map(all).set(id, machine),
              );
              yield* Ref.update(briefs, (all) => [...all, brief]);
            }

            const session: Session = {
              id: SessionId.make(id),
              title: spec.title,
              role: spec.role,
              owner: {
                coordinator: spec.coordinator ?? CoordinatorId.make("general"),
              },
              why: spec.why,
              profile: Profile.make("stand-in/worker"),
              machine: MachineId.make(machine),
              runner: spec.runner ?? "headless",
              directory: spec.directory ?? "/work",
              state: "running",
              startedAt: yield* DateTime.now,
            };

            return session;
          }),
        "worker.message": ({ key, session, message, attachments, steer }) =>
          Effect.gen(function* () {
            yield* Ref.update(attempts, (all) => [...all, key]);
            yield* hereOrGone(machine, session);

            const sent = yield* Ref.get(delivered);

            if (sent.some((delivery) => delivery.key === key)) return;

            yield* Ref.set(delivered, [
              ...sent,
              { machine, key, session, message, attachments, steer },
            ]);
          }),
        "worker.transcript": ({ session }) =>
          hereOrGone(machine, session).pipe(
            Effect.andThen(Ref.get(transcript)),
            Effect.map((messages) => ({ session, messages })),
          ),
        "worker.followSession": ({ session }) =>
          Stream.unwrap(
            hereOrGone(machine, session).pipe(
              Effect.andThen(Ref.get(transcript)),
              Effect.map(Stream.fromIterable),
            ),
          ),
        "worker.compact": ({ session }) =>
          hereOrGone(machine, session).pipe(
            Effect.andThen(Ref.update(compacts, (all) => [...all, session])),
          ),
        "worker.stopSession": ({ session }) =>
          hereOrGone(machine, session).pipe(
            Effect.andThen(Ref.update(stops, (all) => [...all, session])),
            Effect.andThen(
              Ref.update(events, (all) => [
                ...all,
                `stop ${machine} ${session}`,
              ]),
            ),
            Effect.andThen(
              Ref.update(running, (all) => {
                const next = new Map(all);

                next.delete(session);

                return next;
              }),
            ),
          ),
        "worker.interruptSession": ({ session }) =>
          hereOrGone(machine, session).pipe(
            Effect.andThen(Ref.update(interrupts, (all) => [...all, session])),
          ),
        "worker.notify": unused,
        "worker.inboxSend": unused,
        "worker.inboxWithdraw": unused,
        "worker.selfUpdate": unused,
        "worker.packSession": ({ move, session, members }) =>
          Effect.gen(function* () {
            yield* Ref.update(packs, (all) => [
              ...all,
              { machine, move, session, members },
            ]);

            const failure = yield* Ref.get(packFails);

            if (failure !== undefined)
              return yield* new MoveStepFailed({ message: failure });

            const ids = [session, ...members];

            for (const id of ids)
              yield* hereOrGone(machine, id).pipe(
                Effect.tapError(Effect.logError),
                Effect.mapError(
                  () =>
                    new MoveStepFailed({
                      message: `${id} isn't on ${machine}`,
                    }),
                ),
              );

            yield* Ref.update(events, (all) => [
              ...all,
              ...ids.map((id) => `pack ${machine} ${id}`),
            ]);

            return {
              sessions: ids.map((id, index) => ({
                id,
                parent: index === 0 ? null : session,
                title: `Session ${id}`,
                directory: "/work",
                running: false,
                transcript: { info: { id }, messages: [] },
              })),
              folders: [{ _tag: "Plain" as const, directory: "/work" }],
            };
          }),
        "worker.unpackSession": ({ move, session, from, pack }) =>
          Effect.gen(function* () {
            yield* Ref.update(unpacks, (all) => [
              ...all,
              { machine, move, session, from, pack },
            ]);

            const failure = yield* Ref.get(unpackFails);

            if (failure !== undefined)
              return yield* new MoveStepFailed({ message: failure });

            yield* Ref.update(events, (all) => [
              ...all,
              ...pack.sessions.map((each) => `unpack ${machine} ${each.id}`),
            ]);

            return {
              sessions: pack.sessions.map((each) => ({
                id: each.id,
                directory: `/landed/${each.id}`,
              })),
            };
          }),
      } satisfies Parameters<typeof WorkerRpcs.toLayer>[0]);

    /** The client, but its next calls to start or message a session fail as a dropped link does while `drop` is above 0. */
    const flaky = (client: WorkerClient): WorkerClient => {
      const dropped = Effect.gen(function* () {
        const left = yield* Ref.get(drop);

        if (left <= 0) return false;

        yield* Ref.set(drop, left - 1);

        return true;
      });

      return {
        ...client,
        "worker.startSession": (input, options) =>
          Ref.update(startAttempts, (all) => [...all, input.key]).pipe(
            Effect.andThen(dropped),
            Effect.flatMap((failed) =>
              failed
                ? Effect.fail(droppedLink())
                : client["worker.startSession"](input, options),
            ),
          ),
        "worker.message": (input, options) =>
          dropped.pipe(
            Effect.flatMap((failed) =>
              failed
                ? Ref.update(attempts, (all) => [...all, input.key]).pipe(
                    Effect.andThen(Effect.fail(droppedLink())),
                  )
                : client["worker.message"](input, options),
            ),
          ),
      };
    };

    const fixture = Fixture.of({
      connect: (machine, options = {}) =>
        Effect.gen(function* () {
          const id = MachineId.make(machine);

          const client = yield* RpcTest.makeClient(WorkerRpcs).pipe(
            Effect.provide(handlers(machine)),
            Scope.provide(scope),
          );

          const now = yield* DateTime.now;

          const record: Machine = {
            id,
            version: "0.0.0",
            protocol: 15,
            capabilities: {
              os: "linux",
              arch: "x64",
              runners: options.runners ?? ["headless"],
              tools: options.tools ?? [],
              steps: [],
            },
            placement: {
              lanes: options.lanes ?? 2,
              takesRuns: true,
              takesSessions: options.takesSessions ?? true,
              herdrHome: false,
            },
            connected: true,
            lastSeen: now,
            startedAt: now,
          };

          yield* Ref.update(connections, (all) =>
            new Map(all).set(machine, {
              machine: record,
              client: flaky(client),
            }),
          );
          yield* PubSub.publish(changes, { machine: id, connected: true });
        }),
      disconnect: (machine) =>
        Effect.gen(function* () {
          yield* Ref.update(connections, (all) => {
            const next = new Map(all);
            const known = next.get(machine);

            if (known !== undefined)
              next.set(machine, {
                machine: Object.assign({}, known.machine, { connected: false }),
                client: undefined,
              });

            return next;
          });
          yield* PubSub.publish(changes, {
            machine: MachineId.make(machine),
            connected: false,
          });
        }),
      drop,
      runnerFails,
      attempts: Ref.get(attempts),
      startAttempts: Ref.get(startAttempts),
      delivered: Ref.get(delivered),
      started: Ref.get(starts).pipe(
        Effect.map((all) =>
          [...all.entries()].map(([key, { session }]) => ({ key, session })),
        ),
      ),
      briefs: Ref.get(briefs),
      compacts: Ref.get(compacts),
      stops: Ref.get(stops),
      interrupts: Ref.get(interrupts),
      adopt: (machine, session) =>
        Ref.update(running, (all) => new Map(all).set(session, machine)),
      forget: (session) =>
        Ref.update(running, (all) => {
          const next = new Map(all);

          next.delete(session);

          return next;
        }),
      transcript,
      packs: Ref.get(packs),
      unpacks: Ref.get(unpacks),
      packFails,
      unpackFails,
      events: Ref.get(events),
    });

    const machinesService = Machines.Service.of({
      list: () =>
        Ref.get(connections).pipe(
          Effect.map((all) =>
            [...all.values()]
              .map((entry) => entry.machine)
              .toSorted((a, b) => a.id.localeCompare(b.id)),
          ),
        ),
      get: (input) =>
        Ref.get(connections).pipe(
          Effect.map((all) => all.get(input.machine)),
          Effect.flatMap((found) =>
            found === undefined
              ? Effect.fail(new MachineNotFound({ machine: input.machine }))
              : Effect.succeed(found.machine),
          ),
        ),
      hello: unused,
      setPlacement: unused,
      place: (request) =>
        Ref.get(connections).pipe(
          Effect.map((all) =>
            place(
              request,
              [...all.values()].map((entry) => entry.machine),
            ),
          ),
          Effect.flatMap((placed) =>
            placed === undefined
              ? Effect.fail(new NoMachine({ request }))
              : Effect.succeed(placed),
          ),
        ),
      forget: (input) =>
        Ref.get(connections).pipe(
          Effect.flatMap((all) =>
            all.has(input.machine)
              ? Ref.set(
                  connections,
                  new Map([...all].filter(([key]) => key !== input.machine)),
                )
              : Effect.fail(new MachineNotFound({ machine: input.machine })),
          ),
        ),
    });

    const channelService = Channel.of({
      connect: unused,
      worker: (machine) =>
        Ref.get(connections).pipe(
          Effect.map((all) => Option.fromNullishOr(all.get(machine)?.client)),
        ),
      connected: Ref.get(connections).pipe(
        Effect.map((all) =>
          [...all.values()].flatMap((entry) =>
            entry.machine.connected ? [entry.machine.id] : [],
          ),
        ),
      ),
      changes: Stream.fromPubSub(changes),
    });

    return Context.make(Fixture, fixture).pipe(
      Context.add(Machines.Service, machinesService),
      Context.add(Channel, channelService),
    );
  }),
);

/** The `Schema` the tests decode ids with when they need one. */
export const sessionId = Schema.decodeUnknownSync(SessionId);

/**
 * Sessions' `layerSql` over its stand-in worker, the real Checks and
 * `RunsTesting.layer`, which brings the real Runs, Log, Work, Held,
 * Coordinators and Infra, all exposed. `Fixture` drives the machines.
 */
export const layer = (options: RunsTesting.Options = {}) =>
  layerSql.pipe(
    Layer.provideMerge(standIns),
    Layer.provideMerge(checksLayer),
    Layer.provideMerge(RunsTesting.layer(options)),
  );
