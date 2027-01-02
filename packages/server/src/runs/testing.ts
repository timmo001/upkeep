/**
 * Layers for Runs' tests and Tear model: its real `layerSql` over S1's
 * in-memory store, with the real Log, Work, Held, Coordinators, Infra and
 * Automations (over a temporary wiki folder the fixture writes definitions
 * into), and small stand-ins for Machines and the Channel (in-memory RPC
 * clients that record each `nudge` and `cancelRun`, so a test needs no
 * sockets) and the work-time command. The test clock is set before any
 * service builds, so the 30-second passes aren't woken once for every
 * interval since 1970.
 */
import { BunFileSystem } from "@effect/platform-bun";
import { NotRunningHere, WorkerRpcs } from "@upkeep/api/channel";
import { Definition, type Trigger } from "@upkeep/api/automations/Schema";
import * as Automations from "@upkeep/api/automations/Service";
import { MachineId } from "@upkeep/api/ids";
import { MachineNotFound, type Machine } from "@upkeep/api/machines/Schema";
import * as Machines from "@upkeep/api/machines/Service";
import type { Runner } from "@upkeep/api/sessions/Schema";
import {
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Ref,
  Schema,
  Scope,
  Sink,
  Stream,
  SubscriptionRef,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import { RpcTest } from "effect/rpc";
import { layer as hooksLayer } from "../automations/Hooks.ts";
import { layerSql as automationsLayer } from "../automations/Sql.ts";
import { testLayer as coordinatorsLayer } from "../coordinators/testing.ts";
import { Channel, type WorkerClient } from "../machines/Channel.ts";
import { layerMemory as infraLayer } from "../settings/testing.ts";
import { layerSql } from "./Sql.ts";
import { definitionOf } from "./fixtures.ts";
import { layerFrom as calendarLayer } from "./WorkTimeCalendar.ts";
import { TestClock } from "effect/testing";
import * as Config from "../store/Config.ts";

/** A Monday at midday, in work time, in the test configuration's UTC zone. */
export const start = Date.parse("2026-12-14T12:00:00.000Z");

const encodeDefinition = Schema.encodeSync(Definition);

const triggerKeys = {
  Schedule: "schedule",
  GitHub: "github",
  Upkeep: "upkeep",
  ByHand: "by-hand",
} satisfies Record<Trigger["_tag"], string>;

/**
 * `definition` as the wiki file S6 parses: its triggers and steps as
 * single-key maps, in front matter written as JSON (which is YAML), with
 * `enabled` as the file's own switch.
 */
const fileOf = (definition: Definition, enabled: boolean) => {
  const encoded = encodeDefinition(definition);

  const front = {
    ...encoded,
    enabled,
    triggers: encoded.triggers.map(({ _tag, ...settings }) => ({
      [triggerKeys[_tag]]: settings,
    })),
    steps: encoded.steps.map(({ _tag, ...settings }) => ({
      [_tag]: settings,
    })),
  };

  return `---\n${JSON.stringify(front)}\n---\n`;
};

export { definitionOf };

export interface ConnectOptions {
  readonly steps?: ReadonlyArray<string>;
  readonly runners?: ReadonlyArray<Runner>;
  readonly lanes?: number;
  readonly takesRuns?: boolean;
  /** The worker came back as a new process, not as the one whose link dropped. */
  readonly restarted?: boolean;
}

interface Connection {
  readonly machine: Machine;
  readonly client: WorkerClient | undefined;
}

/** What a test drives: the stand-ins' state, and what they recorded. */
export class Fixture extends Context.Service<
  Fixture,
  {
    /** Writes an automation's wiki file and reloads; `enabled` is the file's switch, the definition's own when left out. */
    readonly put: (
      definition: Definition,
      enabled?: boolean,
    ) => Effect.Effect<void>;
    readonly connect: (
      machine: string,
      options?: ConnectOptions,
    ) => Effect.Effect<void>;
    readonly disconnect: (machine: string) => Effect.Effect<void>;
    /** Sets a connected machine's load and hold, and says the list changed. */
    readonly report: (
      machine: string,
      state: Pick<Machine, "load" | "hold">,
    ) => Effect.Effect<void>;
    /** The machines nudged, in order. */
    readonly nudges: Effect.Effect<ReadonlyArray<string>>;
    /** The machines asked to cancel a run, in order. */
    readonly cancels: Effect.Effect<ReadonlyArray<string>>;
    /** What a connected worker answers `worker.cancelRun` with. */
    readonly cancelAnswer: Ref.Ref<"cancelled" | "not-running">;
    /** What the work-time command prints, or nothing for it to fail. */
    readonly leave: Ref.Ref<Option.Option<string>>;
    /** The work-time command's exit code, 0 by default. */
    readonly leaveExit: Ref.Ref<number>;
  }
>()("@upkeep/server/runs/testing/Fixture") {}

const unused = () => Effect.die("not used by Runs");

const handlers = (
  machine: string,
  nudges: Ref.Ref<ReadonlyArray<string>>,
  cancels: Ref.Ref<ReadonlyArray<string>>,
  cancelAnswer: Ref.Ref<"cancelled" | "not-running">,
) =>
  WorkerRpcs.toLayer({
    "worker.describe": unused,
    "worker.nudge": () => Ref.update(nudges, (all) => [...all, machine]),
    "worker.cancelRun": (input) =>
      Ref.update(cancels, (all) => [...all, machine]).pipe(
        Effect.andThen(Ref.get(cancelAnswer)),
        Effect.flatMap((answer) =>
          answer === "cancelled"
            ? Effect.void
            : Effect.fail(new NotRunningHere({ run: input.run })),
        ),
      ),
    "worker.followRun": () => Stream.die("not used by Runs"),
    "worker.startSession": unused,
    "worker.message": unused,
    "worker.catalog": unused,
    "worker.command": unused,
    "worker.transcript": unused,
    "worker.transcriptMessage": unused,
    "worker.followSession": () => Stream.die("not used by Runs"),
    "worker.compact": unused,
    "worker.stopSession": unused,
    "worker.stopLeft": unused,
    "worker.interruptSession": unused,
    "worker.stopScript": unused,
    "worker.renameSession": unused,
    "worker.focusSession": unused,
    "worker.models": unused,
    "worker.setSessionModel": unused,
    "worker.checkMove": unused,
    "worker.packSession": unused,
    "worker.unpackSession": unused,
    "worker.notify": unused,
    "worker.inboxSend": unused,
    "worker.inboxWithdraw": unused,
    "worker.selfUpdate": unused,
    "worker.scanRepos": unused,
    "worker.gatherPull": unused,
  } satisfies Parameters<typeof WorkerRpcs.toLayer>[0]);

export const standIns = Layer.effectContext(
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const fs = yield* FileSystem.FileSystem;
    const { wikiDir } = yield* Config.ServerConfig;
    const automations = yield* Automations.Service;

    const connections = yield* Ref.make<ReadonlyMap<string, Connection>>(
      new Map(),
    );

    const nudges = yield* Ref.make<ReadonlyArray<string>>([]);
    const cancels = yield* Ref.make<ReadonlyArray<string>>([]);
    const seen = yield* SubscriptionRef.make<ReadonlyArray<Machine>>([]);

    const cancelAnswer = yield* Ref.make<"cancelled" | "not-running">(
      "cancelled",
    );

    const leave = yield* Ref.make<Option.Option<string>>(Option.none());
    const leaveExit = yield* Ref.make(0);

    const fixture = Fixture.of({
      put: (definition, enabled) =>
        fs
          .writeFileString(
            `${wikiDir}/automations/${definition.id}.md`,
            fileOf(definition, enabled ?? definition.enabled),
          )
          .pipe(
            Effect.andThen(automations.reload()),
            Effect.flatMap((reloaded) =>
              reloaded.invalid.length === 0
                ? Effect.void
                : Effect.die(
                    `${definition.id} doesn't parse: ${JSON.stringify(reloaded.invalid)}`,
                  ),
            ),
            Effect.orDie,
          ),
      connect: (machine, options = {}) =>
        Effect.gen(function* () {
          const id = MachineId.make(machine);

          const client = yield* RpcTest.makeClient(WorkerRpcs).pipe(
            Effect.provide(handlers(machine, nudges, cancels, cancelAnswer)),
            Scope.provide(scope),
          );

          const now = yield* DateTime.now;
          const before = (yield* Ref.get(connections)).get(machine);

          const record: Machine = {
            id,
            version: "0.0.0",
            protocol: 15,
            capabilities: {
              os: "linux",
              arch: "x64",
              runners: options.runners ?? ["headless"],
              tools: [],
              steps: options.steps ?? [],
            },
            placement: {
              lanes: options.lanes ?? 2,
              takesRuns: options.takesRuns ?? true,
              takesSessions: true,
              herdrHome: false,
            },
            connected: true,
            lastSeen: now,
            startedAt:
              options.restarted === true || before === undefined
                ? now
                : before.machine.startedAt,
          };

          yield* Ref.update(connections, (all) =>
            new Map(all).set(machine, { machine: record, client }),
          );
        }),
      disconnect: (machine) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;

          yield* Ref.update(connections, (all) => {
            const next = new Map(all);
            const known = next.get(machine);

            if (known !== undefined)
              next.set(machine, {
                machine: Object.assign({}, known.machine, {
                  connected: false,
                  lastSeen: now,
                }),
                client: undefined,
              });

            return next;
          });
        }),
      nudges: Ref.get(nudges),
      report: (machine, state) =>
        Ref.updateAndGet(connections, (all) => {
          const next = new Map(all);
          const known = next.get(machine);

          if (known !== undefined) {
            const { load: _load, hold: _hold, ...rest } = known.machine;

            next.set(machine, {
              machine: Object.assign(rest, state),
              client: known.client,
            });
          }

          return next;
        }).pipe(
          Effect.flatMap((all) =>
            SubscriptionRef.set(
              seen,
              [...all.values()].map((entry) => entry.machine),
            ),
          ),
        ),
      cancels: Ref.get(cancels),
      cancelAnswer,
      leave,
      leaveExit,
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
      setName: unused,
      place: unused,
      release: unused,
      forget: unused,
      reportLoad: unused,
      changes: () => SubscriptionRef.changes(seen),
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
      changes: Stream.empty,
    });

    return Context.make(Fixture, fixture).pipe(
      Context.add(Machines.Service, machinesService),
      Context.add(Channel, channelService),
    );
  }),
);

