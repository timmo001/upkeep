/**
 * Moves on its real `layerSql` over S1's `:memory:` store, with Sessions'
 * real `layerSql` beside it and the stand-in workers of Sessions' tests
 * (which record each pack, unpack and stop) on a test clock: a move that
 * packs, lands, points the session at the new machine and archives the
 * original, children first; every refusal and its words; one to a machine
 * that's away waiting and landing when it's back; a landed move waiting for
 * its originals' machine; what a cancel can and can't take back; and a
 * failing pack or landing leaving the originals alone.
 */
import { expect, test } from "bun:test";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as Held from "@upkeep/api/held/Service";
import { MachineId, SessionId } from "@upkeep/api/ids";
import { MoveId, moveEnded, type Move } from "@upkeep/api/moves/Schema";
import { Service } from "@upkeep/api/moves/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
import {
  Context,
  Deferred,
  Effect,
  Layer,
  Option,
  Predicate,
  Ref,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { Channel } from "../machines/Channel.ts";
import { Connections, type Connection } from "../machines/Connections.ts";
import { layerChannel, layerService } from "../machines/Sql.ts";
import {
  attach,
  capabilities,
  handlers,
  sayHello,
  serverHooks,
  until,
  type ServerHooks,
  type StandIn,
} from "../machines/testing.ts";
import * as Authenticate from "../tokens/Authenticated.ts";
import {
  Fixture as SessionsFixture,
  layer as sessionsLayer,
} from "../sessions/testing.ts";
import { layerSql } from "./Sql.ts";
import { Fixture, layer } from "./testing.ts";
import { Packs } from "./Packs.ts";
import { Snapshots } from "./Snapshots.ts";

type Services = Layer.Success<typeof layer>;

const run = <A, E>(body: Effect.Effect<A, E, Services>) =>
  Effect.runPromise(body.pipe(Effect.provide(layer)));

const alpha = MachineId.make("alpha");
const beta = MachineId.make("beta");

const machine = { tools: ["opencode"] };

/** Lets the background work of a move run. */
const settle = Effect.gen(function* () {
  yield* TestClock.adjust("4 seconds");

  for (let turn = 0; turn < 40; turn++) yield* Effect.yieldNow;
});

const connected = Effect.gen(function* () {
  const fixture = yield* Fixture;

  yield* fixture.connect("alpha", machine);
  yield* fixture.connect("beta", machine);

  return fixture;
});

const worker = (parent?: SessionId) =>
  Sessions.Service.use((sessions) =>
    sessions.start({
      title: parent === undefined ? "Session" : "Worker",
      role: parent === undefined ? "coordinator" : "builder",
      why: "To be moved",
      prompt: "go",
      machine: alpha,
      ...(parent !== undefined && { parent }),
    }),
  );

const moveOf = (id: Move["id"]) =>
  Service.use((moves) => moves.list()).pipe(
    Effect.map((all) => all.moves.find((move) => move.id === id)),
  );

test("a move packs on the old machine, lands on the new, points the session at it and archives the originals children first", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* connected;
      const moves = yield* Service;
      const sessions = yield* Sessions.Service;
      const root = yield* worker();
      const child = yield* worker(root.id);

      const started = yield* moves.start({ session: root.id, to: beta });

      yield* settle;

      return {
        started,
        move: yield* moveOf(started.id),
        packs: yield* fixture.packs,
        unpacks: yield* fixture.unpacks,
        stops: yield* fixture.stops,
        root: yield* sessions.get({ session: root.id }),
        child: yield* sessions.get({ session: child.id }),
        rootId: root.id,
        childId: child.id,
      };
    }),
  );

  expect(result.started.state).toBe("moving");
  expect(result.started.from).toBe(alpha);
  expect(result.move?.state).toBe("done");
  expect(result.move?.message).toBe("Moved to Beta");
  expect(result.move?.sessions).toEqual([result.rootId, result.childId]);
  expect(result.packs.map((pack) => [pack.machine, pack.members])).toEqual([
    ["alpha", [result.childId]],
  ]);
  expect(result.unpacks.map((unpack) => unpack.machine)).toEqual(["beta"]);
  expect(result.stops).toEqual([result.childId, result.rootId]);
  expect(result.root.machine).toBe(beta);
  expect(result.root.directory).toBe(`/landed/${result.rootId}`);
  expect(result.child.machine).toBe(beta);
});

