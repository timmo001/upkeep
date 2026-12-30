/** What waits on the user, as the server keeps it from the doors' lists. */
import * as Held from "@upkeep/api/held/Service";
import { CoordinatorId, Instant, WorkId } from "@upkeep/api/ids";
import { Waiting, type WaitingThread } from "@upkeep/api/inbox/Schema";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { expect, test } from "bun:test";
import { Effect, Layer, Schema, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { serverHooks } from "../machines/testing.ts";
import { attachDoor, layer, machineId, threadId } from "./testing.ts";
import { ServerMachine } from "./waiting.ts";

/** A server running on machine `a`. */
const run = <A, E>(
  body: Effect.Effect<
    A,
    E,
    Layer.Success<ReturnType<typeof layer>> | Scope.Scope
  >,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const hooks = yield* serverHooks;

        return yield* body.pipe(
          Effect.provide(
            layer(hooks).pipe(Layer.provideMerge(TestClock.layer())),
          ),
        );
      }),
    ).pipe(Effect.provideService(ServerMachine, "a")),
  );

const listed = (
  thread: string,
  questions: number,
  extra: Partial<WaitingThread> = {},
): WaitingThread => ({
  thread: threadId(thread),
  computer: "station",
  project: "upkeep",
  title: thread,
  questions,
  stopped: false,
  since: Schema.decodeSync(Instant)("2026-12-30T12:00:00Z"),
  ...extra,
});

const known = Effect.gen(function* () {
  const inbox = yield* Inbox;
  const waiting = yield* inbox.waiting();

  return Waiting.guards.Known(waiting)
    ? {
        door: waiting.door,
        threads: waiting.threads.map((each) => String(each.thread)),
      }
    : undefined;
});

test("what waits is unknown until a list arrives and two minutes after the last, never empty for that", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const before = yield* known;

      yield* inbox.report({ door: machineId("a"), threads: [] });

      const empty = yield* known;

      yield* TestClock.adjust("2 minutes");

      const atTwo = yield* known;

      yield* TestClock.adjust("1 second");

      return { before, empty, atTwo, after: yield* known };
    }),
  );

  expect(result.before).toBeUndefined();
  expect(result.empty?.threads).toEqual([]);
  expect(result.atTwo).toBeDefined();
  expect(result.after).toBeUndefined();
});

test("one list is read, the server's own machine's, and another's only while that one is away", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;

      yield* inbox.report({
        door: machineId("a"),
        threads: [listed("t_own", 1)],
      });
      yield* TestClock.adjust("30 seconds");
      yield* inbox.report({
        door: machineId("b"),
        threads: [listed("t_other", 1)],
      });

      const both = yield* known;

      yield* TestClock.adjust("100 seconds");

      return { both, away: yield* known };
    }),
  );

  expect(result.both).toEqual({ door: machineId("a"), threads: ["t_own"] });
  expect(result.away).toEqual({ door: machineId("b"), threads: ["t_other"] });
});

test("a card Decisions counts is marked, a thread with no question counts once, and a linked computer's counts", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;

      yield* attachDoor(machineId("a"));

      const item = yield* held.hold({
        kind: "decision",
        coordinator: CoordinatorId.make("general"),
        title: "Ship it",
        summary: "About it",
        choices: [{ id: "yes", label: "Yes" }],
        about: {},
      });

      const card = yield* inbox.sendHeld({ held: item.id });

      // A repeat of it joined the card: two items in Decisions, one in the Inbox
      const repeat = yield* held.hold({
        kind: "decision",
        coordinator: CoordinatorId.make("general"),
        title: "Ship it too",
        summary: "About it",
        choices: [{ id: "yes", label: "Yes" }],
        about: {},
      });

      yield* held.markSent({
        held: repeat.id,
        thread: card.thread,
        message: card.message,
      });

      const work = yield* inbox.send({
        subject: "The sheet",
        body: "A plan",
        work: WorkId.make("work_sheet"),
      });

      yield* inbox.report({
        door: machineId("a"),
        threads: [
          // The card and one question an agent asked
          listed(card.thread, 2),
          listed(work.thread, 0),
          listed("t_linked", 3, { computer: "laptop" }),
        ],
      });

      const open = yield* inbox.waiting();

      yield* held.withdraw({ held: item.id, reason: "Not needed" });

      const repeatOpen = yield* inbox.waiting();

      yield* held.withdraw({ held: repeat.id, reason: "Not needed" });

      return { open, repeatOpen, closed: yield* inbox.waiting() };
    }),
  );

  expect(result.open).toMatchObject({
    threads: [
      { count: 2, decisions: 1 },
      { count: 1, decisions: 0, work: "work_sheet" },
      { count: 3, decisions: 0, computer: "laptop" },
    ],
  });
  expect(result.repeatOpen).toMatchObject({
    threads: [{ count: 2, decisions: 1 }, {}, {}],
  });
  expect(result.closed).toMatchObject({
    threads: [{ count: 2, decisions: 0 }, {}, {}],
  });
});
