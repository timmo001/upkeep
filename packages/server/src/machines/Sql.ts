/**
 * Machines and the server's end of the worker channel, over the store. The
 * `machines` table holds what each worker said in its hello and how it's
 * placed; whether it's connected and what its load is are live state in
 * `Connections`, and what Upkeep has live on it is counted from the sessions
 * and runs. Forgetting a machine also takes it out of the coordinators' lists
 * and the settings. `layerService`
 * builds `Machines.Service` over that state and `layerChannel` builds
 * `Channel` over the same state. Each connection serves the group it's
 * handed with the handlers from the connecting effect's context (the HTTP
 * route's, in production), so the channel builds before the services whose
 * handlers call workers through it, such as Runs.
 *
 * Each connection gets its own `RpcServer` for that group, so every handler
 * sees that worker's login, and one `RpcClient` for `WorkerRpcs`. `hello` is
 * the only way a connection becomes usable.
 */
import { Authenticated } from "@upkeep/api/auth";
import { WorkerRpcs } from "@upkeep/api/channel";
import { CurrentCaller } from "@upkeep/api/auth";
import type { MachineId } from "@upkeep/api/ids";
import { defaultLoadLimits, type Caller } from "@upkeep/api/infra/Schema";
import { Service as Log } from "@upkeep/api/log/Service";
import {
  Capabilities,
  type Load,
  Machine,
  type MachineLoad,
  MachineNotFound,
  type MachineRef,
  NoMachine,
  type PlaceRequest,
  Placement,
  ProtocolMismatch,
  Restart,
  type SetName,
  type SetPlacement,
  Welcome,
  WrongMachine,
  type Hello,
} from "@upkeep/api/machines/Schema";
import { Service, type PlaceOptions } from "@upkeep/api/machines/Service";
import { announced, awayFor } from "@upkeep/api/machines/away";
import { openLink, makeLinkServer } from "@upkeep/api/mux";
import { protocol } from "@upkeep/api/protocol";
import {
  Clock,
  Context,
  DateTime,
  Effect,
  Exit,
  Layer,
  Option,
  Ref,
  Schedule,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import {
  type Rpc,
  RpcClient,
  RpcSerialization,
  RpcServer,
  type RpcGroup,
} from "effect/rpc";
import { Socket, SocketServer } from "effect/socket";
import { SqlClient } from "effect/sql";
import * as Settings from "../settings/Settings.ts";
import { forCaller } from "../tokens/Authenticated.ts";
import { version } from "../version.ts";
import { Channel, type Served, type WorkerClient } from "./Channel.ts";
import * as Live from "./Connections.ts";
import { heldTo, holdOf, shown } from "./load.ts";
import { Choice, placeWithReason } from "./place.ts";

interface Row {
  readonly id: string;
  readonly version: string;
  readonly protocol: number;
  readonly capabilities: string;
  readonly placement: string;
  readonly last_seen: string;
  readonly instance: string | null;
  readonly started_at: string | null;
  readonly name: string | null;
  readonly restart: string | null;
  readonly away_since: string | null;
  readonly system_bridge: string | null;
  readonly reports_load: number | null;
}

/** What Upkeep has live on each machine now. */
interface Held {
  readonly machine: string;
  readonly held: number;
}

const capabilitiesJson = Schema.fromJsonString(Capabilities);
const placementJson = Schema.fromJsonString(Placement);
const restartJson = Schema.fromJsonString(Restart);
const encodeCapabilities = Schema.encodeSync(capabilitiesJson);
const encodePlacement = Schema.encodeSync(placementJson);
const encodeRestart = Schema.encodeSync(restartJson);
const decodeRestart = Schema.decodeUnknownOption(restartJson);
const decodeMachine = Schema.decodeUnknownSync(Machine);

const defaultPlacement: Placement = {
  lanes: 2,
  takesRuns: true,
  takesSessions: true,
  herdrHome: false,
};

const toMachine = (row: Row, connected: boolean): Machine =>
  decodeMachine({
    id: row.id,
    ...(row.name !== null && { name: row.name }),
    version: row.version,
    protocol: row.protocol,
    capabilities: JSON.parse(row.capabilities),
    placement: JSON.parse(row.placement),
    connected,
    lastSeen: row.last_seen,
    // A machine stored before its start was kept is taken to have started long ago, so it cuts nothing off
    startedAt: row.started_at ?? "1970-01-01T00:00:00.000Z",
    ...(row.restart !== null &&
      Option.isSome(decodeRestart(row.restart)) && {
        restart: JSON.parse(row.restart),
      }),
    // Only a machine that isn't connected is away
    ...(!connected && row.away_since !== null && { awaySince: row.away_since }),
    ...(row.system_bridge !== null && { systemBridge: row.system_bridge }),
  });

const toLoad = ({ reading, verdict }: Live.Reported): Load => ({
  reading,
  state: verdict.state,
  since: DateTime.makeUnsafe(verdict.since),
  ...(verdict.cause !== undefined && { cause: verdict.cause }),
});

export const layerService = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const log = yield* Log;
    const connections = yield* Live.Connections;
    const { settings } = yield* Settings.make;

    /** One placement at a time, so two starts never read the same reservations. */
    const placing = yield* Semaphore.make(1);

    const rowOf = (machine: MachineId) =>
      sql<Row>`SELECT * FROM machines WHERE id = ${machine}`.pipe(
        Effect.map((rows) => rows[0]),
        Effect.orDie,
      );

    const counts = (rows: ReadonlyArray<Held>) =>
      new Map(rows.map((row) => [row.machine, row.held]));

    /** Adds what isn't stored: the load, why it's held, and what Upkeep has live there. */
    const withLive = Effect.gen(function* () {
      const loads = yield* connections.loads;
      const reported = yield* connections.reported;
      const since = yield* connections.since;
      const now = yield* Clock.currentTimeMillis;
      const { loadLimits = defaultLoadLimits } = yield* settings();

      const agents = counts(
        yield* sql<Held>`SELECT machine, COUNT(*) AS held FROM sessions
          WHERE state IN ('starting', 'running', 'waiting', 'compacting')
          AND queued IS NULL
          GROUP BY machine`.pipe(Effect.orDie),
      );

      const runs = counts(
        yield* sql<Held>`SELECT lease_machine AS machine, COUNT(*) AS held FROM runs
          WHERE state IN ('leased', 'running') GROUP BY lease_machine`.pipe(
          Effect.orDie,
        ),
      );

      return (machine: Machine, reportsLoad: boolean): Machine => {
        const load = loads.get(machine.id);

        const hold = machine.connected
          ? holdOf(
              reported.get(machine.id),
              now,
              loadLimits,
              reportsLoad ? since.get(machine.id) : undefined,
              machine.id,
            )
          : undefined;

        return Object.assign({}, machine, {
          agents: agents.get(machine.id) ?? 0,
          runs: runs.get(machine.id) ?? 0,
          ...(load !== undefined && {
            load: Object.assign(toLoad(load), {
              limits: heldTo(load.reading, loadLimits, machine.id),
            }),
          }),
          ...(hold !== undefined && { hold }),
        });
      };
    });

    const all = Effect.gen(function* () {
      const rows = yield* sql<Row>`SELECT * FROM machines ORDER BY id`.pipe(
        Effect.orDie,
      );

      const connected = new Set<string>(yield* connections.connected);
      const live = yield* withLive;

      return rows.map((row) =>
        live(toMachine(row, connected.has(row.id)), row.reports_load === 1),
      );
    });

    const list = Effect.fn("Machines.list")(() => all);

    const get = Effect.fn("Machines.get")(function* (input: MachineRef) {
      const row = yield* rowOf(input.machine);

      if (row === undefined)
        return yield* new MachineNotFound({ machine: input.machine });

      const live = yield* withLive;

      return live(
        toMachine(row, Option.isSome(yield* connections.get(input.machine))),
        row.reports_load === 1,
      );
    });

    const changes = () =>
      // The tick covers what nothing announces: counts, and a reading going stale
      Stream.merge(connections.moved, Stream.tick("10 seconds")).pipe(
        Stream.mapEffect(() => all),
        Stream.changesWith((a, b) => shown(a) === shown(b)),
      );

    const reportLoad = Effect.fn("Machines.reportLoad")(function* (
      reading: MachineLoad,
    ) {
      // The connection's machine is its token's, so no report names one
      const connection = yield* Effect.serviceOption(Live.CurrentConnection);

      if (Option.isNone(connection)) return;

      const { loadLimits = defaultLoadLimits } = yield* settings();

      yield* connections.report(connection.value, reading, loadLimits);
      yield* sql`UPDATE machines SET reports_load = 1
        WHERE id = ${connection.value.machine} AND reports_load IS NULL`.pipe(
        Effect.orDie,
      );
    });

    /** Without a caller or a connection (a call made in process) there's nothing to check or mark. */
    const hello = Effect.fn("Machines.hello")(function* (input: Hello) {
      const caller = yield* Effect.serviceOption(CurrentCaller);
      const connection = yield* Effect.serviceOption(Live.CurrentConnection);

      if (Option.isSome(caller)) {
        const login = caller.value.machine;

        if (login === undefined)
          return yield* Effect.die(
            new Error("A hello arrived on a token with no machine"),
          );

        if (login !== input.machine)
          return yield* new WrongMachine({ login, hello: input.machine });
      }

      if (input.protocol !== protocol)
        return yield* new ProtocolMismatch({
          server: protocol,
          worker: input.protocol,
        });

      const at = yield* DateTime.now;
      const now = DateTime.formatIso(at);
      const before = yield* Ref.make<Row | undefined>(undefined);

      const persist = sql
        .withTransaction(
          Effect.gen(function* () {
            const existing =
              (yield* sql<Row>`SELECT * FROM machines WHERE id = ${input.machine}`)[0];

            // A restart already pending in this process keeps the time it began
            const began =
              existing?.instance === input.instance && existing.restart !== null
                ? Option.map(
                    decodeRestart(existing.restart),
                    (each) => each.since,
                  )
                : Option.none();

            const restart =
              input.restart === undefined
                ? null
                : encodeRestart({
                    ...(input.restart.installed !== undefined && {
                      installed: input.restart.installed,
                    }),
                    ...(input.restart.reason !== undefined && {
                      reason: input.restart.reason,
                    }),
                    ...(input.restart.pausedFor !== undefined && {
                      pausedFor: input.restart.pausedFor,
                    }),
                    since: Option.getOrElse(began, () =>
                      DateTime.makeUnsafe(now),
                    ),
                  });

            yield* sql`INSERT INTO machines (id, version, protocol, capabilities, placement, last_seen, instance, started_at, restart, system_bridge)
              VALUES (${input.machine}, ${input.version}, ${input.protocol}, ${encodeCapabilities(input.capabilities)}, ${encodePlacement(defaultPlacement)}, ${now}, ${input.instance}, ${now}, ${restart}, ${input.systemBridge ?? null})
              ON CONFLICT (id) DO UPDATE SET version = excluded.version, protocol = excluded.protocol,
                capabilities = excluded.capabilities, last_seen = excluded.last_seen,
                started_at = CASE WHEN machines.instance IS excluded.instance THEN machines.started_at ELSE excluded.started_at END,
                instance = excluded.instance, restart = excluded.restart, system_bridge = excluded.system_bridge, away_since = NULL`;

            yield* Ref.set(before, existing);
          }),
        )
        .pipe(Effect.orDie);

      yield* Option.isSome(connection)
        ? connections.ready(connection.value, persist)
        : persist;
      // A hello said again on a live connection announces nothing
      yield* connections.touch;

      const known = yield* Ref.get(before);
      const changed = known === undefined || known.version !== input.version;

      // How long the machine was away, when it's coming back from a dropped link
      const away =
        known?.away_since == null
          ? undefined
          : awayFor(DateTime.makeUnsafe(known.away_since), at);

      yield* log.append({
        kind: "system",
        text:
          input.restart === undefined
            ? `${input.machine} connected (version ${input.version})${away === undefined ? "" : `, away ${away}`}`
            : announced(input.machine, {
                version: input.version,
                restart: input.restart,
              }),
        notable: changed || input.restart !== undefined || away !== undefined,
        level: "info",
      });

      const row = yield* rowOf(input.machine);

      return Welcome.make({
        machine: input.machine,
        serverVersion: version,
        placement:
          row === undefined ? defaultPlacement : toMachine(row, true).placement,
      });
    });

    const setPlacement = Effect.fn("Machines.setPlacement")(function* (
      input: SetPlacement,
    ) {
      const saved = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const row =
              (yield* sql<Row>`SELECT * FROM machines WHERE id = ${input.machine}`)[0];

            if (row === undefined) return undefined;

            const { agents: sent, ...rest } = input.placement;

            const agents =
              sent === undefined
                ? toMachine(row, false).placement.agents
                : (sent ?? undefined);

            const placement: Placement = Object.assign(
              {},
              rest,
              agents !== undefined && { agents },
            );

            yield* sql`UPDATE machines SET placement = ${encodePlacement(placement)} WHERE id = ${input.machine}`;

            if (placement.herdrHome)
              yield* sql`UPDATE machines SET placement = json_set(placement, '$.herdrHome', json('false'))
                WHERE id != ${input.machine}`;

            return placement;
          }),
        )
        .pipe(Effect.orDie);

      if (saved === undefined)
        return yield* new MachineNotFound({ machine: input.machine });

      yield* connections.touch;

      yield* log.append({
        kind: "system",
        text: `Placement of ${input.machine} changed: ${saved.lanes} lanes, ${saved.takesRuns ? "takes runs" : "no runs"}, ${saved.takesSessions ? "takes sessions" : "no sessions"}${saved.herdrHome ? ", Herdr home" : ""}${saved.agents === undefined ? "" : `, up to ${saved.agents} ${saved.agents === 1 ? "agent" : "agents"}`}`,
        notable: true,
        level: "info",
      });

      return yield* get({ machine: input.machine });
    });

    const setName = Effect.fn("Machines.setName")(function* (input: SetName) {
      const name = input.name?.trim() ?? "";

      const changed = yield* sql<{
        id: string;
      }>`UPDATE machines SET name = ${name === "" ? null : name}
        WHERE id = ${input.machine} RETURNING id`.pipe(Effect.orDie);

      if (changed.length === 0)
        return yield* new MachineNotFound({ machine: input.machine });

      yield* connections.touch;

      yield* log.append({
        kind: "system",
        text:
          name === ""
            ? `${input.machine} is shown by its id again`
            : `${input.machine} is now called ${name}`,
        notable: true,
        level: "info",
      });

      return yield* get({ machine: input.machine });
    });

    const placeOn = Effect.fn("Machines.place")(function* (
      request: PlaceRequest,
      live?: ReadonlyMap<MachineId, number>,
      options: PlaceOptions = {},
    ) {
      const { loadLimits = defaultLoadLimits } = yield* settings();

      return yield* placing.withPermit(
        Effect.gen(function* () {
          const machines = yield* all;
          const reserved = yield* connections.reserved;

          const placed = placeWithReason(
            request,
            // As if calm and unheld, with no reservations to fill up
            options.anyLoad === true
              ? machines.map(({ load: _load, hold: _hold, ...rest }) => rest)
              : machines,
            live,
            options.anyLoad === true ? new Map() : reserved,
            loadLimits,
            options.atWork,
          );

          if (!Choice.$is("Placed")(placed))
            return yield* new NoMachine({
              request,
              ...(Choice.$is("Busy")(placed) && { busy: true }),
            });

          if (options.reserve === true)
            yield* connections.reserve(placed.machine);

          return placed.machine;
        }),
      );
    });

    const forget = Effect.fn("Machines.forget")(function* (input: MachineRef) {
      const row = yield* rowOf(input.machine);

      if (row === undefined)
        return yield* new MachineNotFound({ machine: input.machine });

      yield* connections.evict(
        input.machine,
        // Its id goes from every list that names it too, or a coordinator's list couldn't be changed
        sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`DELETE FROM machines WHERE id = ${input.machine}`;
              yield* sql`UPDATE coordinators SET worker_machines = NULLIF(
                  (SELECT json_group_array(value) FROM json_each(coordinators.worker_machines)
                    WHERE value != ${input.machine}), '[]')
                WHERE worker_machines IS NOT NULL`;
              yield* sql`UPDATE settings SET value = json_remove(value, '$.coordinatorMachine')
                WHERE key = 'settings' AND json_extract(value, '$.coordinatorMachine') = ${input.machine}`;
            }),
          )
          .pipe(Effect.orDie),
      );
      yield* connections.touch;
      yield* log.append({
        kind: "system",
        text: `${input.machine} forgotten`,
        notable: true,
        level: "info",
      });
    });

    return Service.of({
      list,
      get,
      hello,
      setPlacement,
      setName,
      place: placeOn,
      release: connections.release,
      forget,
      reportLoad,
      changes,
    });
  }),
).pipe(Layer.provideMerge(Live.layer));