test("a start is refused with its reason: the same machine, a machine nothing moves to, one that's away, and a session already moving", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* connected;
      const moves = yield* Service;
      const root = yield* worker();
      const third = yield* worker();

      yield* fixture.connect("gamma", { tools: [] });

      const refusal = (to: string) =>
        moves.start({ session: root.id, to: MachineId.make(to) }).pipe(
          Effect.flip,
          Effect.map((error) => error.message),
        );

      const same = yield* refusal("alpha");
      const unknown = yield* refusal("gamma");

      yield* fixture.disconnect("beta");
      yield* moves.start({ session: root.id, to: beta });
      yield* settle;

      const again = yield* refusal("beta");

      yield* fixture.disconnect("alpha");

      const offline = yield* moves.start({ session: third.id, to: beta }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );

      return { same, unknown, again, offline };
    }),
  );

  expect(result.same).toBe("It's already on Alpha");
  expect(result.unknown).toBe("Gamma isn't a machine sessions move to");
  expect(result.again).toBe("Session is already moving to Beta");
  expect(result.offline).toContain("Alpha is offline");
});

test("a session that's a member of an open move is refused too, not only the one the move was started on", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* connected;
      const moves = yield* Service;
      const root = yield* worker();
      const child = yield* worker(root.id);

      yield* fixture.disconnect("beta");
      yield* moves.start({ session: root.id, to: beta });
      yield* settle;

      return yield* moves.start({ session: child.id, to: beta }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );
    }),
  );

  expect(result).toBe("Worker is already moving to Beta");
});

test("a move to a machine that's away waits with the session held, and lands when it's back", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* connected;
      const moves = yield* Service;
      const root = yield* worker();

      yield* fixture.disconnect("beta");

      const started = yield* moves.start({ session: root.id, to: beta });

      yield* settle;

      const waiting = yield* moveOf(started.id);
      const stopsWhileWaiting = yield* fixture.stops;
      const unpacksWhileWaiting = yield* fixture.unpacks;

      yield* fixture.connect("beta", machine);
      yield* settle;

      return {
        waiting,
        stopsWhileWaiting,
        unpacksWhileWaiting,
        done: yield* moveOf(started.id),
        stops: yield* fixture.stops,
        id: root.id,
      };
    }),
  );

  expect(result.waiting?.state).toBe("waiting");
  expect(result.waiting?.message).toBe("Waiting for Beta to come back");
  expect(result.stopsWhileWaiting).toEqual([]);
  expect(result.unpacksWhileWaiting).toEqual([]);
  expect(result.done?.state).toBe("done");
  expect(result.stops).toEqual([result.id]);
});

test("only a waiting move can be cancelled, which leaves the original where it is", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* connected;
      const moves = yield* Service;
      const sessions = yield* Sessions.Service;
      const root = yield* worker();
      const other = yield* worker();

      yield* fixture.disconnect("beta");

      const waiting = yield* moves.start({ session: root.id, to: beta });

      yield* settle;

      const cancelled = yield* moves.cancel({ move: waiting.id });

      const again = yield* moves.cancel({ move: waiting.id }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );

      yield* fixture.connect("beta", machine);
      yield* settle;

      // A move that landed with its originals' machine away is past cancelling
      yield* fixture.disconnect("beta");

      const landing = yield* moves.start({ session: other.id, to: beta });

      yield* settle;
      yield* fixture.disconnect("alpha");
      yield* fixture.connect("beta", machine);
      yield* settle;

      const landed = yield* moveOf(landing.id);

      const tooLate = yield* moves.cancel({ move: landing.id }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );

      yield* fixture.connect("alpha", machine);
      yield* settle;

      return {
        cancelled,
        again,
        stops: yield* fixture.stops,
        original: yield* sessions.get({ session: root.id }),
        landed,
        tooLate,
        done: yield* moveOf(landing.id),
        other: other.id,
      };
    }),
  );

  expect(result.cancelled.state).toBe("cancelled");
  expect(result.again).toBe("That move is already cancelled");
  expect(result.original.machine).toBe(alpha);
  expect(result.landed?.state).toBe("landed");
  expect(result.tooLate).toBe("That move has landed, so it can't be cancelled");
  expect(result.done?.state).toBe("done");
  expect(result.stops).toEqual([result.other]);
});

