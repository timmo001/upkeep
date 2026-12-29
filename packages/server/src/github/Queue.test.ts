/**
 * The events queue's poller, one pull over a recorded Cloudflare reply: what
 * decodes is ingested, what doesn't is acknowledged and logged with its
 * delivery id rather than retried forever, and every message is acknowledged
 * once.
 */
import { expect, test } from "bun:test";
import type { Event } from "@upkeep/api/github/Schema";
import { Service as GitHub } from "@upkeep/api/github/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Effect, Layer, Redacted, Stream } from "effect";
import { layer as logLayer } from "../log/testing.ts";
import { pullOnce } from "./Queue.ts";
import { type Reply, type Seen, recordedHttp } from "./testing.ts";

const unused = () => Effect.die("Not used by this test");

const valid = {
  delivery: "d-good",
  event: "push",
  repo: "timmo001/upkeep",
  actor: "someone",
  bot: false,
  receivedAt: "2026-12-18T09:00:00.000Z",
};

const queue = {
  account: "acc",
  queue: "q",
  token: Redacted.make("cf-token"),
};

const pulled =
  (messages: ReadonlyArray<unknown>) =>
  (call: Seen): Reply =>
    call.path.endsWith("/messages/pull")
      ? { status: 200, body: { success: true, result: { messages } } }
      : { status: 200, body: { success: true, result: {} } };

const run = (messages: ReadonlyArray<unknown>) => {
  const ingested: Array<Event> = [];
  const seen: Array<Seen> = [];

  const github = Layer.succeed(
    GitHub,
    GitHub.of({
      ingest: (input) =>
        Effect.sync(() => {
          ingested.push(...input.events);

          return { accepted: input.events.length, duplicates: 0 };
        }),
      events: unused,
      token: unused,
      coAuthor: unused,
      attention: unused,
      refreshAttention: unused,
      attentionChanges: () => Stream.empty,
      shepherdList: unused,
      shepherdAdd: unused,
      shepherdUpdate: unused,
      shepherdStop: unused,
      shepherdRemove: unused,
      shepherdRecord: unused,
      shepherdEvents: unused,
    }),
  );

  return Effect.runPromise(
    Effect.gen(function* () {
      const count = yield* pullOnce(queue);
      const rows = yield* (yield* Log).read({ limit: 10 });

      return { count, rows: rows.entries, ingested, seen };
    }).pipe(
      Effect.provide(
        Layer.mergeAll(github, recordedHttp(pulled(messages), seen)).pipe(
          Layer.provideMerge(logLayer()),
        ),
      ),
    ),
  );
};

test("a pull ingests what decodes, drops and logs what doesn't, and acknowledges every message once", async () => {
  const result = await run([
    { id: "m1", lease_id: "l1", body: JSON.stringify(valid) },
    { id: "m2", lease_id: "l2", body: "not json" },
    { id: "m3", lease_id: "l3", body: { delivery: "d-bad", event: "" } },
    { id: "m4", lease_id: "l4", body: { ...valid, delivery: "d-object" } },
  ]);

  expect(result.count).toBe(4);
  expect(result.ingested.map((event) => String(event.delivery))).toEqual([
    "d-good",
    "d-object",
  ]);

  const pull = result.seen.find((call) => call.path.endsWith("/pull"));
  const ack = result.seen.filter((call) => call.path.endsWith("/ack"));

  expect(pull?.authorization).toBe("Bearer cf-token");
  expect(JSON.parse(pull?.body ?? "{}")).toMatchObject({ batch_size: 50 });
  expect(ack).toHaveLength(1);

  expect(
    JSON.parse(ack[0]?.body ?? "{}").acks.map(
      (each: { lease_id: string }) => each.lease_id,
    ),
  ).toEqual(["l2", "l3", "l1", "l4"]);

  expect(result.rows.map((row) => [row.kind, row.level, row.notable])).toEqual([
    ["system", "warn", false],
    ["system", "warn", false],
  ]);

  expect(result.rows.map((row) => row.text).join("\n")).toContain("d-bad");
  expect(result.rows.map((row) => row.text).join("\n")).toContain("m2");
});

test("an empty queue ingests and acknowledges nothing", async () => {
  const result = await run([]);

  expect(result.count).toBe(0);
  expect(result.ingested).toEqual([]);
  expect(result.seen.filter((call) => call.path.endsWith("/ack"))).toEqual([]);
});
