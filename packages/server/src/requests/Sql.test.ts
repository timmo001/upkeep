/**
 * Requests spoken to a home speaker, on the real `layerSql` over `:memory:`,
 * a test clock and a stand-in Home Assistant: the reply names the request and
 * says where it was spoken, General is given only that conversation, and a
 * reply is announced only when the speaker has stopped waiting, on that
 * speaker alone and in the daytime. And the files a request takes, over
 * `Files` in memory.
 */
import { expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { CurrentCaller } from "@upkeep/api/auth";
import { maxAttachmentBytes } from "@upkeep/api/files";
import * as Infra from "@upkeep/api/infra/Service";
import { Service } from "@upkeep/api/requests/Service";
import { Effect, Layer, Option, Ref, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { recordSessions, testLayer } from "../coordinators/testing.ts";
import { TokenPush } from "../notifier/TokenPush.ts";
import { layerSql as infraSql } from "../settings/Sql.ts";
import * as Secrets from "../tokens/Secrets.ts";
import { Files, layerMemory } from "./Files.ts";
import { HomeAssistant } from "./HomeAssistant.ts";
import { layerSql } from "./Sql.ts";

const announced: Array<readonly [string, ReadonlyArray<string>]> = [];

const layer = layerSql.pipe(
  Layer.provide(Layer.succeed(TokenPush, { send: () => Effect.succeed(0) })),
  Layer.provide(
    Layer.succeed(HomeAssistant, {
      home: Effect.succeed({ people: [], speakers: [] }),
      state: () => Effect.succeed(Option.some("home")),
      update: () => Effect.succeedNone,
      atHome: Effect.succeed(Option.some(["Alex"])),
      announce: (message, satellites) =>
        Effect.sync(() => {
          announced.push([message, satellites]);

          return true;
        }),
    }),
  ),
  Layer.provideMerge(layerMemory),
  Layer.provideMerge(infraSql.pipe(Layer.provide(Secrets.layerRandom))),
  Layer.provideMerge(testLayer),
  Layer.provide(BunFileSystem.layer),
);

test("a spoken request's reply names it, keeps to its conversation and is announced on its speaker only once it's stopped waiting, in the daytime", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const requests = yield* Service;
      const { wakes } = yield* recordSessions;

      const { token } = yield* infra.issueToken({
        name: "Home speakers",
        scope: "light",
      });

      // Settings' speakers are for a light user's phone, never a spoken one
      yield* infra.setSettings(
        Object.assign({}, yield* infra.settings(), {
          speakers: ["assist_satellite.hall"],
        }),
      );

      const say = (text: string, room: string, conversation: string) =>
        requests
          .send({
            text,
            satellite: `assist_satellite.${room}`,
            area: room,
            conversation,
          })
          .pipe(
            Effect.provideService(CurrentCaller, {
              token: token.id,
              scope: "light",
            }),
          );

      // The clock starts at midnight UTC, the test config's zone: on to midday
      yield* TestClock.adjust("12 hours");

      const kitchen = yield* say("Is the bin out?", "kitchen", "talk_1");

      yield* TestClock.adjust("20 seconds");

      const looking = yield* requests.reply({
        request: kitchen.id,
        text: "Looking",
        announce: false,
      });

      const soon = yield* requests.reply({
        request: kitchen.id,
        text: "Yes, it's out",
      });

      yield* say("Play the radio", "office", "talk_2");
      yield* say("Which bin?", "kitchen", "talk_1");

      const [, office, followUp] = (yield* Ref.get(wakes)).map(
        (wake) => wake.message,
      );

      yield* TestClock.adjust("11 minutes");

      const late = yield* requests.reply({
        request: kitchen.id,
        text: "The green one",
      });

      yield* TestClock.adjust("9 hours");

      const night = yield* requests.reply({
        request: kitchen.id,
        text: "Too late to say",
      });

      return {
        reply: soon.message,
        interim: looking.message.interim,
        outcomes: [looking, soon, late, night].map((each) => each.announced),
        office,
        followUp,
      };
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provide(TestClock.layer()),
    ),
  );

  expect(result.reply).toMatchObject({
    from: "general",
    satellite: "assist_satellite.kitchen",
    area: "kitchen",
    conversation: "talk_1",
    replyTo: expect.stringMatching(/^req_/),
  });
  expect(result.reply.interim).toBeUndefined();
  expect(result.interim).toBe(true);
  expect(result.outcomes).toEqual([
    "not-asked",
    "announced",
    "announced",
    "night",
  ]);
  expect(announced).toEqual([["The green one", ["assist_satellite.kitchen"]]]);

  // Another room's conversation starts fresh; the same one is carried on
  expect(result.office).toContain("This is a fresh conversation");
  expect(result.office).not.toContain("Is the bin out?");
  expect(result.followUp).toContain("> Is the bin out?");
  expect(result.followUp).toContain("> Yes, it's out");
  expect(result.followUp).not.toContain("Play the radio");
});