test("a pack or a landing that fails ends the move with its reason and leaves the originals alone", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* connected;
      const moves = yield* Service;
      const sessions = yield* Sessions.Service;
      const root = yield* worker();
      const other = yield* worker();

      yield* Ref.set(fixture.packFails, "Its OpenCode can't be reached");

      const packing = yield* moves.start({ session: root.id, to: beta });

      yield* settle;
      yield* Ref.set(fixture.packFails, undefined);
      yield* Ref.set(fixture.unpackFails, "The folder is in the way");

      const landing = yield* moves.start({ session: other.id, to: beta });

      yield* settle;

      return {
        packed: yield* moveOf(packing.id),
        landed: yield* moveOf(landing.id),
        stops: yield* fixture.stops,
        root: yield* sessions.get({ session: root.id }),
        other: yield* sessions.get({ session: other.id }),
      };
    }),
  );

  expect(result.packed?.state).toBe("failed");
  expect(result.packed?.message).toBe("Its OpenCode can't be reached");
  expect(result.landed?.state).toBe("failed");
  expect(result.landed?.message).toBe(
    "Couldn't land on Beta: The folder is in the way",
  );
  expect(result.stops).toEqual([]);
  expect(result.root.machine).toBe(alpha);
  expect(result.other.machine).toBe(alpha);
});

test("a session Upkeep doesn't know moves too, found on the machine that has it, and is not linked", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* connected;
      const moves = yield* Service;
      const sessions = yield* Sessions.Service;
      const id = SessionId.make("ses_plain");

      yield* fixture.adopt("alpha", id);

      const started = yield* moves.start({ session: id, to: beta });

      yield* settle;

      return {
        started,
        move: yield* moveOf(started.id),
        known: yield* sessions.get({ session: id }).pipe(Effect.option),
        stops: yield* fixture.stops,
      };
    }),
  );

  expect(result.started.from).toBe(alpha);
  expect(result.started.title).toBe("ses_plain");
  expect(result.move?.state).toBe("done");
  expect(result.known._tag).toBe("None");
  expect(result.stops).toEqual(["ses_plain"]);
});

test("an ended move stays in the list for an hour", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* connected;
      const moves = yield* Service;
      const root = yield* worker();

      yield* Ref.set(fixture.packFails, "Its OpenCode can't be reached");

      const started = yield* moves.start({ session: root.id, to: beta });

      yield* settle;

      const soon = yield* moves.list();

      yield* TestClock.adjust("2 hours");

      const later = yield* moves.list();

      return { started, soon, later };
    }),
  );

  expect(result.soon.moves.map((move) => move.id)).toEqual([result.started.id]);
  expect(result.soon.moves.every((move) => moveEnded(move.state))).toBe(true);
  expect(result.later.moves).toEqual([]);
  expect(result.later.targets).toEqual([alpha, beta]);
});

test("a move the old machine refuses at its check never starts: nothing is packed, no move is listed", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* connected;
      const moves = yield* Service;
      const root = yield* worker();

      yield* Ref.set(
        fixture.checkRefuses,
        "Its checkouts have 70 MiB of changes to carry",
      );

      const refusal = yield* moves
        .start({ session: root.id, to: beta })
        .pipe(Effect.flip);

      yield* settle;

      return {
        refusal,
        listed: yield* moves.list(),
        packs: yield* fixture.packs,
        checks: yield* fixture.checks,
        events: yield* fixture.events,
      };
    }),
  );

  expect(result.refusal.message).toBe(
    "Its checkouts have 70 MiB of changes to carry",
  );
  expect(result.listed.moves).toEqual([]);
  expect(result.checks).toEqual(["alpha"]);
  expect(result.packs).toEqual([]);
  expect(result.events.some((event) => event.startsWith("pack"))).toBe(false);
});

