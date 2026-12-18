/**
 * Layers for Runs' tests and Tear model: its real `layerSql` over S1's
 * in-memory store, with the real Log, Work, Held, Coordinators and Infra, and
 * small stand-ins for the services that merge beside it in the same wave:
 * Automations (definitions kept in memory, `get` asking the hooks for times
 * as the real one does), Machines and the Channel (in-memory RPC clients that
 * record each `nudge` and `cancelRun`), and the work-time command. The test
 * clock is set before any service builds, so the 30-second passes aren't
 * woken once for every interval since 1970.
 */
import { NotRunningHere, WorkerRpcs } from "@upkeep/api/channel";
import {
  Automation,
  AutomationNotFound,
  type Definition,
} from "@upkeep/api/automations/Schema";
import * as Automations from "@upkeep/api/automations/Service";
import { MachineId, type AutomationId } from "@upkeep/api/ids";
import { MachineNotFound, type Machine } from "@upkeep/api/machines/Schema";
import * as Machines from "@upkeep/api/machines/Service";
import type { Runner } from "@upkeep/api/sessions/Schema";
import {
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Ref,
  Schema,
  Scope,
  Stream,
} from "effect";
import { ChildProcessSpawner } from "effect/process";
import { RpcTest } from "effect/rpc";
import { AutomationHooks, layer as hooksLayer } from "../automations/Hooks.ts";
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

const decodeAutomation = Schema.decodeUnknownSync(Automation);

export { definitionOf };

export interface ConnectOptions {
  readonly steps?: ReadonlyArray<string>;
  readonly runners?: ReadonlyArray<Runner>;
  readonly lanes?: number;
  readonly takesRuns?: boolean;
}

interface Connection {
  readonly machine: Machine;
  readonly client: WorkerClient | undefined;
}

interface Stored {
  readonly definition: Definition;
  readonly enabled: boolean;
}

/** What a test drives: the stand-ins' state, and what they recorded. */
export class Fixture extends Context.Service<
  Fixture,
  {
    /** Adds or replaces an automation; `enabled` is the live switch, the definition's own when left out. */
    readonly put: (
      definition: Definition,
      enabled?: boolean,
    ) => Effect.Effect<void>;
    readonly remove: (id: AutomationId) => Effect.Effect<void>;
    readonly connect: (
      machine: string,
      options?: ConnectOptions,
    ) => Effect.Effect<void>;
    readonly disconnect: (machine: string) => Effect.Effect<void>;
    /** The machines nudged, in order. */
    readonly nudges: Effect.Effect<ReadonlyArray<string>>;
    /** The machines asked to cancel a run, in order. */
    readonly cancels: Effect.Effect<ReadonlyArray<string>>;
    /** What a connected worker answers `worker.cancelRun` with. */
    readonly cancelAnswer: Ref.Ref<"cancelled" | "not-running">;
    /** What the work-time command prints, or nothing for it to fail. */
    readonly leave: Ref.Ref<Option.Option<string>>;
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
    "worker.transcript": unused,
    "worker.followSession": () => Stream.die("not used by Runs"),
    "worker.compact": unused,
    "worker.stopSession": unused,
    "worker.notify": unused,
    "worker.inboxSend": unused,
    "worker.inboxWithdraw": unused,
    "worker.selfUpdate": unused,
  } satisfies Parameters<typeof WorkerRpcs.toLayer>[0]);

