/**
 * Layers for Infra's tests: the real `layerSql` over a real store, with the
 * real Log beside it (without its nightly fiber), so a test reads the rows a
 * change wrote through `Log.read`. `layerMemory` runs over `:memory:`;
 * `layerFile` over a store in a temporary state directory, made once per
 * layer, which backups need.
 */
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem, Layer } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import * as HeldSql from "../held/Sql.ts";
import { layerSqlWithoutHousekeeping as logLayer } from "../log/Sql.ts";
import * as Config from "../store/Config.ts";
import * as Store from "../store/Store.ts";
import * as Secrets from "../tokens/Secrets.ts";
import * as WorkSql from "../work/Sql.ts";
import { layerSql } from "./Sql.ts";

// Held is Infra's own here (a good backup withdraws the daily failure), so a
// test that also builds Held gets a second one over the same tables
const infra = layerSql.pipe(
  Layer.provide(HeldSql.layerSql.pipe(Layer.provide(WorkSql.layerSql))),
  Layer.provideMerge(logLayer),
  Layer.provideMerge(Secrets.layerRandom),
);

export const layerMemory = infra.pipe(
  Layer.provideMerge(Store.layerMemory),
  Layer.provideMerge(Config.layerTest()),
  Layer.provideMerge(BunFileSystem.layer),
);

export const layerFile = infra.pipe(
  Layer.provideMerge(Store.layer),
  Layer.provideMerge(
    Layer.unwrap(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        return Config.layerTest({
          stateDir: yield* fs.makeTempDirectoryScoped(),
        });
        // oxlint-disable-next-line timmo-effect/no-ordie-in-service-construction
      }).pipe(Effect.orDie),
    ),
  ),
  Layer.provideMerge(BunFileSystem.layer),
);

type Services = Layer.Success<typeof layerMemory>;

/**
 * Serves `routes` over `infra` and runs `use` against them, with the same
 * Infra instance in scope, so a test can issue a token and then call the
 * route with it. The routes are called as web requests, not over a socket.
 */
export const serve = <A, E>(
  routes: Layer.Layer<
    never,
    never,
    HttpRouter.HttpRouter | HttpRouter.Request<"Requires", Services>
  >,
  infra: Layer.Layer<Services>,
  use: (
    fetch: (request: Request) => Effect.Effect<Response>,
  ) => Effect.Effect<A, E, Services>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const memoMap = yield* Layer.makeMemoMap;

      const context = yield* Layer.buildWithMemoMap(
        infra,
        memoMap,
        yield* Effect.scope,
      );

      const app = HttpRouter.toWebHandler(
        routes.pipe(
          Layer.provide(HttpServer.layerServices),
          Layer.provideMerge(infra),
        ),
        { memoMap, disableLogger: true },
      );

      yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));

      return yield* use((request) =>
        Effect.promise(() => app.handler(request)),
      ).pipe(Effect.provide(context));
    }),
  );