test("a link to the new machine that drops after it landed leaves the move waiting with the pack kept, and lands once when it's back", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* connected;
      const moves = yield* Service;
      const packs = yield* Packs;
      const sessions = yield* Sessions.Service;
      const root = yield* worker();

      // The first ask and its three retries all lose their answer
      yield* Ref.set(fixture.unpackDrops, 4);

      const started = yield* moves.start({ session: root.id, to: beta });

      yield* settle;

      const waiting = yield* moveOf(started.id);
      const keptWhileWaiting = yield* packs.read(started.id);
      const whileWaiting = yield* sessions.get({ session: root.id });
      const eventsWhileWaiting = yield* fixture.events;

      yield* fixture.disconnect("beta");
      yield* fixture.connect("beta", machine);
      yield* settle;

      return {
        waiting,
        keptWhileWaiting,
        whileWaiting,
        eventsWhileWaiting,
        done: yield* moveOf(started.id),
        keptAfter: yield* packs.read(started.id),
        events: yield* fixture.events,
        stops: yield* fixture.stops,
        root: yield* sessions.get({ session: root.id }),
        id: root.id,
      };
    }),
  );

  expect(result.waiting?.state).toBe("waiting");
  expect(result.waiting?.message).toBe("Waiting for Beta to come back");
  expect(result.keptWhileWaiting._tag).toBe("Some");
  expect(result.whileWaiting.machine).toBe(alpha);
  expect(
    result.eventsWhileWaiting.filter((event) => event.startsWith("import")),
  ).toEqual([`import beta ${result.id}`]);
  expect(result.done?.state).toBe("done");
  expect(result.keptAfter._tag).toBe("None");
  expect(result.events.filter((event) => event.startsWith("import"))).toEqual([
    `import beta ${result.id}`,
  ]);
  expect(result.stops).toEqual([result.id]);
  expect(result.root.machine).toBe(beta);
});

test("a move can't be cancelled once the new machine was asked to land, and a refusal from it fails the move and drops the pack", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* connected;
      const moves = yield* Service;
      const packs = yield* Packs;
      const root = yield* worker();
      const other = yield* worker();

      yield* Ref.set(fixture.unpackDrops, 4);

      const landing = yield* moves.start({ session: root.id, to: beta });

      yield* settle;

      const cancel = yield* moves.cancel({ move: landing.id }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );

      yield* Ref.set(fixture.unpackDrops, 0);
      yield* Ref.set(fixture.unpackFails, "The folder is in the way");
      yield* fixture.disconnect("beta");
      yield* fixture.connect("beta", machine);
      yield* settle;

      const refused = yield* moveOf(landing.id);

      yield* Ref.set(fixture.unpackFails, undefined);

      const ended = yield* moves.start({ session: other.id, to: beta });

      yield* settle;

      return {
        cancel,
        refused,
        keptRefused: yield* packs.read(landing.id),
        ended: yield* moveOf(ended.id),
        keptDone: yield* packs.read(ended.id),
      };
    }),
  );

  expect(result.cancel).toBe(
    "That move has started landing, so it can't be cancelled",
  );
  expect(result.refused?.state).toBe("failed");
  expect(result.refused?.message).toBe(
    "Couldn't land on Beta: The folder is in the way",
  );
  expect(result.keptRefused._tag).toBe("None");
  expect(result.ended?.state).toBe("done");
  expect(result.keptDone._tag).toBe("None");
});

/**
 * Moves over workers that say they landed `sessions` whatever they were asked
 * to, as an older one does when it's handed another session's pack.
 */
const landing = (sessions: Array<SessionId>) =>
  layerSql.pipe(
    Layer.provide(
      Layer.effect(
        Channel,
        Effect.gen(function* () {
          const channel = yield* Channel;

          return Channel.of({
            ...channel,
            worker: (id) =>
              channel.worker(id).pipe(
                Effect.map(
                  Option.map((client) =>
                    Object.assign({}, client, {
                      "worker.unpackSession": () =>
                        Effect.succeed({
                          sessions: sessions.map((session) => ({
                            id: session,
                            directory: "/landed",
                          })),
                        }),
                    }),
                  ),
                ),
              ),
          });
        }),
      ),
    ),
    Layer.provideMerge(sessionsLayer()),
  );

