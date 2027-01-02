/**
 * Who a permission is asked of: the 15 minutes a coordinator has it, kept
 * across a restart, the card a request on the user's list gets, and the third
 * of a kind in a week.
 */
import { expect, test } from "bun:test";
import { type NewHeld, recordedLine } from "@upkeep/api/held/Schema";
import { Service } from "@upkeep/api/held/Service";
import { CoordinatorId, MachineId, SessionId } from "@upkeep/api/ids";
import { Effect, Layer, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { Asking } from "./Asking.ts";
import { layerSql } from "./Sql.ts";
import { beneath, onRecord } from "./testing.ts";

const upkeep = CoordinatorId.make("upkeep");
const session = SessionId.make("ses_worker");

const permission = (required: boolean): NewHeld => ({
  kind: "permission",
  key: `permission:ses_worker:per_${required}`,
  coordinator: upkeep,
  title: "Worker asks: git push",
  summary: "shell git push\nPermission per_1",
  choices: [],
  about: { session },
  permission: {
    id: "per_1",
    sentence: "Run `git push`",
    tool: "shell",
    code: "git push",
    language: "bash",
    sessionTitle: "Worker",
    machine: "box",
    ...(required && { required: true }),
  },
});

/** A server's Held over the test's store, gone again when `body` ends. */
const server = <A, E>(
  body: Effect.Effect<A, E, Service | Asking | SqlClient.SqlClient>,
) =>
  Effect.scoped(
    Layer.build(Layer.fresh(layerSql)).pipe(
      Effect.flatMap((built) => Effect.provideContext(body, built)),
    ),
  );

const run = <A, E>(
  body: Effect.Effect<A, E, Layer.Success<ReturnType<typeof beneath>>>,
) =>
  Effect.runPromise(
    body.pipe(Effect.provide(beneath()), Effect.provide(TestClock.layer())),
  );

test("a permission no coordinator answers is denied after 15 minutes, never the user's, counted across a restart and only once", async () => {
  const result = await run(
    Effect.gen(function* () {
      const held = yield* server(
        Effect.gen(function* () {
          yield* onRecord(session, "per_false");

          const item = yield* (yield* Asking).hold(permission(false), upkeep);

          yield* TestClock.adjust("10 minutes");

          return item;
        }),
      );

      return yield* server(
        Effect.gen(function* () {
          const service = yield* Service;
          const read = service.get({ held: held.id });

          yield* TestClock.adjust("4 minutes");
          const before = yield* read;

          yield* TestClock.adjust("70 seconds");
          const after = yield* read;

          const again = yield* (yield* Asking).passOn(held.id, "Again");

          return { held, before, after, again };
        }),
      );
    }),
  );

  expect(result.held.withCoordinator?.coordinator).toBe(upkeep);
  expect(result.before.withCoordinator).toEqual(result.held.withCoordinator);
  expect(result.after.state).toBe("answered");
  expect(result.after.passedOn).toBeUndefined();
  expect(result.after.answer?.choice).toBe("deny");
  expect(result.after.answer?.text).toContain(
    "Nobody answered this within 15 minutes",
  );
  expect(recordedLine(result.after.answer)).toBe(
    "Denied, as no coordinator answered in time",
  );
  expect(result.again).toBeUndefined();
});

test("a request on the user's list goes to a coordinator, General with no record of it, and offers only once and deny", async () => {
  const item = await run(
    server(Asking.use((asking) => asking.hold(permission(true), upkeep))),
  );

  expect(item.withCoordinator?.coordinator).toBe(CoordinatorId.make("general"));
  expect(item.choices.map((choice) => choice.id)).toEqual([
    "allow-once",
    "deny",
  ]);
});

test("a restart asked through a tool is a coordinator's that none may allow, and one an older server wrote down becomes so", async () => {
  const restart = (request: string) =>
    Service.use((held) =>
      held.asked({
        session,
        machine: MachineId.make("box"),
        request,
        action: "ha-bridge.write call_action homeassistant.restart",
        resources: ["ha-bridge_call_action homeassistant.restart"],
      }),
    );

  const card = (request: string): NewHeld =>
    Struct.assign(permission(false), {
      key: `permission:ses_worker:${request}`,
    });

  const result = await run(
    Effect.gen(function* () {
      const held = yield* server(
        Effect.gen(function* () {
          const asking = yield* Asking;

          yield* restart("per_new");

          const fresh = yield* asking.hold(card("per_new"), upkeep);

          // As an older server left one: with its coordinator, not required
          yield* onRecord(session, "per_old");

          const old = yield* asking.hold(card("per_old"), upkeep);
          const sql = yield* SqlClient.SqlClient;

          yield* sql`UPDATE permission_records SET asked = json_remove(
            json_set(asked, '$.action',
              'ha-bridge.write call_action homeassistant.restart'), '$.judged')
            WHERE request = 'per_old'`;

          yield* sql`UPDATE held SET permission =
            json_remove(permission, '$.action', '$.resources')
            WHERE id = ${old.id}`;

          // One from a tool that always asks, which was offered a lasting answer
          yield* onRecord(session, "per_once");

          const once = yield* asking.hold(card("per_once"), upkeep);

          yield* sql`UPDATE permission_records SET asked =
            json_remove(json_set(asked, '$.save', json('[]')), '$.judged')
            WHERE request = 'per_once'`;

          yield* sql`UPDATE held SET choices = json_insert(choices, '$[#]',
            json('{"id":"allow-everywhere","label":"Always"}'))
            WHERE id = ${once.id}`;

          return { fresh, old, once };
        }),
      );

      const after = yield* server(
        Effect.gen(function* () {
          const service = yield* Service;
          const asking = yield* Asking;
          const theirs = yield* asking.theirs(held.old.id);

          const barred = yield* Effect.forEach(
            [held.fresh, held.old, held.once],
            (item) => asking.barred(item.id),
          );

          yield* TestClock.adjust("1 minute");

          return {
            theirs,
            barred,
            old: yield* service.get({ held: held.old.id }),
            once: yield* service.get({ held: held.once.id }),
          };
        }),
      );

      return { ...held, ...after };
    }),
  );

  expect(result.once.withCoordinator?.coordinator).toBe(upkeep);
  expect(result.once.choices.map((choice) => choice.id)).toEqual([
    "allow-once",
    "deny",
  ]);
  expect(result.old.permission?.required).toBe(true);
  expect(result.theirs).toBe(true);

  expect(result.barred).toEqual([true, true, false]);

  for (const item of [result.fresh, result.old]) {
    expect(item.withCoordinator?.coordinator).toBe(upkeep);
    expect(item.permission?.required).toBe(true);
    expect(item.choices.map((choice) => choice.id)).toEqual([
      "allow-once",
      "deny",
    ]);
  }
});

test("a record that can't be read never stops the server, and no coordinator may allow its request", async () => {
  const damaged = [
    JSON.stringify({ resources: [] }),
    JSON.stringify({ action: "shell" }),
    JSON.stringify({ action: "shell", resources: "ls" }),
    "null",
    "not-json",
  ];

  const result = await run(
    Effect.gen(function* () {
      const cards = yield* server(
        Effect.gen(function* () {
          const asking = yield* Asking;
          const sql = yield* SqlClient.SqlClient;

          return yield* Effect.forEach(damaged, (asked, index) =>
            Effect.gen(function* () {
              const request = `per_${index}`;

              yield* onRecord(session, request);

              const item = yield* asking.hold(
                Struct.assign(permission(false), {
                  key: `permission:ses_worker:${request}`,
                }),
                upkeep,
              );

              yield* sql`UPDATE permission_records SET asked = ${asked}
                WHERE request = ${request}`;

              return item;
            }),
          );
        }),
      );

      return yield* server(
        Effect.gen(function* () {
          const service = yield* Service;
          const asking = yield* Asking;

          yield* TestClock.adjust("1 minute");

          // The audit's list still reads
          yield* service.records({});

          return yield* Effect.forEach(cards, (card) =>
            Effect.all({
              theirs: asking.theirs(card.id),
              barred: asking.barred(card.id),
              item: service.get({ held: card.id }),
            }),
          );
        }),
      );
    }),
  );

  for (const { theirs, barred, item } of result) {
    expect(theirs).toBe(true);
    expect(barred).toBe(true);
    expect(item.withCoordinator?.coordinator).toBe(upkeep);
    expect(item.permission?.required).toBe(true);
    expect(item.choices.map((choice) => choice.id)).toEqual([
      "allow-once",
      "deny",
    ]);
  }
});

test("the third request of a kind in a week is raised once, and neither the user's list nor the audit's counts", async () => {
  const result = await run(
    server(
      Effect.gen(function* () {
        const held = yield* Service;
        const asking = yield* Asking;

        const ask = (
          request: string,
          extra: {
            readonly required?: boolean;
            readonly parent?: SessionId;
          } = {},
          role: "builder" | null = "builder",
        ) =>
          held
            .asked({
              session,
              machine: MachineId.make("box"),
              request,
              action: "shell",
              resources: ["git push origin main"],
              save: ["git push *"],
              ...(role !== null && { role }),
              ...extra,
            })
            .pipe(Effect.andThen(asking.often(session, request)));

        const week = [
          yield* ask("per_1"),
          yield* ask("per_listed", { required: true }),
          // A session Upkeep doesn't own, which isn't counted, and a subagent's
          yield* ask("per_unowned", {}, null),
          yield* ask("per_child", { parent: SessionId.make("ses_parent") }),
          yield* ask("per_2"),
          yield* ask("per_3"),
          yield* ask("per_4"),
        ];

        yield* TestClock.adjust("8 days");

        return [
          ...week,
          yield* ask("per_5"),
          yield* ask("per_6"),
          yield* ask("per_7"),
        ];
      }),
    ),
  );

  expect(result.map((each) => each?.requests.length)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    3,
    undefined,
    undefined,
    undefined,
    undefined,
    3,
  ]);
  expect(result[4]?.kind).toBe("shell git push");
});