export const standIns = Layer.effectContext(
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const hooks = yield* AutomationHooks;
    const stored = yield* Ref.make<ReadonlyMap<string, Stored>>(new Map());

    const connections = yield* Ref.make<ReadonlyMap<string, Connection>>(
      new Map(),
    );

    const nudges = yield* Ref.make<ReadonlyArray<string>>([]);
    const cancels = yield* Ref.make<ReadonlyArray<string>>([]);

    const cancelAnswer = yield* Ref.make<"cancelled" | "not-running">(
      "cancelled",
    );

    const leave = yield* Ref.make<Option.Option<string>>(Option.none());

    const automation = Effect.fnUntraced(function* (entry: Stored) {
      const times = yield* hooks.times(entry.definition.id);

      const base = {
        definition: entry.definition,
        path: `automations/${entry.definition.id}`,
        spec: `spec-${entry.definition.id}`,
        enabled: entry.enabled,
      };

      return decodeAutomation({
        ...base,
        ...(times.lastRun !== undefined && {
          lastRun: DateTime.formatIso(times.lastRun),
        }),
        ...(times.nextRun !== undefined && {
          nextRun: DateTime.formatIso(times.nextRun),
        }),
      });
    });

    const fixture = Fixture.of({
      put: (definition, enabled) =>
        Ref.update(stored, (all) =>
          new Map(all).set(definition.id, {
            definition,
            enabled: enabled ?? definition.enabled,
          }),
        ),
      remove: (id) =>
        Ref.update(stored, (all) => {
          const next = new Map(all);

          next.delete(id);

          return next;
        }),
      connect: (machine, options = {}) =>
        Effect.gen(function* () {
          const id = MachineId.make(machine);

          const client = yield* RpcTest.makeClient(WorkerRpcs).pipe(
            Effect.provide(handlers(machine, nudges, cancels, cancelAnswer)),
            Scope.provide(scope),
          );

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
            lastSeen: yield* DateTime.now,
          };

          yield* Ref.update(connections, (all) =>
            new Map(all).set(machine, { machine: record, client }),
          );
        }),
      disconnect: (machine) =>
        Ref.update(connections, (all) => {
          const next = new Map(all);
          const known = next.get(machine);

          if (known !== undefined)
            next.set(machine, {
              machine: Object.assign({}, known.machine, { connected: false }),
              client: undefined,
            });

          return next;
        }),
      nudges: Ref.get(nudges),
      cancels: Ref.get(cancels),
      cancelAnswer,
      leave,
    });

    const automationsService = Automations.Service.of({
      list: (filter) =>
        Ref.get(stored).pipe(
          Effect.flatMap((all) =>
            Effect.forEach([...all.values()], automation),
          ),
          Effect.map((all) =>
            all.filter(
              (found) =>
                (filter.enabled === undefined ||
                  found.enabled === filter.enabled) &&
                (filter.coordinator === undefined ||
                  found.definition.coordinator === filter.coordinator),
            ),
          ),
        ),
      get: (input) =>
        Ref.get(stored).pipe(
          Effect.map((all) => all.get(input.automation)),
          Effect.flatMap((found) =>
            found === undefined
              ? Effect.fail(
                  new AutomationNotFound({
                    automation: input.automation,
                  }),
                )
              : automation(found),
          ),
        ),
      setEnabled: (input) =>
        Ref.get(stored).pipe(
          Effect.flatMap((all) => {
            const found = all.get(input.automation);

            if (found === undefined)
              return Effect.fail(
                new AutomationNotFound({
                  automation: input.automation,
                }),
              );

            const next = { ...found, enabled: input.enabled };

            return Ref.update(stored, (current) =>
              new Map(current).set(input.automation, next),
            ).pipe(Effect.andThen(automation(next)));
          }),
        ),
      tryIt: (input) => hooks.tryIt(input),
      reload: unused,
      validate: unused,
      save: unused,
      state: unused,
      states: unused,
      setState: unused,
      clearState: unused,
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
      place: unused,
      forget: unused,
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
      Context.add(Automations.Service, automationsService),
      Context.add(Machines.Service, machinesService),
      Context.add(Channel, channelService),
    );
  }),
);

/** The work-time command's stand-in: its output comes from `Fixture.leave`. */
const spawner = Layer.effect(
  ChildProcessSpawner.ChildProcessSpawner,
  Effect.gen(function* () {
    const { leave } = yield* Fixture;

    return ChildProcessSpawner.ChildProcessSpawner.of({
      spawn: unused,
      exitCode: unused,
      streamString: () => Stream.die("not used by Runs"),
      streamLines: () => Stream.die("not used by Runs"),
      lines: unused,
      string: () =>
        Ref.get(leave).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.die("the work-time command failed"),
              onSome: Effect.succeed,
            }),
          ),
        ),
    });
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
 * test clock set to `options.now` before any service builds. The Tear model
 * builds Runs over this more than once to simulate a restart.
 */
export const baseLayer = (options: Options = {}) =>
  calendarLayer(options.command).pipe(
    Layer.provideMerge(Config.layerTest({ hold: options.hold ?? false })),
    Layer.provideMerge(spawner),
    Layer.provideMerge(standIns),
    Layer.provideMerge(hooksLayer),
    Layer.provideMerge(infraLayer),
    Layer.provideMerge(coordinatorsLayer),
    Layer.provideMerge(
      Layer.effectDiscard(TestClock.setTime(options.now ?? start)),
    ),
    Layer.provideMerge(TestClock.layer()),
  );

/** Runs' `layerSql` over `baseLayer`, with all of it exposed. */
export const layer = (options: Options = {}) =>
  layerSql.pipe(Layer.provideMerge(baseLayer(options)));
