/**
 * Local stand-ins for the neighbours Coordinators calls that haven't merged
 * yet (Held), for its tests and Tear model beside the real Log, Work and
 * S1's store, and for the host (`host/services.ts`) until it lands. It
 * implements only what Coordinators uses, over in-memory state a test can
 * read back through `Recorder`. The integrator swaps it for S5's real
 * `layerSql` when S5 merges, then deletes this file.
 */
import { HeldId, MachineId, SessionId } from "@upkeep/api/ids";
import * as Held from "@upkeep/api/held/Service";
import type { Held as HeldItem, NewHeld } from "@upkeep/api/held/Schema";
import { Profile, type Session } from "@upkeep/api/sessions/Schema";
import { Context, DateTime, Effect, Layer, Ref, Stream } from "effect";
import { layerSqlWithoutHousekeeping as logLayer } from "../log/Sql.ts";
import * as Config from "../store/Config.ts";
import { newId } from "../store/ids.ts";
import * as Store from "../store/Store.ts";
import * as Work from "../work/Sql.ts";
import { layerSql } from "./Sql.ts";
import {
  CoordinatorHooks,
  layer as hooksLayer,
  type StartFresh,
  type Wake,
} from "./Hooks.ts";

export class Recorder extends Context.Service<
  Recorder,
  { readonly held: Ref.Ref<ReadonlyArray<HeldItem>> }
>()("@upkeep/server/coordinators/stand-ins/Recorder") {}

export const recorder = Layer.effect(
  Recorder,
  Effect.gen(function* () {
    return Recorder.of({
      held: yield* Ref.make<ReadonlyArray<HeldItem>>([]),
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

const workLogAndStore = Work.layerSql.pipe(
  Layer.provideMerge(logLayer),
  Layer.provideMerge(Store.layerMemory),
  Layer.provideMerge(Config.layerTest()),
);

/** The real `layerSql` over S1's `:memory:` store, the real Log and Work, with a stand-in for Held. */
export const testLayer = layerSql.pipe(
  Layer.provideMerge(
    hooksLayer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          workLogAndStore,
          heldStandIn.pipe(Layer.provideMerge(recorder)),
        ),
      ),
    ),
  ),
);