test("a landing without the move's session, or with one the move isn't for, fails the move and relocates nothing", async () => {
  for (const extra of [false, true]) {
    const arrived: Array<SessionId> = [];

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* connected;
        const moves = yield* Service;
        const sessions = yield* Sessions.Service;
        const root = yield* worker();
        const other = yield* worker();

        // The other session alone, then the move's own with it
        arrived.push(other.id, ...(extra ? [root.id] : []));

        const started = yield* moves.start({ session: root.id, to: beta });

        yield* settle;

        return {
          move: yield* moveOf(started.id),
          root: yield* sessions.get({ session: root.id }),
          other: yield* sessions.get({ session: other.id }),
        };
      }).pipe(Effect.provide(landing(arrived))),
    );

    expect(result.move?.state).toBe("failed");
    expect(result.move?.message).toBe(
      "Couldn't land on Beta: what landed there isn't the copy of this move",
    );
    expect(result.root.machine).toBe(alpha);
    expect(result.other.machine).toBe(alpha);
  }
});

test("moving a waiting start is refused in plain words, with nothing asked of a machine", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* connected;

      const stand = yield* SessionsFixture;
      const moves = yield* Service;
      const sessions = yield* Sessions.Service;

      yield* stand.busy("alpha", true);
      yield* stand.busy("beta", true);

      const waiting = yield* sessions.start({
        title: "Waiting",
        role: "builder",
        why: "To be moved",
        prompt: "go",
      });

      const refused = yield* Effect.flip(
        moves.start({ session: waiting.id, to: beta }),
      );

      return { refused, checks: yield* stand.checks };
    }),
  );

  expect(Predicate.isTagged(result.refused, "MoveRefused")).toBe(true);
  expect(result.refused).toMatchObject({
    message:
      "Waiting hasn't started yet, it's waiting for a machine, so there's nothing to move",
  });
  expect(result.checks).toEqual([]);
});

// Handing over, from the copy of a session whose machine is away

const able = { ...machine, handover: true };

const bothAble = Effect.gen(function* () {
  const fixture = yield* Fixture;

  yield* fixture.connect("alpha", able);
  yield* fixture.connect("beta", able);

  return fixture;
});

const builder = Sessions.Service.use((sessions) =>
  sessions.start({
    title: "Builder",
    role: "builder",
    why: "To be handed over",
    prompt: "go",
    machine: alpha,
  }),
);

/** Keeps alpha's copy of the session, with a subagent's transcript in it. */
const copied = (session: SessionId) =>
  Snapshots.use((snapshots) =>
    snapshots.keep({
      session,
      machine: alpha,
      pack: Stream.succeed(
        new TextEncoder().encode(
          JSON.stringify({
            sessions: [{ id: session }, { id: "ses_sub" }],
            folders: [],
          }),
        ),
      ),
      left: [],
      still: Effect.succeed(true),
    }),
  ).pipe(Effect.orDie);

const passed = (time: `${number} ${"seconds" | "minutes"}`) =>
  TestClock.adjust(time).pipe(Effect.andThen(settle));

const movesNow = Service.use((moves) => moves.list()).pipe(
  Effect.map((all) => all.moves),
);

const on = (session: SessionId) =>
  Sessions.Service.use((sessions) => sessions.get({ session }));

test("a session whose machine stays away is handed over from its copy, subagents and all, and tidied when it's back", async () => {
  await run(
    Effect.gen(function* () {
      const fixture = yield* bothAble;
      const session = yield* builder;

      yield* copied(session.id);
      yield* fixture.disconnect("alpha");
      yield* passed("4 minutes");

      expect(yield* movesNow).toEqual([]);

      yield* passed("90 seconds");

      const [move] = yield* movesNow;

      expect(move?.state).toBe("landed");
      expect(move?.sessions).toEqual([session.id, SessionId.make("ses_sub")]);
      expect((yield* on(session.id)).machine).toBe(beta);

      yield* fixture.connect("alpha", able);
      yield* settle;

      expect((yield* movesNow)[0]?.state).toBe("done");
    }),
  );
});

/** The real channel, beside the stand-in one that moves calls. */
class RealChannel extends Context.Service<
  RealChannel,
  (typeof Channel)["Service"]
>()("test/RealChannel") {}

// Moves reads when a machine went from the real Machines, fed by real links
const linked = (hooks: ServerHooks) =>
  layerSql.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        handlers(hooks),
        Authenticate.layer,
        Layer.effect(RealChannel, Channel).pipe(Layer.provide(layerChannel)),
      ).pipe(Layer.provideMerge(layerService)),
    ),
    Layer.provideMerge(sessionsLayer()),
  );

