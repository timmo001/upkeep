/**
 * The `WorkerRpcs` handlers that hold state of their own, called through an
 * in-memory client: a self-update that runs its command then drains and
 * completes `Worker.stopped`, `worker.inboxSend` answering a repeated key
 * from memory instead of sending again, and `worker.followRun` streaming a
 * run's log as it grows. The executor and lanes are stand-ins with nothing
 * running; the log, worker, config and process spawner are the real ones.
 */
import { BunServices } from "@effect/platform-bun";
import { NotRunningHere, WorkerRpcs } from "@upkeep/api/channel";
import { InboxMessageId, InboxThreadId, type RunId } from "@upkeep/api/ids";
import { expect, test } from "bun:test";
import {
  Deferred,
  Effect,
  Fiber,
  Layer,
  PubSub,
  Ref,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { RpcTest } from "effect/rpc";
import { layerOf } from "./Config.ts";
import { Executor } from "./Executor.ts";
import { machineId, runId } from "./fixtures.ts";
import { layer as handlers } from "./Handlers.ts";
import { Identity } from "./Hello.ts";
import { Lanes } from "./Lanes.ts";
import { Door, SessionMover, SessionRunner } from "./Ports.ts";
import { layerWith as runLogLayer, RunLog } from "./RunLog.ts";
import { Worker, layer as workerLayer } from "./Worker.ts";

const thread = Schema.decodeUnknownSync(InboxThreadId);
const message = Schema.decodeUnknownSync(InboxMessageId);

const idle = Layer.effect(
  Executor,
  Effect.gen(function* () {
    const ended = yield* PubSub.unbounded<RunId>();

    return Executor.of({
      start: () => Effect.succeed(false),
      running: Effect.succeed([]),
      cancel: () => Effect.void,
      interruptAll: Effect.void,
      idle: Effect.void,
      ended,
    });
  }),
);

const lanes = Layer.succeed(
  Lanes,
  Lanes.of({
    trigger: Effect.void,
    nudge: Effect.void,
    freeLanes: Effect.succeed(2),
    drain: Effect.void,
    draining: Effect.succeed(false),
  }),
);

/** A door that records the keys it was asked to send, and answers each with a message of its own. */
const recordingDoor = (sent: Ref.Ref<ReadonlyArray<string>>) =>
  Layer.succeed(
    Door,
    Door.of({
      send: ({ key }) =>
        Ref.updateAndGet(sent, (keys) => [...keys, key]).pipe(
          Effect.map((keys) => ({
            thread: thread("thread-1"),
            message: message(`message-${keys.length}`),
          })),
        ),
      withdraw: () => Effect.void,
    }),
  );

/** The handlers over stand-ins and the real log, worker, config and spawner. */
const served = (
  door: Layer.Layer<Door>,
  update: boolean,
  executor: Layer.Layer<Executor> = idle,
  lanesLayer: Layer.Layer<Lanes> = lanes,
) =>
  handlers.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(
          Identity,
          Identity.of({ machine: machineId("worker-a"), version: "1.0.0" }),
        ),
        executor,
        lanesLayer,
        runLogLayer(),
        SessionRunner.layerNone,
        SessionMover.layerNone,
        door,
        layerOf(update ? { selfUpdate: [process.execPath, "--version"] } : {}),
        workerLayer,
      ).pipe(Layer.provideMerge(BunServices.layer)),
    ),
  );

const run = runId("run_1");

const noSends = () => recordingDoor(Ref.makeUnsafe<ReadonlyArray<string>>([]));

test("a self-update runs its command, drains, and completes Worker.stopped", async () => {
  const stopped = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(WorkerRpcs);
        const worker = yield* Worker;

        yield* client["worker.selfUpdate"]({ version: "2.0.0" });
        yield* worker.stopped.pipe(Effect.timeout("10 seconds"));

        return true;
      }),
    ).pipe(Effect.provide(served(noSends(), true))),
  );

  expect(stopped).toBe(true);
});

interface Counts {
  readonly drained: number;
  readonly cut: number;
}

