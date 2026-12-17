/**
 * Tests for Web Push persistence, VAPID key reuse, subscription lifecycle,
 * admin-token revocation cleanup, 404/410 pruning, closes reaching only the
 * phone app, what's on the phone kept in the store, each device's
 * notification settings kept and deciding who gets a push and when it
 * expires, and Inbox quick-answer payload construction.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { BunServices } from "@effect/platform-bun";
import type {
  PushPayload,
  PushSubscription,
} from "@timmo001/groundwork-pwa/push";
import { Domain } from "@upkeep/api";
import { expect, test } from "bun:test";
import { Effect, Layer, Option } from "effect";
import * as webPush from "web-push";
import { buildQuickAnswerReply } from "./Inbox";
import { Push, type PushSender } from "./Push";
import {
  addressed,
  decodeSeen,
  deliveryOf,
  type Device,
  emptySeen,
  encodeSeen,
  type Outgoing,
} from "./PushNotifier";
import { Store } from "./Store";
import { Tokens } from "./Tokens";

const sub = (
  id: string,
  endpoint: string,
  name = "Pixel 9",
  platform: "web" | "android" = "android",
): PushSubscription => ({
  endpoint,
  keys: { p256dh: `p256dh-${id}`, auth: `auth-${id}` },
  client: { id, name, platform },
});

const noopSender: PushSender = async () => undefined;

test("VAPID key pair persists across Push service starts on the same store", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;
      const storeLayer = Layer.succeed(Store, store);

      const firstKey = yield* Effect.gen(function* () {
        const push = yield* Push;

        return push.publicKey;
      }).pipe(
        Effect.provide(
          Push.layerWith(noopSender).pipe(Layer.provide(storeLayer)),
        ),
      );

      const secondKey = yield* Effect.gen(function* () {
        const push = yield* Push;

        return push.publicKey;
      }).pipe(
        Effect.provide(
          Push.layerWith(noopSender).pipe(Layer.provide(storeLayer)),
        ),
      );

      expect(firstKey.length).toBeGreaterThan(20);
      expect(secondKey).toBe(firstKey);
    }).pipe(
      Effect.provide(Store.layerFile(":memory:")),
      Effect.provide(BunServices.layer),
    ),
  );
});

test("subscriptions upsert by client id, delete by endpoint, and drop on admin token revoke", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const push = yield* Push;
      const tokens = yield* Tokens;

      yield* tokens.issue("admin", "pixel-9");
      yield* tokens.issue("admin", "laptop");

      yield* push.subscribe(
        sub("c1", "https://push.example/1", "Pixel 9"),
        "pixel-9",
      );
      yield* push.subscribe(
        sub("c2", "https://push.example/2", "Laptop", "web"),
        "laptop",
      );

      // Updating the same client replaces its endpoint
      yield* push.subscribe(
        sub("c1", "https://push.example/1-updated", "Pixel 9 Pro"),
        "pixel-9",
      );

      const afterUpsert = yield* push.subscriptions;

      expect(afterUpsert.length).toBe(2);
      expect(
        afterUpsert.find((each) => each.client.id === "c1")?.endpoint,
      ).toBe("https://push.example/1-updated");

      // Revoking pixel-9 drops its subscription while keeping laptop's
      yield* tokens.revoke("admin", "pixel-9");

      const afterRevoke = yield* push.subscriptions;

      expect(afterRevoke.map((each) => each.client.id)).toEqual(["c2"]);

      // Unsubscribing by endpoint removes the remaining subscription
      yield* push.unsubscribe("https://push.example/2");
      expect((yield* push.subscriptions).length).toBe(0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(Push.layerWith(noopSender), Tokens.layer).pipe(
          Layer.provideMerge(Store.layerFile(":memory:")),
        ),
      ),
      Effect.provide(BunServices.layer),
    ),
  );
});

test("send removes 404 and 410 subscriptions while keeping 500 and healthy ones", async () => {
  const delivered: Array<string> = [];

  const sender: PushSender = async (subscription) => {
    delivered.push(subscription.endpoint);

    if (subscription.endpoint.endsWith("/gone-410")) {
      throw new webPush.WebPushError(
        "Gone",
        410,
        {},
        "",
        subscription.endpoint,
      );
    }

    if (subscription.endpoint.endsWith("/missing-404")) {
      throw new webPush.WebPushError(
        "Not found",
        404,
        {},
        "",
        subscription.endpoint,
      );
    }

    if (subscription.endpoint.endsWith("/transient-500")) {
      throw new webPush.WebPushError(
        "Server error",
        500,
        {},
        "",
        subscription.endpoint,
      );
    }
  };

  await Effect.runPromise(
    Effect.gen(function* () {
      const push = yield* Push;

      yield* push.subscribe(sub("ok", "https://push.example/ok"), "a");
      yield* push.subscribe(sub("gone", "https://push.example/gone-410"), "b");
      yield* push.subscribe(
        sub("missing", "https://push.example/missing-404"),
        "c",
      );
      yield* push.subscribe(
        sub("transient", "https://push.example/transient-500"),
        "d",
      );

      yield* push.send(
        { title: "Test", body: "Hello" },
        { urgency: "high", ttl: 60 },
      );

      expect(delivered.length).toBe(4);

      const remaining = (yield* push.subscriptions).map(
        (each) => each.client.id,
      );

      expect(remaining).toEqual(["ok", "transient"]);
    }).pipe(
      Effect.provide(
        Push.layerWith(sender).pipe(
          Layer.provideMerge(Store.layerFile(":memory:")),
        ),
      ),
      Effect.provide(BunServices.layer),
    ),
  );
});

test("a close reaches only the phone app, and what's on the phone outlives a restart", async () => {
  const delivered: Array<string> = [];

  const sender: PushSender = async (subscription, payload) => {
    delivered.push(`${subscription.endpoint} ${payload}`);
  };

  await Effect.runPromise(
    Effect.gen(function* () {
      const push = yield* Push;
      const store = yield* Store;

      yield* push.subscribe(sub("phone", "https://push.example/phone"), "a");
      yield* push.subscribe(
        sub("browser", "https://push.example/browser", "Laptop", "web"),
        "b",
      );

      const close: Outgoing = {
        payload: { close: ["task:t1"] },
        urgency: "normal",
        category: null,
      };

      yield* push.send(close.payload, deliveryOf(close));

      expect(delivered).toEqual([
        'https://push.example/phone {"close":["task:t1"]}',
      ]);

      const seen = {
        ...emptySeen,
        shown: new Map([
          ["task:t1", { keys: new Set(["task:t1:5"]), from: null }],
        ]),
      };

      yield* store.setPushSeen(encodeSeen(seen));

      const kept = Option.flatMap(yield* store.pushSeen(), decodeSeen);

      expect(Option.getOrThrow(kept)).toEqual(seen);
    }).pipe(
      Effect.provide(
        Push.layerWith(sender).pipe(
          Layer.provideMerge(Store.layerFile(":memory:")),
        ),
      ),
      Effect.provide(BunServices.layer),
    ),
  );
});

test("each device keeps its own notification settings, every kind at its default until saved", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* Store;

      expect(yield* store.notificationSettingsOf("phone")).toEqual(
        Domain.defaultNotificationSettings,
      );

      const quiet = {
        ...Domain.defaultNotificationSettings,
        prompts: { on: false, closeMinutes: 30 },
      };

      yield* store.putNotificationSettings("phone", quiet);

      expect(yield* store.notificationSettingsOf("phone")).toEqual(quiet);
      expect(yield* store.notificationSettingsOf("laptop")).toEqual(
        Domain.defaultNotificationSettings,
      );
      expect([...(yield* store.notificationSettings())]).toEqual([
        ["phone", quiet],
      ]);

      // A record from before a kind existed takes that kind's default
      expect(
        Domain.decodeNotificationSettings(
          JSON.stringify({ prompts: { on: false, closeMinutes: 30 } }),
        ),
      ).toEqual(quiet);
    }).pipe(
      Effect.provide(Store.layerFile(":memory:")),
      Effect.provide(BunServices.layer),
    ),
  );
});

const categories = Domain.NotificationCategory.literals;

const ruleGen = gen.record({
  on: gen.bool(),
  closeMinutes: gen.constantFrom(1, 15, 60, 240),
});

const devicesGen = gen
  .array(
    gen.record({
      platform: gen.constantFrom<Device["platform"]>("web", "android"),
      rules: gen.array(ruleGen, {
        minLength: categories.length,
        maxLength: categories.length,
      }),
    }),
    { maxLength: 4 },
  )
  .map((each) =>
    each.map(({ platform, rules }, index): Device => ({
      client: `d${index}`,
      platform,
      settings: {
        ...Domain.defaultNotificationSettings,
        ...Object.fromEntries(
          categories.map((category, at) => [
            category,
            rules[at] ?? Domain.defaultNotificationRules[category],
          ]),
        ),
      },
    })),
  );

const outgoingGen = gen.oneOf(
  gen.constantFrom<Outgoing>({
    payload: { close: ["prompt:m:p1"] },
    urgency: "normal",
    category: null,
  }),
  gen.constantFrom(...categories).map((category): Outgoing => ({
    payload: { title: "Urgent", tag: `${category}:1`, level: "alert" },
    urgency: "high",
    category,
  })),
  gen
    .constantFrom("runningTasks", "runningWorkers")
    .map((category): Outgoing => ({
      payload: {
        title: "Work",
        ongoing: { id: `${category}:1`, status: "Working", started: 1 },
      },
      urgency: "normal",
      category,
    })),
  gen
    .constantFrom("runningTasks", "runningWorkers")
    .map((category): Outgoing => ({
      payload: {
        title: "Work",
        ongoing: {
          id: `${category}:1`,
          status: "Done",
          done: true,
          cancel: true,
        },
      },
      urgency: "normal",
      category,
    })),
);

const expiresOf = (payload: PushPayload) => Number(payload.data?.["expires"]);

propTest(
  "a push reaches only the devices with its kind on, each closing it after its own time, and ended work closes at once",
  property(
    outgoingGen,
    devicesGen,
    gen.int({ min: 0, max: 10 }),
    (outgoing, devices, now, cx) => {
      const sent = addressed(outgoing, devices, now);
      const { payload, category } = outgoing;

      if ("close" in payload || category === null) {
        cx.collect("close");
        expect(sent).toEqual([{ payload, options: deliveryOf(outgoing) }]);

        return;
      }

      if (payload.ongoing?.cancel === true) {
        cx.collect("ended");

        const want = devices
          .filter(
            (device) =>
              device.settings[category].on || device.platform === "android",
          )
          .map((device) => device.client);

        expect(sent.length).toBe(want.length === 0 ? 0 : 1);

        for (const each of sent) {
          expect(each.options.clients).toEqual(want);
          expect("close" in each.payload).toBe(false);

          if (!("close" in each.payload))
            expect(expiresOf(each.payload)).toBe(now);
        }

        return;
      }

      cx.collect(payload.ongoing === undefined ? "urgent" : "live");

      const reached = sent.flatMap((each) => each.options.clients ?? []);

      expect(reached.toSorted()).toEqual(
        devices
          .filter((device) => device.settings[category].on)
          .map((device) => device.client)
          .toSorted(),
      );

      for (const each of sent) {
        if ("close" in each.payload) throw new Error("a kind sent a close");

        const { data, ...rest } = each.payload;
        const minutes = (expiresOf(each.payload) - now) / 60_000;

        expect(rest).toEqual(payload);
        expect(data).toEqual({ expires: String(now + minutes * 60_000) });
        expect(each.options.ttl).toBeLessThanOrEqual(minutes * 60);

        for (const client of each.options.clients ?? [])
          expect(
            devices.find((device) => device.client === client)?.settings[
              category
            ].closeMinutes,
          ).toBe(minutes);
      }
    },
  ),
);

test("buildQuickAnswerReply builds question answers and plain word replies", () => {
  const threadWithQuestion = {
    thread: {
      thread_id: "thr_1",
      messages: [
        {
          id: "msg_1",
          author: { kind: "agent" },
          seq: 4,
          questions: [
            {
              key: "q-1",
              kind: "single",
              prompt: "Which strategy?",
              state: "open",
              revision: 2,
              message_id: "msg_1",
            },
          ],
        },
      ],
    },
  };

  const pickedChoice = buildQuickAnswerReply(threadWithQuestion, {
    thread: "thr_1",
    messageId: "msg_1",
    questionKey: "q-1",
    choice: "Local only",
  });

  expect(Option.isSome(pickedChoice)).toBe(true);

  if (Option.isSome(pickedChoice)) {
    expect(pickedChoice.value.messageId).toBe("msg_1");
    expect(pickedChoice.value.payload).toEqual({
      questions: [
        {
          key: "q-1",
          revision: 2,
          answer: {
            v: 1,
            key: "q-1",
            kind: "single",
            prompt: "Which strategy?",
            selected: ["Local only"],
          },
        },
      ],
      with_thread: true,
      seen_through_seq: 4,
    });
  }

  const freeTextOther = buildQuickAnswerReply(threadWithQuestion, {
    thread: "thr_1",
    text: "Keep both",
  });

  expect(Option.isSome(freeTextOther)).toBe(true);

  if (Option.isSome(freeTextOther)) {
    expect(freeTextOther.value.payload).toEqual({
      questions: [
        {
          key: "q-1",
          revision: 2,
          answer: {
            v: 1,
            key: "q-1",
            kind: "single",
            prompt: "Which strategy?",
            selected: [],
            other: "Keep both",
          },
        },
      ],
      with_thread: true,
      seen_through_seq: 4,
    });
  }

  const threadWithoutOpenQuestion = {
    thread: {
      thread_id: "thr_2",
      messages: [
        { id: "msg_a", author: { kind: "agent" }, seq: 7, questions: [] },
        { id: "msg_b", author: { kind: "user" }, seq: 8, questions: [] },
      ],
    },
  };

  const plainReply = buildQuickAnswerReply(threadWithoutOpenQuestion, {
    thread: "thr_2",
    text: "Looks good",
  });

  expect(Option.isSome(plainReply)).toBe(true);

  if (Option.isSome(plainReply)) {
    expect(plainReply.value.messageId).toBe("msg_a");
    expect(plainReply.value.payload).toEqual({
      words: "Looks good",
      with_thread: true,
      seen_through_seq: 8,
    });
  }

  expect(
    Option.isNone(
      buildQuickAnswerReply(threadWithoutOpenQuestion, { thread: "thr_2" }),
    ),
  ).toBe(true);
});
