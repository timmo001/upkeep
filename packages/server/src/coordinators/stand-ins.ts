/**
 * Local stand-ins for the neighbours Coordinators calls (Log, Work, Held),
 * for its tests and Tear model only, until the integrator swaps in their real
 * `layerSql`. Each implements only what Coordinators uses, over in-memory
 * state a test can read back through `Recorder`. Delete this file with that
 * swap.
 */
import {
  HeldId,
  LogEntryId,
  MachineId,
  SessionId,
  WorkId,
} from "@upkeep/api/ids";
import * as Held from "@upkeep/api/held/Service";
import type { Held as HeldItem, NewHeld } from "@upkeep/api/held/Schema";
import * as Log from "@upkeep/api/log/Service";
import type { NewEntry } from "@upkeep/api/log/Schema";
import { Profile, type Session } from "@upkeep/api/sessions/Schema";
import * as Work from "@upkeep/api/work/Service";
import {
  defaultFlow,
  type NewWork,
  type Work as WorkItem,
  WorkNotFound,
} from "@upkeep/api/work/Schema";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Context, DateTime, Effect, Layer, Ref, Stream } from "effect";
import { baseline } from "../store/baseline.ts";
import { newId } from "../store/ids.ts";
import { layerSql } from "./Sql.ts";
import {
  CoordinatorHooks,
  layer as hooksLayer,
  type StartFresh,
  type Wake,
} from "./Hooks.ts";

export class Recorder extends Context.Service<
  Recorder,
  {
    readonly logs: Ref.Ref<ReadonlyArray<NewEntry>>;
    readonly held: Ref.Ref<ReadonlyArray<HeldItem>>;
    readonly works: Ref.Ref<ReadonlyMap<WorkId, WorkItem>>;
  }
>()("@upkeep/server/coordinators/stand-ins/Recorder") {}

export const recorder = Layer.effect(
  Recorder,
  Effect.gen(function* () {
    return Recorder.of({
      logs: yield* Ref.make<ReadonlyArray<NewEntry>>([]),
      held: yield* Ref.make<ReadonlyArray<HeldItem>>([]),
      works: yield* Ref.make<ReadonlyMap<WorkId, WorkItem>>(new Map()),
    });
  }),
);

const unused = () => Effect.die("not used by Coordinators");

/** Sessions' side of `CoordinatorHooks`, recording what it was asked. */
export const recordSessions = Effect.gen(function* () {
  const hooks = yield* CoordinatorHooks;
  const wakes = yield* Ref.make<ReadonlyArray<Wake>>([]);
  const started = yield* Ref.make<ReadonlyArray<StartFresh>>([]);

  yield* hooks.registerSessions({
    wake: (wake) => Ref.update(wakes, (all) => [...all, wake]),
    startFresh: (spec) =>
      Effect.gen(function* () {
        const count = (yield* Ref.get(started)).length + 1;

        yield* Ref.update(started, (all) => [...all, spec]);

        const session: Session = {
          id: SessionId.make(`session-${count}`),
          title: "Coordinator",
          role: "coordinator",
          owner: { coordinator: spec.coordinator },
          why: spec.handover,
          profile: Profile.make("github-copilot/claude-opus-5.5#high"),
          machine: MachineId.make("desktop"),
          runner: "headless",
          directory: "/tmp",
          state: "running",
          startedAt: yield* DateTime.now,
        };

        return spec.replaces === undefined
          ? session
          : Object.assign({}, session, { replaces: spec.replaces });
      }),
  });

  return { wakes, started };
});

export const logStandIn = Layer.effect(
  Log.Service,
  Effect.gen(function* () {
    const { logs } = yield* Recorder;

    return Log.Service.of({
      append: (input) =>
        Effect.gen(function* () {
          yield* Ref.update(logs, (all) => [...all, input]);

          const { key: _key, at: _at, ...fields } = input;

          return {
            ...fields,
            id: LogEntryId.make(yield* newId("log")),
            at: yield* DateTime.now,
          };
        }),
      read: unused,
      day: unused,
      rollUp: unused,
      keepRaw: unused,
      raw: unused,
      prune: unused,
      tail: () => Stream.empty,
      search: unused,
    });
  }),
);

