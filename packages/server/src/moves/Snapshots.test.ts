/**
 * Session copies: over a real folder, private files kept whole, handed to a
 * move and swept at start; over the real Sessions, said on the session they're
 * of and dropped when it ends or reaches the machine that holds them.
 */
import { expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { MachineId, SessionId } from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import { MoveId } from "@upkeep/api/moves/Schema";
import type { Session } from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import { Effect, FileSystem, Layer, Option, Queue, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { Relocation } from "../sessions/Relocation.ts";
import * as Config from "../store/Config.ts";
import * as Store from "../store/Store.ts";
import * as Packs from "./Packs.ts";
import { keeper, layer as snapshotsLayer, Snapshots } from "./Snapshots.ts";
import { Fixture, layer } from "./testing.ts";

const alpha = MachineId.make("alpha");
const beta = MachineId.make("beta");
const one = SessionId.make("ses_one");
const two = SessionId.make("ses_two");

const text = (value: string) => new TextEncoder().encode(value);

const packOf = (session: string) =>
  JSON.stringify({ sessions: [{ id: session }], folders: [] });

const onDisk = <A, E>(
  body: (
    stateDir: string,
  ) => Effect.Effect<
    A,
    E,
    Snapshots | Packs.Packs | FileSystem.FileSystem | SqlClient.SqlClient
  >,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const stateDir = yield* fs.makeTempDirectoryScoped();

        return yield* body(stateDir).pipe(
          Effect.provide(
            snapshotsLayer.pipe(
              Layer.provideMerge(Packs.layer),
              Layer.provide(Config.layerTest({ stateDir })),
              Layer.provideMerge(Store.layerMemory),
              Layer.provideMerge(BunFileSystem.layer),
              Layer.provideMerge(TestClock.layer()),
            ),
          ),
        );
      }).pipe(Effect.provide(BunFileSystem.layer)),
    ),
  );

test("a copy is a private file, handed to a move, kept when the next can't be taken and swept when dead or old", async () => {
  const outcome = await onDisk((stateDir) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const snapshots = yield* Snapshots;
      const packs = yield* Packs.Packs;
      const sql = yield* SqlClient.SqlClient;
      const folder = `${stateDir}/snapshots`;

      const mode = (path: string) =>
        fs.stat(path).pipe(Effect.map((info) => info.mode & 0o777));

      const keep = (session: SessionId) =>
        snapshots.keep({
          session,
          machine: alpha,
          pack: Stream.succeed(text(packOf(session))),
          left: [".env"],
          still: Effect.succeed(true),
        });

      const rows = sql<{
        readonly session: string;
        readonly bytes: number;
        readonly skipped: string | null;
      }>`SELECT session, bytes, skipped FROM session_snapshots ORDER BY session`;

      yield* keep(one);
      yield* keep(two);

      const modes = [
        yield* mode(folder),
        yield* mode(`${folder}/ses_one.pack`),
      ];

      yield* snapshots.skip(one, alpha, "too big", Effect.succeed(true));

      // A pack that breaks off leaves the earlier copy and no part file
      yield* Effect.exit(
        snapshots.keep({
          session: one,
          machine: alpha,
          pack: Stream.make(text("half")).pipe(
            Stream.concat(Stream.fail("gone")),
          ),
          left: [],
          still: Effect.succeed(true),
        }),
      );

      const moved = yield* snapshots.copyToMove(
        one,
        alpha,
        MoveId.make("mv_one"),
      );

      const notThere = yield* snapshots.copyToMove(
        one,
        beta,
        MoveId.make("mv_beta"),
      );

      const move = yield* packs
        .read("mv_one")
        .pipe(
          Effect.flatMap((kept) =>
            Option.isNone(kept)
              ? Effect.succeed("")
              : Stream.mkString(Stream.decodeText(kept.value)),
          ),
        );

      const skipped = yield* rows;
      const whole = (yield* fs.readDirectory(folder)).sort();

      // The old machine's copy is no use once another machine can't take one
      yield* snapshots.skip(two, beta, "too big", Effect.succeed(true));

      const elsewhere = {
        rows: yield* rows,
        files: yield* fs.readDirectory(folder),
        moved: yield* snapshots.copyToMove(two, beta, MoveId.make("mv_two")),
      };

      yield* fs.writeFileString(`${folder}/ses_gone.pack.part`, "half");
      yield* snapshots.sweep(new Map([["ses_one", alpha]]));

      const swept = {
        rows: yield* rows,
        files: yield* fs.readDirectory(folder),
      };

      yield* TestClock.adjust("8 days");
      yield* snapshots.sweep(new Map([["ses_one", alpha]]));

      return {
        modes,
        moved,
        notThere,
        move,
        skipped,
        whole,
        elsewhere,
        swept,
        old: {
          rows: yield* rows,
          files: yield* fs.readDirectory(folder),
        },
      };
    }),
  );

  expect(outcome.modes).toEqual([0o700, 0o600]);
  expect(Option.isSome(outcome.moved)).toBe(true);
  expect(Option.isSome(outcome.notThere)).toBe(false);
  expect(outcome.move).toBe(packOf("ses_one"));
  expect(outcome.skipped).toEqual([
    { session: "ses_one", bytes: packOf("ses_one").length, skipped: "too big" },
    { session: "ses_two", bytes: packOf("ses_one").length, skipped: null },
  ]);
  expect(outcome.whole).toEqual(["ses_one.pack", "ses_two.pack"]);
  expect(outcome.elsewhere).toEqual({
    rows: [
      {
        session: "ses_one",
        bytes: packOf("ses_one").length,
        skipped: "too big",
      },
      { session: "ses_two", bytes: 0, skipped: "too big" },
    ],
    files: ["ses_one.pack"],
    moved: Option.none(),
  });
  expect(outcome.swept).toEqual({
    rows: [
      {
        session: "ses_one",
        bytes: packOf("ses_one").length,
        skipped: "too big",
      },
    ],
    files: ["ses_one.pack"],
  });
  expect(outcome.old).toEqual({ rows: [], files: [] });
});