/** The work-time command's stand-in: its output comes from `Fixture.leave`. */
const spawner = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const { leave, leaveExit } = yield* Fixture;

    return ChildProcessSpawner.make(() =>
      Effect.gen(function* () {
        const output = yield* Ref.get(leave);
        const code = yield* Ref.get(leaveExit);

        if (Option.isNone(output))
          return yield* Effect.die("the work-time command failed");

        const bytes = new TextEncoder().encode(output.value);

        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
          exitStatus: unused(),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.make(bytes),
          stderr: Stream.empty,
          all: Stream.make(bytes),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );
  }),
);

export interface Options {
  /** The work-time command; leave isn't asked without one. */
  readonly command?: string;
  /** Where the test clock starts; a Monday at midday by default. */
  readonly now?: number;
  readonly hold?: boolean;
}

/**
 * Everything Runs' `layerSql` needs and the `Fixture` to drive it, over a
 * fresh temporary wiki folder and a test clock set to `options.now` before
 * any service builds. The Tear model builds Runs over this more than once to
 * simulate a restart.
 */
export const baseLayer = (options: Options = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const wikiDir = yield* fs.makeTempDirectoryScoped();

      yield* fs.makeDirectory(`${wikiDir}/automations`, { recursive: true });

      return calendarLayer(options.command).pipe(
        Layer.provideMerge(spawner),
        Layer.provideMerge(standIns),
        Layer.provideMerge(automationsLayer),
        Layer.provideMerge(
          Config.layerTest({ hold: options.hold ?? false, wikiDir }),
        ),
        Layer.provideMerge(hooksLayer),
        Layer.provideMerge(infraLayer),
        Layer.provideMerge(coordinatorsLayer),
        Layer.provideMerge(
          Layer.effectDiscard(TestClock.setTime(options.now ?? start)),
        ),
        Layer.provideMerge(TestClock.layer()),
      );
      // oxlint-disable-next-line timmo-effect/no-ordie-in-service-construction
    }).pipe(Effect.orDie),
  ).pipe(Layer.provideMerge(BunFileSystem.layer));

/** Runs' `layerSql` over `baseLayer`, with all of it exposed. */
export const layer = (options: Options = {}) =>
  layerSql.pipe(Layer.provideMerge(baseLayer(options)));