export const workStandIn = Layer.effect(
  Work.Service,
  Effect.gen(function* () {
    const { works } = yield* Recorder;

    const get = (id: WorkId) =>
      Ref.get(works).pipe(
        Effect.flatMap((all) => {
          const found = all.get(id);

          return found === undefined
            ? Effect.fail(new WorkNotFound({ work: id }))
            : Effect.succeed(found);
        }),
      );

    return Work.Service.of({
      projects: unused,
      createProject: unused,
      goals: unused,
      createGoal: unused,
      get: (input) => get(input.work),
      list: (input) =>
        Ref.get(works).pipe(
          Effect.map((all) =>
            [...all.values()].filter(
              (item) =>
                (input.coordinator === undefined ||
                  item.coordinator === input.coordinator) &&
                (input.repo === undefined || item.repos.includes(input.repo)) &&
                (input.states === undefined ||
                  input.states.includes(item.state)),
            ),
          ),
        ),
      create: (input: NewWork) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;

          const item: WorkItem = {
            id: WorkId.make(yield* newId("work")),
            kind: input.kind,
            title: input.title,
            body: input.body ?? "",
            stages: input.stages,
            state: "todo",
            stale: false,
            coordinator: input.coordinator,
            repos: input.repos ?? [],
            flow: input.flow ?? defaultFlow,
            links: input.links ?? [],
            createdAt: now,
            updatedAt: now,
          };

          yield* Ref.update(works, (all) => new Map(all).set(item.id, item));

          return item;
        }),
      update: (input) =>
        Effect.gen(function* () {
          const current = yield* get(input.work);

          const next: WorkItem = Object.assign({}, current, {
            coordinator: input.patch.coordinator ?? current.coordinator,
            state: input.patch.state ?? current.state,
          });

          yield* Ref.update(works, (all) => new Map(all).set(next.id, next));

          return next;
        }),
      advance: unused,
      link: unused,
      unlink: unused,
      fanOut: unused,
      workOn: unused,
      release: unused,
      claims: unused,
      ownerOf: unused,
      claimForRun: unused,
      search: unused,
      changes: () => Stream.empty,
    });
  }),
);

export const heldStandIn = Layer.effect(
  Held.Service,
  Effect.gen(function* () {
    const { held } = yield* Recorder;
    const keyed = yield* Ref.make<ReadonlyMap<string, HeldItem>>(new Map());

    return Held.Service.of({
      hold: (input: NewHeld) =>
        Effect.gen(function* () {
          const existing =
            input.key === undefined
              ? undefined
              : (yield* Ref.get(keyed)).get(input.key);

          if (existing !== undefined) return existing;

          const item: HeldItem = {
            id: HeldId.make(yield* newId("held")),
            kind: input.kind,
            coordinator: input.coordinator,
            title: input.title,
            summary: input.summary,
            recommendation: input.recommendation ?? "none",
            choices: input.choices,
            about: input.about,
            urgent: input.urgent ?? false,
            area: input.area ?? "personal",
            state: "open",
            createdAt: yield* DateTime.now,
          };

          yield* Ref.update(held, (all) => [...all, item]);

          if (input.key !== undefined) {
            yield* Ref.update(keyed, (all) =>
              new Map(all).set(input.key ?? "", item),
            );
          }

          return item;
        }),
      get: unused,
      list: unused,
      answer: unused,
      withdraw: unused,
      inboxPayload: unused,
      markSent: unused,
      changes: () => Stream.empty,
    });
  }),
);

const memoryStore = Layer.effectDiscard(baseline).pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

const neighbours = Layer.mergeAll(logStandIn, workStandIn, heldStandIn).pipe(
  Layer.provideMerge(recorder),
);

/** The real `layerSql` over `:memory:`, with stand-ins for Log, Work and Held. */
export const testLayer = layerSql.pipe(
  Layer.provideMerge(
    hooksLayer.pipe(
      Layer.provideMerge(Layer.mergeAll(memoryStore, neighbours)),
    ),
  ),
);
