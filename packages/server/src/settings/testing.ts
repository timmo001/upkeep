/**
 * Layers for Infra's tests: the real `layerSql` over a real store, with the
 * `Log` neighbour standing in as a recorder until S4's `layerSql` is merged
 * (the integrator swaps `logRecorder` for it). `layerMemory` runs over
 * `:memory:`; `layerFile` over a store in a temporary state directory, made
 * once per layer, which backups need.
 */
import { BunFileSystem } from "@effect/platform-bun";
import * as Log from "@upkeep/api/log/Service";
import { Entry, type NewEntry } from "@upkeep/api/log/Schema";
import { Effect, FileSystem, Layer, Schema } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import * as Config from "../store/Config.ts";
import * as Store from "../store/Store.ts";
import * as Secrets from "../tokens/Secrets.ts";
import { layerSql } from "./Sql.ts";

const decodeEntry = Schema.decodeUnknownSync(Entry);

/** A `Log` that keeps every row appended to it in `rows`. */
export const logRecorder = (rows: Array<NewEntry>) =>
  Layer.mock(Log.Service)({
    append: (entry) =>
      Effect.sync(() => {
        rows.push(entry);

        return decodeEntry({
          id: `log_${rows.length}`,
          at: "2026-01-01T00:00:00.000Z",
          kind: entry.kind,
          text: entry.text,
          notable: entry.notable,
          level: entry.level,
        });
      }),
  });

const common = (rows: Array<NewEntry>) =>
  Layer.mergeAll(Secrets.layerRandom, logRecorder(rows));

export const layerMemory = (rows: Array<NewEntry>) =>
  layerSql.pipe(
    Layer.provideMerge(common(rows)),
    Layer.provideMerge(Store.layerMemory),
    Layer.provideMerge(Config.layerTest()),
    Layer.provideMerge(BunFileSystem.layer),
  );

export const layerFile = (rows: Array<NewEntry>) =>
  layerSql.pipe(
    Layer.provideMerge(common(rows)),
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

type Services = Layer.Success<ReturnType<typeof layerMemory>>;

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
