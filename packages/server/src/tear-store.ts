/**
 * What the server's Tear models share: the real store in memory on a clock
 * that ticks once per read, and runs named by the order the model first saw
 * them, so a failure replays exactly whatever IDs the store makes up.
 */
import { BunServices } from "@effect/platform-bun";
import { Domain } from "@upkeep/api";
import { Clock, Effect, Exit, Layer, ManagedRuntime } from "effect";
import { Store } from "./Store";

/** One trial's store, and the order its runs were first seen in. */
export interface StoreApp<R> {
  readonly runtime: ManagedRuntime.ManagedRuntime<R | Store, unknown>;
  readonly now: { value: number };
  readonly ids: Array<string>;
}

/** A run as the models check it, named by number. */
export interface RunView {
  readonly n: number;
  readonly job: string;
  readonly state: Domain.RunState;
  readonly repo: string | null;
  readonly worker: string | null;
  readonly healOf: number | null;
  readonly heals: ReadonlyArray<number>;
  readonly retry: number | null;
  readonly target: string | null;
}

/** The states of a run still to end. */
export const active: ReadonlySet<Domain.RunState> = new Set([
  "queued",
  "running",
]);

const fakeClock = (now: { value: number }): Clock.Clock => {
  const tick = () => (now.value += 1);

  return {
    currentTimeMillisUnsafe: tick,
    currentTimeMillis: Effect.sync(tick),
    currentTimeNanosUnsafe: () => BigInt(tick()) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(tick()) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(now.value) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(now.value) * 1_000_000n),
    sleep: () => Effect.void,
  };
};

/** Run `effect` against the trial's store, on its clock. */
export const runOn = <R, A, E>(
  app: StoreApp<R>,
  effect: Effect.Effect<A, E, R | Store>,
) =>
  app.runtime.runPromiseExit(
    effect.pipe(Effect.provideService(Clock.Clock, fakeClock(app.now))),
  );

/** The number a run goes by, given the first time it's seen. */
export const nameRun = <R>(app: StoreApp<R>, id: string) => {
  const at = app.ids.indexOf(id);

  if (at !== -1) return at;

  app.ids.push(id);

  return app.ids.length - 1;
};

/** The ID of the run named `n`. */
export const runId = <R>(app: StoreApp<R>, n: number) =>
  app.ids[n] ?? "missing";

/** A store in memory, with `extra` beside it, migrated before the first step. */
export const openStore = async <R>(extra: Layer.Layer<R>) => {
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(Store.layerFile(":memory:"), extra).pipe(
      Layer.provide(BunServices.layer),
    ),
  );

  const app: StoreApp<R> = { runtime, now: { value: 1_000_000 }, ids: [] };

  await runOn(
    app,
    Effect.gen(function* () {
      yield* Store;
    }),
  );

  return app;
};

/** Every run, oldest first, as the models check them. */
export const viewRuns = async <R>(
  app: StoreApp<R>,
): Promise<ReadonlyArray<RunView>> => {
  const exit = await runOn(
    app,
    Effect.gen(function* () {
      return yield* (yield* Store).runs({ limit: 1000 });
    }),
  );

  if (Exit.isFailure(exit)) throw new Error("Couldn't list the runs");

  const rows = exit.value.toSorted((a, b) =>
    a.queuedAt === b.queuedAt
      ? a.id.localeCompare(b.id)
      : a.queuedAt - b.queuedAt,
  );

  for (const row of rows) nameRun(app, row.id);

  return rows.map((row) => ({
    n: nameRun(app, row.id),
    job: row.job,
    state: row.state,
    repo: row.repo ?? null,
    worker: row.worker,
    healOf: row.heal === null ? null : nameRun(app, row.heal.of),
    heals: (row.heals ?? []).map((heal) => nameRun(app, heal)),
    retry:
      row.retry === null || row.retry === undefined
        ? null
        : nameRun(app, row.retry),
    target: row.heal === null ? null : JSON.stringify(row.heal.target),
  }));
};