test("a machine whose link drops again during its hello is away from then, so its session is handed over only once that wait is up", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const hooks = yield* serverHooks;

        yield* Effect.gen(function* () {
          const fixture = yield* bothAble;

          const channel = yield* RealChannel;
          const connections = yield* Connections;

          const dial = (id: MachineId) =>
            attach(id).pipe(Effect.provideService(Channel, channel));

          const hello = (worker: StandIn) =>
            sayHello(worker, {
              capabilities: {
                ...capabilities,
                tools: ["opencode"],
                handover: true,
              },
            });

          const dropped = (id: MachineId) =>
            TestClock.withLive(
              until(connections.connected, (all) => !all.includes(id)),
            );

          const first = yield* dial(alpha);

          yield* hello(first);
          yield* hello(yield* dial(beta));

          const session = yield* builder;

          yield* copied(session.id);
          // Long enough that a wait counted from the server's start is over
          yield* passed("10 minutes");
          yield* first.drop;
          yield* dropped(alpha);
          // The channel moves calls is the stand-in's, so it loses alpha too
          yield* fixture.disconnect("alpha");

          const again = yield* dial(alpha);
          const ready = connections.ready;
          const settled = yield* Deferred.make<void>();

          // The link goes once the hello is saved, before it counts
          Object.assign(connections, {
            ready: (connection: Connection, persist: Effect.Effect<void>) =>
              ready(
                connection,
                persist.pipe(
                  Effect.andThen(again.drop),
                  Effect.andThen(TestClock.withLive(Effect.sleep("50 millis"))),
                ),
              ).pipe(Effect.ensuring(Deferred.succeed(settled, undefined))),
          });

          yield* Effect.exit(hello(again));
          yield* Deferred.await(settled);
          yield* passed("4 minutes");

          expect(yield* movesNow).toEqual([]);

          yield* passed("90 seconds");

          expect((yield* movesNow)[0]?.state).toBe("landed");
          expect((yield* on(session.id)).machine).toBe(beta);
        }).pipe(Effect.provide(linked(hooks)));
      }),
    ),
  );
});

test("a machine back before the new one is asked keeps its session", async () => {
  await run(
    Effect.gen(function* () {
      const fixture = yield* bothAble;
      const session = yield* builder;

      yield* copied(session.id);
      yield* fixture.disconnect("alpha", undefined, "shutting-down");
      yield* fixture.disconnect("beta");
      yield* Service.use((moves) =>
        moves.start({ session: session.id, to: beta }),
      );
      yield* settle;

      expect((yield* movesNow)[0]?.state).toBe("waiting");
      expect((yield* on(session.id)).movingTo).toBe(beta);

      yield* fixture.connect("alpha", able);
      yield* settle;

      expect((yield* movesNow)[0]?.state).toBe("cancelled");
      expect((yield* on(session.id)).machine).toBe(alpha);
      expect((yield* on(session.id)).movingTo).toBeUndefined();
      expect(yield* fixture.unpacks).toEqual([]);
    }),
  );
});

test("a move cancelled by hand is still told of, apart from the recent ones, while the machine it was leaving is away", async () => {
  await run(
    Effect.gen(function* () {
      const fixture = yield* bothAble;
      const moves = yield* Service;
      const session = yield* builder;

      yield* copied(session.id);
      yield* fixture.disconnect("alpha", undefined, "shutting-down");
      yield* fixture.disconnect("beta");

      const started = yield* moves.start({ session: session.id, to: beta });

      yield* settle;
      yield* moves.cancel({ move: started.id });
      yield* TestClock.adjust("2 hours");

      const away = yield* moves.list();

      expect(away.moves).toEqual([]);
      expect(away.leftThere?.map((move) => move.id)).toEqual([started.id]);

      // A restart of the server doesn't make it forget the cancel
      yield* fixture.connect("beta", able);

      yield* Effect.gen(function* () {
        const restarted = yield* Service;

        yield* passed("10 minutes");

        expect(yield* movesNow).toEqual([]);
        expect(
          (yield* restarted.list()).leftThere?.map((move) => move.id),
        ).toEqual([started.id]);
      }).pipe(Effect.provide(Layer.fresh(layerSql)));

      yield* fixture.connect("alpha", able);

      expect((yield* moves.list()).leftThere).toBeUndefined();
    }),
  );
});