/** Every virtual socket of a link is closed together, so closing the real one is enough. */
const closing = (real: Socket.Socket) =>
  Effect.gen(function* () {
    const writer = yield* real.writer;

    return writer
      .write(new Socket.CloseEvent(1000, "closed by the server"))
      .pipe(Effect.ignore);
  });

const pingEvery = "10 seconds";

/** How long a dropped connection's client keeps answering with `RpcClientError` before it's released. */
const clientGrace = "30 seconds";

export const layerChannel = Layer.effect(
  Channel,
  Effect.gen(function* () {
    const connections = yield* Live.Connections;
    const channelScope = yield* Effect.scope;

    const connect = Effect.fn("Channel.connect")(function* <
      Rpcs extends Rpc.Any,
    >(group: RpcGroup.RpcGroup<Rpcs>, socket: Socket.Socket, caller: Caller) {
      const machine = caller.machine;

      if (machine === undefined) return;

      const handlers = yield* Effect.context<Served<Rpcs>>();
      const number = yield* connections.next;
      const close = yield* closing(socket);
      const opened = yield* Effect.option(openLink(socket, "S"));

      if (Option.isNone(opened)) return;

      const link = opened.value;

      // The client outlives the request's scope by a moment, so a call that
      // was in flight when the link dropped, or is made on a client a caller
      // still holds, fails with `RpcClientError` instead of being interrupted.
      const clientScope = yield* Scope.make();

      const setup = Effect.gen(function* () {
        const clientContext = yield* Layer.buildWithScope(
          RpcClient.layerProtocolSocket({
            retryPolicy: Schedule.recurs(0),
            pingInterval: pingEvery,
            onPingTimeout: close,
          }).pipe(
            Layer.provide(Layer.succeed(Socket.Socket, link.calls)),
            Layer.provide(RpcSerialization.layerJson),
          ),
          clientScope,
        );

        const client: WorkerClient = yield* RpcClient.make(WorkerRpcs).pipe(
          Effect.provideContext(clientContext),
          Scope.provide(clientScope),
        );

        const connection: Live.Connection = {
          number,
          machine,
          client,
          close,
          isOpen: link.isOpen,
        };

        const login = Context.get(
          yield* Layer.build(forCaller(caller)),
          Authenticated,
        );

        const middleware = Authenticated.of((effect, options) =>
          login(
            Effect.provideService(effect, Live.CurrentConnection, connection),
            options,
          ),
        );

        const { server, accept } = yield* makeLinkServer;

        yield* Layer.build(
          RpcServer.layer(group).pipe(
            Layer.provide(RpcServer.layerProtocolSocketServer),
            Layer.provide(Layer.succeed(SocketServer.SocketServer, server)),
            Layer.provide(RpcSerialization.layerJson),
            Layer.provide(
              Layer.succeedContext(
                Context.add(handlers, Authenticated, middleware),
              ),
            ),
          ),
        );

        yield* accept(link);

        return connection;
      }).pipe(
        Effect.onExit((exit) =>
          Exit.isFailure(exit)
            ? Scope.close(clientScope, Exit.void)
            : Effect.void,
        ),
      );

      const connection = yield* setup;

      yield* link.closed.pipe(
        Effect.onExit((exit) =>
          // The server's own end (its scope closing) isn't the worker's link dropping
          connections.closed(connection, Exit.isSuccess(exit)).pipe(
            Effect.andThen(
              Effect.forkIn(
                Effect.sleep(clientGrace).pipe(
                  Effect.andThen(Scope.close(clientScope, Exit.void)),
                  Effect.onInterrupt(() => Scope.close(clientScope, Exit.void)),
                ),
                channelScope,
              ),
            ),
          ),
        ),
      );
    });

    return Channel.of({
      connect,
      worker: (machine) =>
        connections
          .get(machine)
          .pipe(Effect.map(Option.map((connection) => connection.client))),
      connected: connections.connected,
      changes: connections.changes,
    });
  }),
);
