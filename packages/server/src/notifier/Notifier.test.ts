/**
 * The Notifier on its real `layerSql` over S1's `:memory:` store with the
 * real Log, Work, Held, Machines and channel (no worker connected), and a
 * recording push sender in place of the push service: the same key twice
 * inside ten minutes sends once, and again after them; a push the service
 * answers `PushGone` to removes that subscription; an urgent item Held
 * opens notifies by itself; a quiet hour stays quiet; subscribing again
 * with one endpoint keeps one subscription; the real `web-push` sender, over
 * a local TLS server standing in for the push service, maps a 410 to a
 * deleted subscription and a 500 to a kept one; connected machines with
 * `notify-send` get `worker.notify`, whose failure is swallowed; and
 * concurrent notifications with one key send once.
 */
import { expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { createECDH, randomBytes } from "node:crypto";
import { Agent } from "node:https";
import { Service as Held } from "@upkeep/api/held/Service";
import { CoordinatorId } from "@upkeep/api/ids";
import { Service as MachinesService } from "@upkeep/api/machines/Service";
import { Decision, type Notification } from "@upkeep/api/notifier/Schema";
import { Service as Notifier } from "@upkeep/api/notifier/Service";
import { DateTime, Effect, FileSystem, Layer, Ref } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { layer as heldLayer } from "../held/testing.ts";
import { Channel } from "../machines/Channel.ts";
import * as Machines from "../machines/Sql.ts";
import { layerWebPushWith, type PushSender } from "./Push.ts";
import { layerSql } from "./Sql.ts";
import {
  type Desktop,
  desktops,
  fixedCalendar,
  recordingSender,
  type Sent,
} from "./testing.ts";

// A Friday, 09:00 UTC: work time, and a weekday.
const start = Date.parse("2026-12-18T09:00:00.000Z");

const clock = Layer.effectDiscard(TestClock.setTime(start)).pipe(
  Layer.provideMerge(TestClock.layer()),
);

interface Options {
  readonly workTime?: boolean;
  readonly away?: boolean;
  /** The sender in place of the recording one, such as the real `web-push`. */
  readonly sender?: Layer.Layer<PushSender>;
  /** Machines and a Channel in place of the real ones with no worker connected. */
  readonly machines?: Layer.Layer<MachinesService | Channel>;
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
              options.sender ?? recordingSender(sent),
              fixedCalendar({
                workTime: options.workTime ?? true,
                away: options.away ?? false,
                changesAt: DateTime.makeUnsafe(start + 3_600_000),
              }),
            ),
          ),
          Layer.provideMerge(
            options.machines ??
              Machines.layerChannel.pipe(
                Layer.provideMerge(Machines.layerService),
              ),
          ),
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

interface Requested {
  readonly path: string;
  readonly auth: string;
}

/** What the stand-in push service answers each path with; anything else is a 201. */
const answers = new Map([
  ["/gone", 410],
  ["/broken", 500],
]);

/**
 * A local TLS server standing in for the push service, with a throwaway
 * self-signed certificate for 127.0.0.1 made by `openssl` into a scoped
 * temporary folder, and an agent that trusts only that certificate.
 */
const pushServer = Effect.gen(function* () {
  const files = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const dir = yield* files.makeTempDirectoryScoped();

  yield* spawner.string(
    ChildProcess.make("openssl", [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      `${dir}/key.pem`,
      "-out",
      `${dir}/cert.pem`,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ]),
  );

  const cert = yield* files.readFileString(`${dir}/cert.pem`);
  const key = yield* files.readFileString(`${dir}/key.pem`);
  const requests: Array<Requested> = [];

  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        tls: { cert, key },
        fetch: (request) => {
          const path = new URL(request.url).pathname;

          requests.push({
            path,
            auth: request.headers.get("authorization") ?? "",
          });

          return new Response(null, { status: answers.get(path) ?? 201 });
        },
      }),
    ),
    (running) => Effect.promise(() => running.stop(true)),
  );

  return {
    url: (path: string) => `https://127.0.0.1:${server.port}${path}`,
    agent: new Agent({ ca: cert }),
    requests,
  };
});

const realKeys = () => ({
  p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
  auth: randomBytes(16).toString("base64url"),
});

test("the real web-push sender maps a 410 to a deleted subscription and a 500 to a kept one", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* pushServer;

      const result = yield* Effect.promise(() =>
        run(
          [],
          Effect.gen(function* () {
            const notifier = yield* Notifier;

            const subscribe = (path: string) =>
              notifier.subscribe({
                endpoint: service.url(path),
                keys: realKeys(),
                label: path,
              });

            yield* subscribe("/gone");
            yield* subscribe("/broken");
            yield* subscribe("/live");

            const decision = yield* notifier.notify(
              notification({ urgent: true }),
            );

            return { decision, after: yield* notifier.subscriptions() };
          }),
          { sender: layerWebPushWith(service.agent) },
        ),
      );

      expect(result.decision._tag).toBe("Sent");

      expect(result.after.map((each) => each.label).toSorted()).toEqual([
        "/broken",
        "/live",
      ]);

      expect(service.requests.map((each) => each.path).toSorted()).toEqual([
        "/broken",
        "/gone",
        "/live",
      ]);

      expect(
        service.requests.every((each) => each.auth.startsWith("vapid ")),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});

test("a connected machine with notify-send gets worker.notify, one that fails doesn't stop the rest, and one without the tool isn't asked", async () => {
  const received = Ref.makeUnsafe<ReadonlyArray<string>>([]);

  const machines: ReadonlyArray<Desktop> = [
    { machine: "desk", tools: ["notify-send", "gh"] },
    { machine: "broken", tools: ["notify-send"] },
    { machine: "bare", tools: ["gh"] },
  ];

  const sent: Array<Sent> = [];

  const result = await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;

      yield* notifier.subscribe(phone("https://push.example/a"));

      const decision = yield* notifier.notify(
        notification({ title: "Hello", urgent: true }),
      );

      return { decision, received: yield* Ref.get(received) };
    }),
    { machines: desktops(machines, received) },
  );

  expect(result.decision._tag).toBe("Sent");
  expect(result.received.toSorted()).toEqual(["broken:Hello", "desk:Hello"]);

  // The phone was still pushed after the broken desktop died.
  expect(sent).toHaveLength(1);
});

test("two concurrent notifications with one key send once", async () => {
  const sent: Array<Sent> = [];

  const result = await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;

      yield* notifier.subscribe(phone("https://push.example/a"));

      return yield* Effect.all(
        [
          notifier.notify(notification({ key: "same" })),
          notifier.notify(notification({ key: "same" })),
          notifier.notify(notification({ key: "same" })),
        ],
        { concurrency: "unbounded" },
      );
    }),
  );

  expect(result.map((each) => each._tag).toSorted()).toEqual([
    "Quiet",
    "Quiet",
    "Sent",
  ]);

  expect(sent).toHaveLength(1);
});