test("with nowhere to go it waits, then hands over once there's somewhere", async () => {
  await run(
    Effect.gen(function* () {
      const fixture = yield* Fixture;

      yield* fixture.connect("alpha", able);
      // A worker without the landing check is never handed anything
      yield* fixture.connect("old", machine);

      const session = yield* builder;

      yield* copied(session.id);
      yield* fixture.disconnect("alpha");
      yield* passed("7 minutes");

      expect(yield* movesNow).toEqual([]);

      yield* fixture.connect("beta", able);
      yield* passed("15 seconds");

      expect((yield* on(session.id)).machine).toBe(beta);
    }),
  );
});

test("a copy made into a pack with no row is swept at the next start and handed over afresh", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const fixture = yield* Fixture;

      yield* fixture.connect("alpha", able);
      yield* fixture.connect("beta", able);

      const session = yield* builder;

      yield* copied(session.id);
      yield* fixture.disconnect("alpha");
      yield* Snapshots.use((snapshots) =>
        snapshots.copyToMove(session.id, alpha, MoveId.make("mv_cut")),
      );
      // The server stops here, and starts again long after
      yield* TestClock.adjust("20 minutes");

      yield* Effect.gen(function* () {
        const packs = yield* Packs;

        expect(Option.isNone(yield* packs.read("mv_cut"))).toBe(true);

        // Counted from this start, not from when the machine left
        yield* passed("4 minutes");

        expect(yield* movesNow).toEqual([]);

        yield* passed("90 seconds");

        expect((yield* on(session.id)).machine).toBe(beta);
      }).pipe(Effect.provide(Layer.fresh(layerSql)));
    }).pipe(Effect.provide(sessionsLayer())),
  );
});

test("what's sent to an idle session on an away machine arrives once, where it lands", async () => {
  await run(
    Effect.gen(function* () {
      const fixture = yield* bothAble;
      const sessions = yield* Sessions.Service;
      const session = yield* builder;

      yield* sessions.observe({ session: session.id, state: "idle" });
      yield* copied(session.id);
      yield* fixture.disconnect("alpha");
      yield* passed("10 minutes");

      expect(yield* movesNow).toEqual([]);

      const said = {
        key: "msg_later",
        session: session.id,
        text: "Carry on",
      };

      const told: Array<boolean | undefined> = [];

      yield* sessions.changes().pipe(
        Stream.runForEach((each) =>
          Effect.sync(() => {
            if (each.id === session.id) told.push(each.kept);
          }),
        ),
        Effect.forkChild({ startImmediately: true }),
      );

      yield* sessions.say(said);
      yield* sessions.say(said);
      yield* settle;

      // An open page hears that something now waits for it, once
      expect(told).toEqual([true]);

      yield* passed("15 seconds");
      yield* sessions.say(said);

      expect((yield* on(session.id)).machine).toBe(beta);
      expect(
        (yield* fixture.delivered).filter((each) => each.key === "msg_later"),
      ).toHaveLength(1);
    }),
  );
});

test("what must not be handed over stays", async () => {
  await run(
    Effect.gen(function* () {
      const fixture = yield* bothAble;
      const sessions = yield* Sessions.Service;
      const coordinator = yield* worker();
      const idle = yield* builder;
      const ended = yield* builder;
      const uncopied = yield* builder;

      yield* copied(coordinator.id);
      yield* sessions.observe({ session: idle.id, state: "idle" });
      yield* copied(idle.id);
      yield* copied(ended.id);
      yield* sessions.end({ session: ended.id });
      yield* fixture.disconnect("alpha");
      yield* passed("20 minutes");

      expect(yield* movesNow).toEqual([]);

      // Nor one whose worker was only stopped by hand, however long ago
      yield* fixture.connect("alpha", able);
      yield* copied(uncopied.id);
      yield* fixture.disconnect("alpha", undefined, "stopped");
      yield* passed("20 minutes");

      expect(yield* movesNow).toEqual([]);

      // A planned stop is still a stop by hand: its agents may be finishing there
      yield* fixture.connect("alpha", able);
      yield* copied(uncopied.id);
      yield* fixture.disconnect(
        "alpha",
        undefined,
        "stopped",
        "an OpenCode restart",
      );
      yield* passed("20 minutes");

      expect(yield* movesNow).toEqual([]);

      // Nor one from a worker that wouldn't stop it
      yield* fixture.connect("alpha", machine);
      yield* fixture.disconnect("alpha");
      yield* passed("20 minutes");

      expect(yield* movesNow).toEqual([]);
    }),
  );
});