test("a session says it has a copy until it ends or reaches the machine that holds them", async () => {
  const kept = keeper.pipe(Layer.provideMerge(layer));

  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const fixture = yield* Fixture;
      const sessions = yield* Sessions.Service;
      const snapshots = yield* Snapshots;
      const relocation = yield* Relocation;
      const infra = yield* Infra.Service;

      yield* fixture.connect("alpha", { tools: ["opencode"] });
      yield* fixture.connect("beta", { tools: ["opencode"] });
      yield* infra.setSettings(
        Object.assign({}, yield* infra.settings(), {
          coordinatorMachine: beta,
        }),
      );

      const settle = Effect.gen(function* () {
        for (let turn = 0; turn < 40; turn++) yield* Effect.yieldNow;
      });

      const start = sessions.start({
        title: "Worker",
        role: "builder",
        why: "To be copied",
        prompt: "go",
        machine: alpha,
      });

      const ending = yield* start;
      const moving = yield* start;

      for (const session of [ending, moving])
        yield* snapshots.keep({
          session: session.id,
          machine: alpha,
          pack: Stream.succeed(text(packOf(session.id))),
          left: [],
          still: Effect.succeed(true),
        });

      const held = (session: SessionId) =>
        sessions
          .get({ session })
          .pipe(Effect.map((found) => found.snapshot?.bytes));

      const before = [yield* held(ending.id), yield* held(moving.id)];

      yield* sessions.observe({ session: ending.id, state: "ended" });
      yield* relocation.relocate({
        session: moving.id,
        machine: beta,
        runner: moving.runner,
        directory: moving.directory,
      });
      yield* settle;

      return {
        before,
        after: [yield* held(ending.id), yield* held(moving.id)],
        copies: [
          yield* snapshots.copyToMove(ending.id, alpha, MoveId.make("mv_a")),
          yield* snapshots.copyToMove(moving.id, alpha, MoveId.make("mv_b")),
        ],
      };
    }).pipe(Effect.provide(kept)),
  );

  expect(outcome).toEqual({
    before: [expect.any(Number), expect.any(Number)],
    after: [undefined, undefined],
    copies: [Option.none(), Option.none()],
  });
});

test("a copy goes once its session is on another machine, and the new machine's own stays", async () => {
  const kept = keeper.pipe(Layer.provideMerge(layer));

  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const fixture = yield* Fixture;
      const sessions = yield* Sessions.Service;
      const snapshots = yield* Snapshots;
      const relocation = yield* Relocation;

      yield* fixture.connect("alpha", { tools: ["opencode"] });
      yield* fixture.connect("beta", { tools: ["opencode"] });

      const settle = Effect.gen(function* () {
        for (let turn = 0; turn < 40; turn++) yield* Effect.yieldNow;
      });

      const moving = yield* sessions.start({
        title: "Worker",
        role: "builder",
        why: "To be copied",
        prompt: "go",
        machine: alpha,
      });

      const keep = (machine: MachineId) =>
        snapshots.keep({
          session: moving.id,
          machine,
          pack: Stream.succeed(text(packOf(moving.id))),
          left: [],
          still: Effect.succeed(true),
        });

      yield* keep(alpha);
      yield* relocation.relocate({
        session: moving.id,
        machine: beta,
        runner: moving.runner,
        directory: moving.directory,
      });
      yield* settle;

      const moved = yield* snapshots.copyToMove(
        moving.id,
        alpha,
        MoveId.make("mv_a"),
      );

      yield* keep(beta);
      yield* sessions.observe({ session: moving.id, state: "idle" });
      yield* settle;

      return [
        moved,
        yield* snapshots.copyToMove(moving.id, beta, MoveId.make("mv_b")),
      ];
    }).pipe(Effect.provide(kept)),
  );

  expect(outcome.map(Option.isSome)).toEqual([false, true]);
});

test("an old change event doesn't drop the copy the session's new machine made", async () => {
  // The keeper hears only what the test sends, so an event can arrive late
  const events = Effect.runSync(Queue.unbounded<Session>());

  const late = Layer.effect(
    Sessions.Service,
    Effect.gen(function* () {
      const sessions = yield* Sessions.Service;

      return Sessions.Service.of({
        ...sessions,
        changes: () => Stream.fromQueue(events),
      });
    }),
  );

  const kept = keeper.pipe(Layer.provide(late), Layer.provideMerge(layer));

  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const fixture = yield* Fixture;
      const sessions = yield* Sessions.Service;
      const snapshots = yield* Snapshots;
      const relocation = yield* Relocation;

      yield* fixture.connect("alpha", { tools: ["opencode"] });
      yield* fixture.connect("beta", { tools: ["opencode"] });

      const before = yield* sessions.start({
        title: "Worker",
        role: "builder",
        why: "To be copied",
        prompt: "go",
        machine: alpha,
      });

      yield* relocation.relocate({
        session: before.id,
        machine: beta,
        runner: before.runner,
        directory: before.directory,
      });
      yield* snapshots.keep({
        session: before.id,
        machine: beta,
        pack: Stream.succeed(text(packOf(before.id))),
        left: [],
        still: Effect.succeed(true),
      });
      yield* Queue.offer(events, before);

      for (let turn = 0; turn < 40; turn++) yield* Effect.yieldNow;

      return yield* snapshots.copyToMove(before.id, beta, MoveId.make("mv_a"));
    }).pipe(Effect.provide(kept)),
  );

  expect(Option.isSome(outcome)).toBe(true);
});
