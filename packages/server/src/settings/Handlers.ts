/**
 * The RPC handlers for settings, the model profiles map and the recommendations
 * record. Anyone with a token may read them; changing the settings and
 * profiles is for the dashboard, the CLI, the plugin and workers, and the
 * recommendations are written by a worker's model-check (or the CLI or plugin).
 */
import { CurrentCaller } from "@upkeep/api/auth";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { SettingsRefused, type SettingsSave } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { ServerRpcs } from "@upkeep/api/server";
import { Effect, Layer, Semaphore } from "effect";
import { ListChanges } from "../sessions/ListChanges.ts";
import { requireScope } from "../tokens/scope.ts";

const operatorsAndAgents = ["dashboard", "cli", "plugin", "worker"] as const;
const recommenders = ["worker", "plugin", "cli"] as const;

export const layer = Layer.mergeAll(
  ServerRpcs.toLayerHandler(
    "infra.settings",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => () =>
        Effect.gen(function* () {
          const { scope } = yield* CurrentCaller;
          const settings = yield* infra.settings();

          if (scope !== "worker") return settings;

          // A worker reads no load limits, and one from before processor
          // waiting can't read them without `loadMultiple`. Goes once every
          // machine has updated.
          const { loadLimits: _unread, ...rest } = settings;

          return rest;
        }),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.changes",
    Effect.map(Effect.service(Infra.Service), (infra) => () => infra.changes()),
  ),
  ServerRpcs.toLayerHandler(
    "infra.setSettings",
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const coordinators = yield* Coordinators.Service;

      /** A newly picked home coordinator must be one that can answer. */
      const answers = Effect.fnUntraced(function* (input: SettingsSave) {
        const chosen = input.homeCoordinator;

        // Retired since it was picked, it mustn't block every other save
        if (
          chosen === undefined ||
          chosen === null ||
          chosen === (yield* infra.settings()).homeCoordinator
        )
          return;

        const found = (yield* coordinators.list()).find(
          (each) => each.id === chosen,
        );

        if (found?.state !== "active")
          return yield* new SettingsRefused({
            message:
              found === undefined
                ? `There's no coordinator called ${chosen}, so nothing was saved.`
                : `${found.name} is retired, so nothing was saved. Choose another coordinator for requests from home.`,
          });
      });

      return (settings) =>
        requireScope(...operatorsAndAgents).pipe(
          Effect.andThen(answers(settings)),
          Effect.andThen(infra.setSettings(settings)),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "infra.profiles",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => () => infra.profiles(),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.setProfiles",
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const lists = yield* ListChanges;
      // One save at a time, so each is compared with the one before it
      const saving = yield* Semaphore.make(1);

      return (profiles) =>
        requireScope(...operatorsAndAgents).pipe(
          Effect.andThen(
            infra.profiles().pipe(
              Effect.flatMap((previous) =>
                infra
                  .setProfiles(profiles)
                  .pipe(Effect.tap((saved) => lists.follow(previous, saved))),
              ),
              saving.withPermits(1),
            ),
          ),
        );
    }),
  ),
  ServerRpcs.toLayerHandler(
    "infra.recommendations",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => () => infra.recommendations(),
    ),
  ),
  ServerRpcs.toLayerHandler(
    "infra.setRecommendations",
    Effect.map(
      Effect.service(Infra.Service),
      (infra) => (recommendations) =>
        requireScope(...recommenders).pipe(
          Effect.andThen(infra.setRecommendations(recommendations)),
        ),
    ),
  ),
);