test("someone asking skips the wait after a shutdown, but not for a lost link", async () => {
  await run(
    Effect.gen(function* () {
      const fixture = yield* bothAble;
      const moves = yield* Service;
      const session = yield* builder;

      yield* copied(session.id);
      yield* fixture.disconnect("alpha");

      const early = yield* moves
        .start({ session: session.id, to: beta })
        .pipe(Effect.flip);

      expect(early.message).toContain("try again in a few minutes");

      yield* fixture.connect("alpha", able);
      yield* fixture.disconnect("alpha", undefined, "shutting-down");
      yield* moves.start({ session: session.id, to: beta });
      yield* settle;

      expect((yield* on(session.id)).machine).toBe(beta);
    }),
  );
});

test("someone asking is refused while the old worker is stopped by hand", async () => {
  await run(
    Effect.gen(function* () {
      const fixture = yield* bothAble;
      const moves = yield* Service;
      const session = yield* builder;

      yield* copied(session.id);
      yield* fixture.disconnect("alpha", undefined, "stopped");
      yield* passed("3600 seconds");

      const refusal = yield* moves
        .start({ session: session.id, to: beta })
        .pipe(Effect.flip);

      expect(refusal.message).toContain("stopped by hand");
      expect((yield* on(session.id)).machine).toBe(alpha);
    }),
  );
});

test("while a session is leaving, compact, a model change and a fresh session are refused; a kept command it refuses once landed is told to its coordinator once", async () => {
  await run(
    Effect.gen(function* () {
      const fixture = yield* bothAble;
      const sessions = yield* Sessions.Service;
      const session = yield* builder;
      const coordinators = yield* Coordinators.Service;

      const chief = yield* sessions.start({
        title: "Coordinator: general",
        role: "coordinator",
        why: "To be told",
        prompt: "go",
        coordinator: session.owner.coordinator,
        machine: beta,
      });

      yield* coordinators.attachSession({
        coordinator: session.owner.coordinator,
        session: chief.id,
      });

      yield* sessions.observe({ session: session.id, state: "idle" });
      yield* copied(session.id);

      const held = yield* Held.Service;
      const cards = held.list({ kinds: ["permission"], states: ["open"] });

      yield* held.hold({
        key: `permission:${session.id}:per_1`,
        kind: "permission",
        coordinator: session.owner.coordinator,
        title: "Run it?",
        summary: "A command",
        choices: [],
        about: { session: session.id },
        urgent: true,
      });

      expect(yield* cards).toHaveLength(1);

      yield* fixture.disconnect("alpha");

      const command = (key: string, name: string) =>
        sessions.command({ key, session: session.id, name, text: "" });

      yield* command("c-1", "init");
      yield* command("c-2", "nope");

      const refused = yield* Effect.all([
        sessions.compact({ session: session.id }).pipe(Effect.flip),
        sessions
          .setModel({
            session: session.id,
            model: { providerID: "a", id: "b" },
          })
          .pipe(Effect.flip),
        sessions
          .fresh({ session: session.id, handover: "Carry on" })
          .pipe(Effect.flip),
      ]);

      expect(refused.map((error) => error._tag)).toEqual([
        "NoRunner",
        "NoRunner",
        "NoRunner",
      ]);

      yield* passed("10 minutes");
      yield* passed("15 seconds");

      // The card asked on the old machine is taken back
      expect(yield* cards).toEqual([]);

      expect(
        (yield* fixture.commands).map((each) => [each.machine, each.name]),
      ).toEqual([["beta", "init"]]);

      expect(
        (yield* fixture.delivered).filter((each) =>
          each.message.includes("refused /nope"),
        ),
      ).toHaveLength(1);
    }),
  );
});