/** An executor with one run going until `gate` opens, that records a cancel made before then, and lanes that record being drained. */
const midRun = (gate: Deferred.Deferred<void>, counts: Ref.Ref<Counts>) => {
  const executor = Layer.effect(
    Executor,
    Effect.gen(function* () {
      const ended = yield* PubSub.unbounded<RunId>();

      return Executor.of({
        start: () => Effect.succeed(false),
        running: Effect.succeed([run]),
        cancel: () => Effect.void,
        interruptAll: Deferred.isDone(gate).pipe(
          Effect.flatMap((finished) =>
            finished
              ? Effect.void
              : Ref.update(counts, (all) => ({ ...all, cut: all.cut + 1 })),
          ),
        ),
        idle: Deferred.await(gate),
        ended,
      });
    }),
  );

  const draining = Layer.succeed(
    Lanes,
    Lanes.of({
      trigger: Effect.void,
      nudge: Effect.void,
      freeLanes: Effect.succeed(0),
      drain: Ref.update(counts, (all) => ({
        ...all,
        drained: all.drained + 1,
      })),
      draining: Effect.succeed(true),
    }),
  );

  return { executor, draining };
};

test("a SIGHUP lets the run in hand finish before the worker stops to restart, and a second one changes nothing", async () => {
  const seen = await Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const counts = yield* Ref.make<Counts>({ drained: 0, cut: 0 });
      const { executor, draining } = midRun(gate, counts);

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* Worker;

          process.emit("SIGHUP");

          yield* Ref.get(counts).pipe(
            Effect.repeat({
              schedule: Schedule.spaced("10 millis"),
              until: (all) => all.drained > 0,
            }),
            Effect.timeout("10 seconds"),
          );

          const early = yield* worker.stopped.pipe(
            Effect.timeoutOption("200 millis"),
          );

          process.emit("SIGHUP");
          yield* Deferred.succeed(gate, undefined);

          const reason = yield* worker.stopped.pipe(
            Effect.timeout("10 seconds"),
          );

          return { early: early._tag, reason, ...(yield* Ref.get(counts)) };
        }),
      ).pipe(Effect.provide(served(noSends(), false, executor, draining)));
    }),
  );

  expect(seen).toEqual({
    early: "None",
    reason: "hangup",
    drained: 1,
    cut: 0,
  });
});

test("a self-update with no command set fails and doesn't stop the worker", async () => {
  const seen = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(WorkerRpcs);
        const worker = yield* Worker;

        const failure = yield* Effect.flip(
          client["worker.selfUpdate"]({ version: "2.0.0" }),
        );

        const stopped = yield* worker.stopped.pipe(
          Effect.timeoutOption("200 millis"),
        );

        return { tag: failure._tag, stopped: stopped._tag };
      }),
    ).pipe(Effect.provide(served(noSends(), false))),
  );

  expect(seen).toEqual({ tag: "UpdateFailed", stopped: "None" });
});

test("an Inbox send repeated under one key is answered from memory", async () => {
  const seen = await Effect.runPromise(
    Effect.gen(function* () {
      const sent = yield* Ref.make<ReadonlyArray<string>>([]);

      const answers = yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(WorkerRpcs);

          const send = (key: string) =>
            client["worker.inboxSend"]({
              key,
              send: { subject: "A subject", body: "A body" },
            });

          return [
            yield* send("a"),
            yield* send("a"),
            yield* send("b"),
            yield* send("a"),
          ];
        }),
      ).pipe(Effect.provide(served(recordingDoor(sent), false)));

      return { answers, keys: yield* Ref.get(sent) };
    }),
  );

  expect(seen.keys).toEqual(["a", "b"]);

  expect(seen.answers.map((answer) => answer.message)).toEqual([
    message("message-1"),
    message("message-1"),
    message("message-2"),
    message("message-1"),
  ]);
});

test("followRun streams the lines of a run's log as they're written", async () => {
  const seen = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(WorkerRpcs);
        const log = yield* RunLog;

        yield* log.open(run);
        yield* log.write(run, "info", "before");

        const follower = yield* Effect.forkChild(
          Stream.runCollect(client["worker.followRun"]({ run })),
        );

        yield* Effect.sleep("100 millis");
        yield* log.write(run, "warn", "after");
        yield* log.close(run);

        const lines = yield* Fiber.join(follower);

        return Array.from(lines).map((line) => ({
          run: line.run,
          text: line.line.split(" ").slice(2).join(" "),
        }));
      }),
    ).pipe(Effect.provide(served(noSends(), false))),
  );

  expect(seen).toEqual([
    { run, text: "before" },
    { run, text: "after" },
  ]);
});

test("followRun for a run that isn't here fails NotRunningHere", async () => {
  const failure = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(WorkerRpcs);

        return yield* Effect.flip(
          Stream.runCollect(client["worker.followRun"]({ run })),
        );
      }),
    ).pipe(Effect.provide(served(noSends(), false))),
  );

  expect(failure).toBeInstanceOf(NotRunningHere);
});