test("a request takes only the sender's unbound files, starts or wakes General with them, keeps them for another try when it doesn't go, and sweeps what nothing took, then what it took", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const requests = yield* Service;
      const files = yield* Files;
      const { wakes, started, general } = yield* recordSessions;

      const issue = (name: string) =>
        infra
          .issueToken({ name, scope: "light" })
          .pipe(Effect.map((issued) => issued.token.id));

      const sam = yield* issue("Sam");
      const alex = yield* issue("Alex");

      const upload = (thread: string, name: string, size = 3) =>
        files.write(
          { thread, name, mime: "image/png" },
          Stream.make(new Uint8Array(size)),
        );

      const send = (ids: ReadonlyArray<string>, text = "") =>
        requests.send({ text, files: ids }).pipe(
          Effect.provideService(CurrentCaller, {
            token: sam,
            scope: "light",
          }),
          Effect.map((message) => message.files?.map((file) => file.name)),
          Effect.catchTag("NotDelivered", (error) =>
            Effect.succeed(error.refused ?? "unreachable"),
          ),
        );

      const hers = yield* upload(alex, "hers.png");
      const mine = yield* upload(sam, "mine.png");

      const theirs = yield* send([mine.id, hers.id]);

      const big = yield* Effect.forEach(["a", "b", "c"], (name) =>
        upload(sam, name),
      );

      // Three full files, without holding three in memory
      const sql = yield* SqlClient.SqlClient;

      yield* sql`UPDATE request_files SET bytes = ${maxAttachmentBytes}
        WHERE ${sql.in(
          "id",
          big.map((file) => file.id),
        )}`;

      const tooBig = yield* send(big.map((file) => file.id));

      const megabyte = new Uint8Array(1024 * 1024);

      const oversize = yield* files
        .write(
          { thread: sam, name: "d", mime: "image/png" },
          Stream.fromIterable(
            Array.from(
              { length: maxAttachmentBytes / megabyte.length + 1 },
              () => megabyte,
            ),
          ),
        )
        .pipe(
          Effect.as("kept"),
          Effect.catchTag("FileTooLarge", () => Effect.succeed("refused")),
        );

      yield* Ref.set(general, "unreachable");

      const unreachable = yield* send([mine.id]);

      yield* Ref.set(general, "none");

      const cold = yield* send([mine.id]);
      const again = yield* send([mine.id]);
      const before = yield* requests.list({ thread: sam });

      yield* TestClock.adjust("61 minutes");
      yield* files.sweep();

      const swept = yield* Effect.forEach([hers, ...big], (file) =>
        files.read(file.id).pipe(Effect.map(Option.isNone)),
      );

      const kept = Option.isSome(yield* files.read(mine.id));

      yield* TestClock.adjust("30 days");
      yield* files.sweep();

      return {
        theirs,
        tooBig,
        oversize,
        unreachable,
        cold,
        again,
        handovers: (yield* Ref.get(started)).map((spec) => ({
          files: spec.files?.map((id) => id === mine.id),
          words:
            spec.handover.includes("(no words; files attached)") &&
            spec.handover.includes("> mine.png (image/png, 3 B)"),
        })),
        woken: (yield* Ref.get(wakes)).length,
        read: before.map((message) =>
          message.files?.map((file) => file.id === mine.id),
        ),
        kept,
        swept,
        expired: Option.isNone(yield* files.read(mine.id)),
      };
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provide(TestClock.layer()),
    ),
  );

  expect(result).toEqual({
    theirs: "no-file",
    tooBig: "too-big",
    oversize: "refused",
    unreachable: "unreachable",
    cold: ["mine.png"],
    again: "no-file",
    handovers: [{ files: [true], words: true }],
    woken: 0,
    read: [[true]],
    kept: true,
    swept: [true, true, true, true],
    expired: true,
  });
  // It writes a whole over-limit file, which takes a while on a busy machine
}, 30_000);
