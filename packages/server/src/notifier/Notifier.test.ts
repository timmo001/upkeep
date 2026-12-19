/**
 * The Notifier on its real `layerSql` over S1's `:memory:` store with the
 * real Log, Work, Held, Machines and channel (no worker connected), and a
 * recording push sender in place of the push service: the same key twice
 * inside ten minutes sends once, and again after them; a push the service
 * answers `PushGone` to removes that subscription; an urgent item Held
 * opens notifies by itself; a quiet hour stays quiet; and subscribing again
 * with one endpoint keeps one subscription.
 */
import { expect, test } from "bun:test";
import { Service as Held } from "@upkeep/api/held/Service";
import { CoordinatorId } from "@upkeep/api/ids";
import { Decision, type Notification } from "@upkeep/api/notifier/Schema";
import { Service as Notifier } from "@upkeep/api/notifier/Service";
import { DateTime, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { layer as heldLayer } from "../held/testing.ts";
import * as Machines from "../machines/Sql.ts";
import { layerSql } from "./Sql.ts";
import { fixedCalendar, recordingSender, type Sent } from "./testing.ts";

// A Friday, 09:00 UTC: work time, and a weekday.
const start = Date.parse("2026-12-18T09:00:00.000Z");

const clock = Layer.effectDiscard(TestClock.setTime(start)).pipe(
  Layer.provideMerge(TestClock.layer()),
);

interface Options {
  readonly workTime?: boolean;
  readonly away?: boolean;
}

const run = <A, E>(
  sent: Array<Sent>,
  body: Effect.Effect<A, E, Notifier | Held>,
  options: Options = {},
) =>
  Effect.runPromise(
    body.pipe(
      Effect.provide(
        layerSql.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              recordingSender(sent),
              Machines.layerChannel,
              fixedCalendar({
                workTime: options.workTime ?? true,
                away: options.away ?? false,
                changesAt: DateTime.makeUnsafe(start + 3_600_000),
              }),
            ),
          ),
          Layer.provideMerge(Machines.layerService),
          Layer.provideMerge(heldLayer()),
          Layer.provideMerge(clock),
        ),
      ),
    ),
  );

const notification = (fields: Partial<Notification> = {}): Notification => ({
  title: "Something happened",
  body: "Details",
  urgent: false,
  active: false,
  key: "k1",
  ...fields,
});

const phone = (endpoint: string) => ({
  endpoint,
  keys: { p256dh: "p", auth: "a" },
  label: endpoint,
});

test("the same key twice inside ten minutes sends once, and again after them", async () => {
  const sent: Array<Sent> = [];

  const result = await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;

      yield* notifier.subscribe(phone("https://push.example/a"));

      const first = yield* notifier.notify(notification());

      yield* TestClock.adjust(5 * 60 * 1000);
      const second = yield* notifier.notify(notification());

      yield* TestClock.adjust(6 * 60 * 1000);
      const third = yield* notifier.notify(notification());

      return { first, second, third };
    }),
  );

  expect(result.first._tag).toBe("Sent");
  expect(result.second).toEqual(
    Decision.cases.Quiet.make({ reason: "duplicate" }),
  );
  expect(result.third._tag).toBe("Sent");
  expect(sent).toHaveLength(2);

  expect(JSON.parse(sent[0]?.payload ?? "{}")).toMatchObject({
    title: "Something happened",
    tag: "k1",
  });
});

test("a push the service answers gone to removes that subscription", async () => {
  const sent: Array<Sent> = [];

  const result = await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;

      yield* notifier.subscribe(phone("https://push.example/gone"));
      yield* notifier.subscribe(phone("https://push.example/live"));

      const before = yield* notifier.subscriptions();

      yield* notifier.notify(notification({ urgent: true }));

      return { before, after: yield* notifier.subscriptions() };
    }),
  );

  expect(result.before).toHaveLength(2);
  expect(result.after.map((each) => each.label)).toEqual([
    "https://push.example/live",
  ]);

  expect(sent.map((each) => each.destination.endpoint)).toEqual([
    "https://push.example/live",
  ]);
});

test("an urgent item Held opens notifies by itself, and a quiet item doesn't", async () => {
  const sent: Array<Sent> = [];

  await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;
      const held = yield* Held;

      yield* notifier.subscribe(phone("https://push.example/a"));

      const item = (title: string, urgent: boolean) =>
        held.hold({
          kind: "asks-you",
          coordinator: CoordinatorId.make("general"),
          title,
          summary: `${title} needs you`,
          choices: [],
          about: {},
          urgent,
        });

      yield* item("Calm", false);
      const urgent = yield* item("Broken", true);

      for (let tick = 0; tick < 50; tick++) yield* Effect.yieldNow;

      expect(sent).toHaveLength(1);

      const body = JSON.parse(sent[0]?.payload ?? "{}");

      expect(body).toMatchObject({
        title: "Broken",
        tag: `held:${urgent.id}`,
        level: "alert",
      });
    }),
  );
});

test("an ordinary notification at night stays quiet, and an urgent one doesn't", async () => {
  const sent: Array<Sent> = [];

  const result = await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;

      yield* notifier.subscribe(phone("https://push.example/a"));

      const calm = yield* notifier.notify(notification({ key: "calm" }));

      const urgent = yield* notifier.notify(
        notification({ key: "urgent", urgent: true }),
      );

      return { calm, urgent };
    }),
    { workTime: false },
  );

  expect(result.calm._tag).toBe("Quiet");
  expect(result.urgent._tag).toBe("Sent");
  expect(sent).toHaveLength(1);
});

test("subscribing again with one endpoint keeps one subscription and the key is made once", async () => {
  const result = await run(
    [],
    Effect.gen(function* () {
      const notifier = yield* Notifier;

      const first = yield* notifier.subscribe(phone("https://push.example/a"));

      const again = yield* notifier.subscribe({
        ...phone("https://push.example/a"),
        label: "Renamed",
      });

      const key = yield* notifier.publicKey();
      const keyAgain = yield* notifier.publicKey();

      const missing = yield* notifier
        .unsubscribe({ id: "sub_nope" })
        .pipe(Effect.flip);

      yield* notifier.unsubscribe({ id: first.id });

      return {
        first,
        again,
        key,
        keyAgain,
        missing,
        after: yield* notifier.subscriptions(),
      };
    }),
  );

  expect(result.again.id).toBe(result.first.id);
  expect(result.again.label).toBe("Renamed");
  expect(result.key).toBe("public-key");
  expect(result.keyAgain).toBe("public-key");
  expect(result.missing._tag).toBe("SubscriptionNotFound");
  expect(result.after).toEqual([]);
});
