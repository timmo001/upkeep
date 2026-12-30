import { expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import * as Config from "../store/Config.ts";
import * as Store from "../store/Store.ts";
import { learnInboxAddress, threadAddresses } from "./address.ts";

test("a thread opens at its door's Inbox, or the primary one's for one Upkeep didn't send in", async () => {
  const found = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`INSERT INTO inbox_threads (id, subject, door) VALUES ('sent', 's', 'station')`;
      yield* sql`INSERT INTO inbox_threads (id, subject, door) VALUES ('unpublished', 's', 'laptop')`;
      yield* learnInboxAddress("station", "https://station.example");
      yield* learnInboxAddress("desktop", "https://desktop.example");

      return yield* threadAddresses(
        ["sent", "unpublished", "linked"],
        "desktop",
      );
    }).pipe(
      Effect.provide(
        Store.layerMemory.pipe(Layer.provideMerge(Config.layerTest())),
      ),
    ),
  );

  expect([...found]).toEqual([
    ["sent", "https://station.example/"],
    ["linked", "https://desktop.example/"],
  ]);
});
