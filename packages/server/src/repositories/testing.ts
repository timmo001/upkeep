/**
 * The stand-in for `dot` the Repositories tests run on: a spawner that
 * answers with whatever `Output` holds, counting each time it's asked, and
 * fails or exits non-zero when told to.
 */
import * as Infra from "@upkeep/api/infra/Service";
import { Effect, Layer, Ref, Sink, Stream } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { layerFile } from "../settings/testing.ts";
import { route } from "./Http.ts";
import { layer } from "./Repositories.ts";

export interface Output {
  /** What the command prints; the spawn itself fails when it is `undefined`, as with no `dot` installed. */
  readonly stdout: string | undefined;
  readonly code: number;
}

export const stub = (output: Ref.Ref<Output>, asked: Ref.Ref<number>) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.gen(function* () {
        yield* Ref.update(asked, (count) => count + 1);

        const { stdout, code } = yield* Ref.get(output);

        if (stdout === undefined) return yield* Effect.die("no such command");

        const bytes = new TextEncoder().encode(stdout);

        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
          exitStatus: Effect.die("not used by Repositories"),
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
    ),
  );

/**
 * The route over a real Infra and the stub `dot`, called as web requests,
 * with the same Infra in scope so a test can issue a token and use it.
 */
export const serve = <A, E>(
  output: Ref.Ref<Output>,
  asked: Ref.Ref<number>,
  use: (
    fetch: (request: Request) => Effect.Effect<Response>,
  ) => Effect.Effect<A, E, Infra.Service>,
) => {
  const services = layerFile.pipe(
    Layer.provideMerge(layer.pipe(Layer.provide(stub(output, asked)))),
  );

  return Effect.scoped(
    Effect.gen(function* () {
      const memoMap = yield* Layer.makeMemoMap;

      const context = yield* Layer.buildWithMemoMap(
        services,
        memoMap,
        yield* Effect.scope,
      );

      const app = HttpRouter.toWebHandler(
        route.pipe(
          Layer.provide(HttpServer.layerServices),
          Layer.provideMerge(services),
        ),
        { memoMap, disableLogger: true },
      );

      yield* Effect.addFinalizer(() => Effect.promise(() => app.dispose()));

      return yield* use((request) =>
        Effect.promise(() => app.handler(request)),
      ).pipe(Effect.provide(context));
    }),
  );
};
