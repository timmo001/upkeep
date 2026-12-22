/**
 * Requests spoken to a home speaker, on the real `layerSql` over `:memory:`,
 * a test clock and a stand-in Home Assistant: the reply names the request and
 * says where it was spoken, General is given only that conversation, and a
 * reply is announced only when the speaker has stopped waiting, on that
 * speaker alone and in the daytime.
 */
import { expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { CurrentCaller } from "@upkeep/api/auth";
import * as Infra from "@upkeep/api/infra/Service";
import { Service } from "@upkeep/api/requests/Service";
import { Effect, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { recordSessions, testLayer } from "../coordinators/testing.ts";
import { TokenPush } from "../notifier/TokenPush.ts";
import { layerSql as infraSql } from "../settings/Sql.ts";
import * as Secrets from "../tokens/Secrets.ts";
import { HomeAssistant } from "./HomeAssistant.ts";
import { layerSql } from "./Sql.ts";

const announced: Array<readonly [string, ReadonlyArray<string>]> = [];

const layer = layerSql.pipe(
  Layer.provide(Layer.succeed(TokenPush, { send: () => Effect.succeed(0) })),
  Layer.provide(
    Layer.succeed(HomeAssistant, {
      home: Effect.succeed({ people: [], speakers: [] }),
      state: () => Effect.succeed(Option.some("home")),
      atHome: Effect.succeed(Option.some(["Alex"])),
      announce: (message, satellites) =>
        Effect.sync(() => {
          announced.push([message, satellites]);

          return true;
        }),
    }),
  ),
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