test("askedBy is redacted on the record and card and decides nothing", async () => {
  const token = "ghp_1234567890abcdef1234567890abcdef1234";

  const result = await run(
    server(
      Effect.gen(function* () {
        const held = yield* Service;
        const asking = yield* Asking;

        yield* held.asked({
          session,
          machine: MachineId.make("box"),
          request: "per_asked_by",
          action: "shell",
          resources: ["echo ok"],
          command: "echo ok",
          role: "builder",
          askedBy: {
            parts: [
              {
                part: `curl -H "Authorization: Bearer ${token}" https://example.com`,
                rule: "curl *",
              },
            ],
            text: `extra ${token}`,
          },
        });

        const item = yield* asking.hold(
          {
            key: `permission:${session}:per_asked_by`,
            kind: "permission",
            coordinator: upkeep,
            title: "Run echo",
            summary: "echo ok",
            choices: [],
            about: { session },
            permission: {
              id: "per_asked_by",
              sentence: "Run `echo`",
              tool: "shell",
              code: "echo ok",
              language: "bash",
              sessionTitle: "Builder",
              machine: "box",
              action: "shell",
              resources: ["echo ok"],
              askedBy: {
                parts: [
                  {
                    part: `curl -H "Authorization: Bearer ${token}" https://example.com`,
                    rule: "curl *",
                  },
                ],
              },
            },
          },
          upkeep,
        );

        return {
          records: yield* held.records({}),
          item,
          barred: yield* asking.barred(item.id),
        };
      }),
    ),
  );

  expect(JSON.stringify(result.records)).not.toContain(token);
  expect(JSON.stringify(result.item.permission?.askedBy)).not.toContain(token);
  expect(result.records[0]?.askedBy?.parts[0]?.rule).toBe("curl *");
  expect(result.records[0]?.askedBy?.text).toContain("[redacted]");
  expect(result.item.permission?.hidden).toBe(true);
  // Safe command stays non-barred even when askedBy mentions curl
  expect(result.barred).toBe(false);
});
