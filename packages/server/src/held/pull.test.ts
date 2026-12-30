/**
 * What's said about an approval: the thread hears a card is waiting and links
 * to it, and saying which sign-ins are the user's goes in the Log and the Inbox.
 */
import { expect, test } from "bun:test";
import { CurrentCaller } from "@upkeep/api/auth";
import { Held } from "@upkeep/api/held/Schema";
import {
  CoordinatorId,
  HeldId,
  InboxMessageId,
  InboxThreadId,
  LogEntryId,
} from "@upkeep/api/ids";
import { Sent } from "@upkeep/api/inbox/Schema";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import * as Infra from "@upkeep/api/infra/Service";
import { Entry, type NewEntry } from "@upkeep/api/log/Schema";
import { Service as Log } from "@upkeep/api/log/Service";
import { DateTime, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { layerMemory } from "../settings/testing.ts";
import { layerTest } from "../store/Config.ts";
import { claim } from "../tokens/claim.ts";
import { announce, threadUrl } from "./pull.ts";

const stands = () => {
  const sent: Array<unknown> = [];
  const logged: Array<NewEntry> = [];

  return {
    sent,
    logged,
    layer: Layer.mergeAll(
      Layer.mock(Inbox)({
        send: (input) => {
          sent.push(input);

          return Effect.succeed(
            Sent.make({
              thread: InboxThreadId.make("thr_1"),
              message: InboxMessageId.make("msg_1"),
            }),
          );
        },
      }),
      Layer.mock(Log)({
        append: (entry) =>
          Effect.map(DateTime.now, (at) => {
            logged.push(entry);

            return Entry.make({
              id: LogEntryId.make("log_1"),
              at,
              kind: entry.kind,
              text: entry.text,
              level: "warn",
              notable: true,
            });
          }),
      }),
    ),
  };
};

test("saying which sign-ins are yours is noted in the Log and the Inbox, with which and from where", async () => {
  const world = stands();

  await Effect.runPromise(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;

      const phone = yield* infra.issueToken({
        name: "phone",
        scope: "dashboard",
      });

      yield* claim({ ids: [phone.token.id] }).pipe(
        Effect.provideService(CurrentCaller, {
          token: phone.token.id,
          scope: "dashboard",
        }),
      );
    }).pipe(Effect.provide(Layer.mergeAll(layerMemory, world.layer))),
  );

  const text = world.logged[0]?.text;

  expect(text).toContain("from “phone”");
  expect(text).toContain("approve what's opened in your name: “phone”");
  expect(world.sent).toMatchObject([
    { subject: "Sign-ins that can approve", body: text },
  ]);
});

test("a card's thread opens at its Inbox's full address, once it has one", async () => {
  const found = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const addressOf = yield* threadUrl;

      yield* sql`INSERT INTO inbox_threads (id, subject, door) VALUES ('thr_1', 'Add a change', 'station')`;
      const before = yield* addressOf("Add a change");

      yield* sql`INSERT INTO inbox_addresses (door, url) VALUES ('station', 'https://inbox.example.test/')`;

      return [
        before,
        yield* addressOf("Add a change"),
        yield* addressOf("Another"),
      ];
    }).pipe(Effect.provide(layerMemory)),
  );

  expect(found).toEqual([
    undefined,
    "https://inbox.example.test/#thread=thr_1",
    undefined,
  ]);
});

test("the thread hears a card is waiting, with its link and nothing to answer", async () => {
  const world = stands();

  await Effect.runPromise(
    Effect.gen(function* () {
      const waiting = yield* announce;

      const item = Held.make({
        id: HeldId.make("held_1"),
        kind: "review",
        coordinator: CoordinatorId.make("upkeep"),
        title: "Open a pull request",
        summary: "",
        choices: [{ id: "approve", label: "Approve" }],
        about: { thread: "Add a change" },
        urgent: false,
        area: "work",
        state: "open",
        createdAt: yield* DateTime.now,
      });

      yield* waiting(item);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          world.layer,
          layerTest({ publicUrl: "https://upkeep.example/" }),
        ),
      ),
    ),
  );

  expect(world.sent).toEqual([
    {
      subject: "Add a change",
      standing: true,
      coordinator: "upkeep",
      body: "Waiting for your approval on Upkeep's page: [Open a pull request](https://upkeep.example/?sheet=review&held=held_1)",
    },
  ]);
});
