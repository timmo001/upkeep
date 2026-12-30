/**
 * What's said about an approval: the thread hears a card is waiting and links
 * to it, and saying which sign-ins are the user's goes in the Log and the Inbox.
 */
import { expect, test } from "bun:test";
import { CurrentCaller } from "@upkeep/api/auth";
import { saidOf } from "@upkeep/api/held/pull";
import { Held } from "@upkeep/api/held/Schema";
import {
  CoordinatorId,
  HeldId,
  InboxMessageId,
  InboxThreadId,
  LogEntryId,
  SessionId,
} from "@upkeep/api/ids";
import { Sent } from "@upkeep/api/inbox/Schema";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import * as Infra from "@upkeep/api/infra/Service";
import { Entry, type NewEntry } from "@upkeep/api/log/Schema";
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { DateTime, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { Channel } from "../machines/Channel.ts";
import { layerMemory } from "../settings/testing.ts";
import { layerTest } from "../store/Config.ts";
import { claim } from "../tokens/claim.ts";
import { announce, handIn, threadUrl } from "./pull.ts";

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

test("what the agent explained is kept where the card reads it", async () => {
  const session = SessionId.make("ses_1");

  const explained = {
    title: "Narrow the type",
    intent: "Narrows one type.",
    checks: "Typecheck passed; the browser suites weren't run.",
    message: "Approve opens the pull request.",
    chapters: [{ title: "The type", overview: "One union.", files: [] }],
  };

  const world = Layer.mergeAll(
    Layer.mock(Sessions)({
      get: () =>
        Effect.succeed({
          id: session,
          title: "Narrow the type",
          state: "running",
          machine: "station",
          owner: { coordinator: CoordinatorId.make("upkeep") },
        } as never),
    }),
    Layer.mock(Machines)({
      list: () =>
        Effect.succeed([
          { id: "station", capabilities: { pulls: true } } as never,
        ]),
    }),
    Layer.mock(Channel)({
      worker: () =>
        Effect.succeed(
          Option.some({
            "worker.gatherPull": () =>
              Effect.succeed({
                card: {
                  repo: "acme/core",
                  headRepo: "acme/core",
                  branch: "narrow",
                  base: "main",
                  title: "Narrow the type",
                  body: "Narrows it.",
                  draft: false,
                  boxes: [],
                  shepherd: false,
                  hidden: {
                    comments: [],
                    template: false,
                    invisible: [],
                    mentions: [],
                  },
                },
                commits: [],
                diff: "",
              }),
          } as never),
        ),
    }),
  );

  const held = await Effect.runPromise(
    Effect.gen(function* () {
      const hand = yield* handIn;

      return yield* hand(
        { kind: "review", session } as never,
        { repo: "acme/core", explained } as never,
      );
    }).pipe(Effect.provide(world)),
  );

  // The card draws what `saidOf` says of this detail
  expect(saidOf(held.detail ?? {})).toBe(
    "Narrows one type.\n\nTypecheck passed; the browser suites weren't run.\n\n**The type**\n\nOne union.",
  );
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
