/**
 * Test helpers for Coordinators, shared by its tests and Tear model: its
 * real `layerSql` with its hooks, over S1's `:memory:` store and the real
 * Log, Work and Held, and Sessions' side of the hooks, recording what it
 * was asked until S6 merges.
 */
import * as Held from "@upkeep/api/held/Service";
import { MachineId, SessionId } from "@upkeep/api/ids";
import { Profile, type Session } from "@upkeep/api/sessions/Schema";
import { DateTime, Effect, Layer, Ref } from "effect";
import * as HeldSql from "../held/Sql.ts";
import { layerSqlWithoutHousekeeping as logLayer } from "../log/Sql.ts";
import * as Config from "../store/Config.ts";
import * as Store from "../store/Store.ts";
import * as Work from "../work/Sql.ts";
import { layerSql } from "./Sql.ts";
import {
  CoordinatorHooks,
  layer as hooksLayer,
  type StartFresh,
  type Wake,
} from "./Hooks.ts";

/** Sessions' side of `CoordinatorHooks`, recording what it was asked. */
export const recordSessions = Effect.gen(function* () {
  const hooks = yield* CoordinatorHooks;
  const wakes = yield* Ref.make<ReadonlyArray<Wake>>([]);
  const started = yield* Ref.make<ReadonlyArray<StartFresh>>([]);

  const settled = yield* Ref.make<
    ReadonlyArray<{
      readonly replaced: SessionId;
      readonly successor: SessionId;
    }>
  >([]);

  yield* hooks.registerSessions({
    wake: (wake) =>
      Ref.update(wakes, (all) => [...all, wake]).pipe(Effect.as(true)),
    settleFresh: (input) => Ref.update(settled, (all) => [...all, input]),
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

  return { wakes, started, settled };
});

/** Everything Held holds, in any state or area. */
export const heldItems = Effect.flatMap(Held.Service, (held) =>
  held.list({
    states: ["open", "answered", "superseded", "withdrawn"],
    area: "all",
  }),
);

/** The real `layerSql` over S1's `:memory:` store, with the real Log, Work and Held. */
export const testLayer = layerSql.pipe(
  Layer.provideMerge(hooksLayer),
  Layer.provideMerge(HeldSql.layerSql),
  Layer.provideMerge(Work.layerSql),
  Layer.provideMerge(logLayer),
  Layer.provideMerge(Store.layerMemory),
  Layer.provideMerge(Config.layerTest()),
);
