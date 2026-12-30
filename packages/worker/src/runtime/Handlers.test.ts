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
  Duration,
  Effect,
  Fiber,
  Layer,
  PubSub,
  Ref,
  Schedule,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";
import { RpcTest } from "effect/rpc";
import { layerOf } from "./Config.ts";
import { GitHubAccess } from "./GitHub.ts";
import { Executor } from "./Executor.ts";
import { machineId, runId } from "./fixtures.ts";
import { layer as handlers } from "./Handlers.ts";
import { Hello, Identity, State } from "./Hello.ts";
import { Lanes } from "./Lanes.ts";
import { Door, SessionMover, SessionRunner } from "./Ports.ts";
import * as Cutoff from "../cutoff/Cutoff.ts";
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
      beginDrain: Effect.void,
      handBack: () => Effect.void,
      idle: Effect.void,
      ended,
    });
  }),
);

/** A hello that records each restart it was told of after `pause`, and has no link to say it on. */
const helloRecording = (
  told: Ref.Ref<ReadonlyArray<string | undefined>>,
  pause: Duration.Input = 0,
) =>
  Layer.effect(
    Hello,
    Effect.gen(function* () {
      return Hello.of({
        state: yield* SubscriptionRef.make<State>(State.Down()),
        steps: [],
        setPlacement: () => Effect.void,
        restarting: (installed) =>
          Effect.sleep(pause).pipe(
            Effect.andThen(Ref.update(told, (all) => [...all, installed])),
            Effect.as(true),
          ),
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
  told: Ref.Ref<ReadonlyArray<string | undefined>> = Ref.makeUnsafe<
    ReadonlyArray<string | undefined>
  >([]),
  pause: Duration.Input = 0,
) =>
  handlers.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(
          Identity,
          Identity.of({ machine: machineId("worker-a"), version: "1.0.0" }),
        ),
        helloRecording(told, pause),
        executor,
        lanesLayer,
        runLogLayer(),
        SessionRunner.layerNone,
        SessionMover.layerNone,
        Cutoff.layerNone,
        Layer.mock(GitHubAccess)({}),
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
  /** The runs handed back asked for, in order: the ones in an agent step, then every one. */
  readonly handedBack: ReadonlyArray<"agents" | "all">;
  readonly begun: number;
}

/**
 * An executor with one run going until `gate` opens, or until every run is
 * handed back, that records being told to drain and to hand runs back, and
 * lanes that record being drained.
 */
const midRun = (gate: Deferred.Deferred<void>, counts: Ref.Ref<Counts>) => {
  const executor = Layer.effect(
    Executor,
    Effect.gen(function* () {
      const ended = yield* PubSub.unbounded<RunId>();

      return Executor.of({
        start: () => Effect.succeed(false),
        running: Effect.succeed([run]),
        cancel: () => Effect.void,
        beginDrain: Ref.update(counts, (all) => ({
          ...all,
          begun: all.begun + 1,
        })),
        handBack: (which) =>
          Ref.update(counts, (all) => ({
            ...all,
            handedBack: [...all.handedBack, which],
          })).pipe(
            Effect.andThen(
              which === "all" ? Deferred.succeed(gate, undefined) : Effect.void,
            ),
            Effect.asVoid,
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

const waitFor = (counts: Ref.Ref<Counts>, until: (all: Counts) => boolean) =>
  Ref.get(counts).pipe(
    Effect.repeat({ schedule: Schedule.spaced("10 millis"), until }),
    Effect.timeout("10 seconds"),
  );

test("a SIGHUP hands back the runs in an agent step at once and lets the rest finish before the worker stops to restart", async () => {
  const seen = await Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const told = yield* Ref.make<ReadonlyArray<string | undefined>>([]);

      const counts = yield* Ref.make<Counts>({
        drained: 0,
        handedBack: [],
        begun: 0,
      });

      const { executor, draining } = midRun(gate, counts);

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* Worker;

          process.emit("SIGHUP");

          yield* waitFor(counts, (all) => all.drained > 0);

          const early = yield* worker.stopped.pipe(
            Effect.timeoutOption("200 millis"),
          );

          const mid = yield* Ref.get(counts);

          yield* Deferred.succeed(gate, undefined);

          const reason = yield* worker.stopped.pipe(
            Effect.timeout("10 seconds"),
          );

          return {
            early: early._tag,
            reason,
            midHandedBack: mid.handedBack,
            told: (yield* Ref.get(told)).length,
            ...(yield* Ref.get(counts)),
          };
        }),
      ).pipe(
        Effect.provide(served(noSends(), false, executor, draining, told)),
      );
    }),
  );

  expect(seen).toEqual({
    early: "None",
    reason: "hangup",
    midHandedBack: ["agents"],
    told: 1,
    drained: 1,
    handedBack: ["agents", "all"],
    begun: 1,
  });
});

test("a SIGHUP with nothing in hand still tells the server of the restart before the worker stops", async () => {
  const seen = await Effect.runPromise(
    Effect.gen(function* () {
      const told = yield* Ref.make<ReadonlyArray<string | undefined>>([]);

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* Worker;

          process.emit("SIGHUP");

          const reason = yield* worker.stopped.pipe(
            Effect.timeout("10 seconds"),
          );

          return { reason, told: (yield* Ref.get(told)).length };
        }),
      ).pipe(
        Effect.provide(
          served(noSends(), false, idle, lanes, told, "300 millis"),
        ),
      );
    }),
  );

  expect(seen).toEqual({ reason: "hangup", told: 1 });
});

test("a worker stopped by SIGTERM tells the server of the restart as its scope closes, once, and a drain that already did isn't told twice", async () => {
  const stopped = Effect.gen(function* () {
    const told = yield* Ref.make<ReadonlyArray<string | undefined>>([]);

    yield* Effect.scoped(Effect.asVoid(Worker)).pipe(
      Effect.provide(served(noSends(), false, idle, lanes, told)),
    );

    return (yield* Ref.get(told)).length;
  });

  const drained = Effect.gen(function* () {
    const told = yield* Ref.make<ReadonlyArray<string | undefined>>([]);

    yield* Effect.scoped(
      Effect.gen(function* () {
        const worker = yield* Worker;

        process.emit("SIGHUP");
        yield* worker.stopped.pipe(Effect.timeout("10 seconds"));
      }),
    ).pipe(Effect.provide(served(noSends(), false, idle, lanes, told)));

    return (yield* Ref.get(told)).length;
  });

  expect(await Effect.runPromise(stopped)).toBe(1);
  expect(await Effect.runPromise(drained)).toBe(1);
});

test("a second SIGHUP in a drain hands back every run and restarts now", async () => {
  const seen = await Effect.runPromise(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();

      const counts = yield* Ref.make<Counts>({
        drained: 0,
        handedBack: [],
        begun: 0,
      });

      const { executor, draining } = midRun(gate, counts);

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const worker = yield* Worker;

          process.emit("SIGHUP");

          yield* waitFor(counts, (all) => all.drained > 0);

          process.emit("SIGHUP");

          const reason = yield* worker.stopped.pipe(
            Effect.timeout("10 seconds"),
          );

          return { reason, ...(yield* Ref.get(counts)) };
        }),
      ).pipe(Effect.provide(served(noSends(), false, executor, draining)));
    }),
  );

  expect(seen.reason).toBe("hangup");
  expect(seen.handedBack).toEqual(["agents", "all"]);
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
