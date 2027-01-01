/**
 * The Notifier on its real `layerSql` over S1's `:memory:` store with the
 * real Log, Work, Held, Machines and channel (no worker connected), and a
 * recording push sender in place of the push service: the same key twice
 * inside ten minutes sends once, and again after them; a push the service
 * answers `PushGone` to removes that subscription, but one turned on in the
 * last minute only after it has refused what's tried again, which arrives once
 * it's taken unless it was taken back; a take-back never lets a push that
 * hasn't left go out, queued or not; an urgent item Held
 * opens notifies by itself; a quiet hour stays quiet; subscribing again
 * with one endpoint keeps one subscription; the real `web-push` sender, over
 * a local TLS server standing in for the push service, maps a 410 to a
 * deleted subscription and a 500 to a kept one; connected machines with
 * `notify-send` get `worker.notify`, whose failure is swallowed; and
 * concurrent notifications with one key send once; an urgent permission
 * pushes with Allow once, Deny and an expiry and is taken back when it's
 * answered, withdrawn or superseded, from the devices that were sent it and no
 * others; a device gets only its categories; and work running reaches only
 * the devices opted into live, and is taken back from those when idle. A
 * refused push's log line says what the push service answered. No desktop or
 * restart loses a take-back: nothing waits on a slow desktop, a prompt settled
 * before its turn is never pushed, and a later start sends what a restart or a
 * refusal left, to the desktops that can close a pop-up.
 */
import { expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { createECDH, randomBytes } from "node:crypto";
import { Agent } from "node:https";
import { CurrentCaller } from "@upkeep/api/auth";
import { Service as Held } from "@upkeep/api/held/Service";
import {
  AutomationId,
  CoordinatorId,
  type HeldId,
  MachineId,
  RepoSlug,
  RunId,
} from "@upkeep/api/ids";
import type { IssuedToken } from "@upkeep/api/infra/Schema";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { LiveChange, LiveItem } from "@upkeep/api/live/Schema";
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as MachinesService } from "@upkeep/api/machines/Service";
import {
  computerCategories,
  Decision,
  DeviceKind,
  type Notification,
} from "@upkeep/api/notifier/Schema";
import { Service as Notifier } from "@upkeep/api/notifier/Service";
import {
  Clock,
  Deferred,
  DateTime,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  PubSub,
  Ref,
  Scope,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { Asking } from "../held/Asking.ts";
import { layer as heldLayer, onRecord } from "../held/testing.ts";
import { Channel } from "../machines/Channel.ts";
import * as Machines from "../machines/Sql.ts";
import { layerSql as infraLayer } from "../settings/Sql.ts";
import * as Secrets from "../tokens/Secrets.ts";
import { layerWebPushWith, PushFailed, PushGone, PushSender } from "./Push.ts";
import { layerSql } from "./Sql.ts";
import {
  type Desktop,
  desktops,
  fakeLive,
  fixedCalendar,
  LiveFeed,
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
  body: Effect.Effect<A, E, Notifier | Held | Asking | Infra | LiveFeed | Log>,
  options: Options = {},
) =>
  Effect.runPromise(
    body.pipe(
      Effect.provide(
        layerSql.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              options.sender ?? recordingSender(sent),
              fakeLive(),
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
          Layer.provideMerge(
            infraLayer.pipe(
              Layer.provide(Secrets.layerRandom),
              Layer.provide(BunServices.layer),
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

test("a push the service answers gone to removes a subscription older than a minute at once", async () => {
  const sent: Array<Sent> = [];

  const result = await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;

      yield* notifier.subscribe(phone("https://push.example/gone"));
      yield* notifier.subscribe(phone("https://push.example/live"));

      const before = yield* notifier.subscriptions();

      yield* TestClock.adjust(60 * 1000);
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

test("a new address refused for its whole first minute is dropped then, with one log line", async () => {
  const result = await run(
    [],
    Effect.gen(function* () {
      const notifier = yield* Notifier;
      const log = yield* Log;

      yield* notifier.subscribe(phone("https://push.example/gone"));
      yield* notifier.notify(notification({ urgent: true }));
      yield* notifier.notify(notification({ urgent: true, key: "k2" }));

      yield* TestClock.adjust(59 * 1000);
      yield* ticks;
      const before = yield* notifier.subscriptions();

      yield* TestClock.adjust(1000);
      yield* ticks;

      return {
        before,
        after: yield* notifier.subscriptions(),
        logged: (yield* log.read({ limit: 20 })).entries.map(
          (entry) => entry.text,
        ),
      };
    }),
  );

  expect(result.before).toHaveLength(1);
  expect(result.after).toEqual([]);
  expect(result.logged.filter((text) => text.includes("dropped"))).toHaveLength(
    1,
  );
});

/** Refuses the address ending `/new` for its first ten seconds, as a push service may. */
const slowToKnow = (sent: Array<Sent>) =>
  Layer.succeed(
    PushSender,
    PushSender.of({
      send: (destination, payload, _vapid, delivery) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;

          if (destination.endpoint.endsWith("/new") && now < start + 10_000)
            return yield* new PushGone({ endpoint: destination.endpoint });

          sent.push({ destination, payload, delivery });
        }),
      generateKeys: Effect.succeed({
        publicKey: "public-key",
        privateKey: "private-key",
      }),
    }),
  );

test("what a new address refused reaches it once, later, unless taken back first, and holds no other device up", async () => {
  const sent: Array<Sent> = [];

  const result = await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;

      yield* notifier.subscribe(phone("https://push.example/new"));
      yield* notifier.subscribe(phone("https://push.example/other"));

      yield* notifier.notify(notification({ urgent: true, key: "kept" }));
      yield* notifier.notify(notification({ urgent: true, key: "taken" }));
      yield* notifier.notify(notification({ key: "taken", close: true }));

      const atOnce = sent.map((each) => each.destination.endpoint);

      for (const seconds of [5, 10, 15, 30]) {
        yield* TestClock.adjust(seconds * 1000);
        yield* ticks;
      }

      return { atOnce, after: yield* notifier.subscriptions() };
    }),
    { sender: slowToKnow(sent) },
  );

  expect(result.atOnce).toEqual(
    Array.from({ length: 3 }, () => "https://push.example/other"),
  );
  expect(result.after).toHaveLength(2);

  expect(
    sent.flatMap((each) =>
      each.destination.endpoint.endsWith("/new")
        ? [JSON.parse(each.payload).tag]
        : [],
    ),
  ).toEqual(["kept"]);
});

for (const [when, holding, told] of [
  ["before any push has left", "keys", 0],
  ["while four are on their way and a fifth is queued", "pushes", 4],
] as const)
  test(`a take-back ${when} closes what left and never sends the rest`, async () => {
    const sent: Array<Sent> = [];
    const reached = Deferred.makeUnsafe<void>();
    const released = Deferred.makeUnsafe<void>();
    let held = 0;

    /** Stops the sender at the keys, before anything leaves, or at the pushes, until released. */
    const hold = (at: typeof holding) =>
      Effect.suspend(() => {
        if (at !== holding) return Effect.void;

        if (++held === (told || 1)) Deferred.doneUnsafe(reached, Effect.void);

        return Deferred.await(released);
      });

    const sender = Layer.succeed(
      PushSender,
      PushSender.of({
        send: (destination, payload, _vapid, delivery) =>
          Effect.suspend(() => {
            sent.push({ destination, payload, delivery });

            return "close" in JSON.parse(payload)
              ? Effect.void
              : hold("pushes");
          }),
        generateKeys: hold("keys").pipe(
          Effect.as({ publicKey: "p", privateKey: "k" }),
        ),
      }),
    );

    const again = await run(
      sent,
      Effect.gen(function* () {
        const notifier = yield* Notifier;

        for (const device of [1, 2, 3, 4, 5])
          yield* notifier.subscribe(phone(`https://push.example/${device}`));

        const notifying = yield* notifier
          .notify(notification())
          .pipe(Effect.forkChild);

        yield* Deferred.await(reached);
        yield* notifier.notify(notification({ close: true }));
        yield* Deferred.succeed(released, undefined);
        yield* Fiber.join(notifying);

        // Only a forgotten key leaves a second take-back with nobody to tell
        return yield* notifier.notify(notification({ close: true }));
      }),
      { sender },
    );

    expect(sent.map((each) => "close" in JSON.parse(each.payload))).toEqual([
      ...Array.from({ length: told }, () => false),
      ...Array.from({ length: told }, () => true),
    ]);
    expect(new Set(sent.map((each) => each.destination.endpoint)).size).toBe(
      told,
    );
    expect(again).toEqual(Decision.cases.Quiet.make({ reason: "muted" }));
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

/** What the stand-in push service answers each path with, as a status and a body; anything else is a 201. */
const answers = new Map<string, readonly [number, string]>([
  ["/gone", [410, ""]],
  ["/broken", [500, "the push service is having a bad day"]],
  [
    "/refused",
    [403, "the VAPID credentials do not match those used to subscribe"],
  ],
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

          const [status, body] = answers.get(path) ?? [201, ""];

          return new Response(body === "" ? null : body, { status });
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

test("the real web-push sender maps a 410 to a deleted subscription, and a 500 or 403 to a kept one whose log line says what the push service answered", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* pushServer;

      const result = yield* Effect.promise(() =>
        run(
          [],
          Effect.gen(function* () {
            const notifier = yield* Notifier;
            const log = yield* Log;

            const subscribe = (path: string) =>
              notifier.subscribe({
                endpoint: service.url(path),
                keys: realKeys(),
                label: path,
              });

            yield* subscribe("/gone");
            yield* subscribe("/broken");
            yield* subscribe("/refused");
            yield* subscribe("/live");

            yield* TestClock.adjust(60 * 1000);

            const decision = yield* notifier.notify(
              notification({ urgent: true }),
            );

            return {
              decision,
              after: yield* notifier.subscriptions(),
              logged: (yield* log.read({ limit: 20 })).entries.map(
                (entry) => entry.text,
              ),
            };
          }),
          { sender: layerWebPushWith(service.agent) },
        ),
      );

      expect(result.decision._tag).toBe("Sent");

      expect(result.after.map((each) => each.label).toSorted()).toEqual([
        "/broken",
        "/live",
        "/refused",
      ]);

      expect(service.requests.map((each) => each.path).toSorted()).toEqual([
        "/broken",
        "/gone",
        "/live",
        "/refused",
      ]);

      expect(
        service.requests.every((each) => each.auth.startsWith("vapid ")),
      ).toBe(true);

      const failed = result.logged.find((text) => text.includes("/broken"));
      const refused = result.logged.find((text) => text.includes("/refused"));

      expect(failed).toContain("(500)");
      expect(failed).toContain("the push service is having a bad day");
      expect(refused).toContain("refused (403)");
      expect(refused).toContain("VAPID key");
      expect(refused).toContain("do not match those used to subscribe");
      expect(result.logged.some((text) => text.includes("/live"))).toBe(false);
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

      // Desktops are asked in the background
      yield* ticks;

      return { decision, received: yield* Ref.get(received) };
    }),
    { machines: desktops(machines, received) },
  );

  expect(result.decision._tag).toBe("Sent");
  expect(result.received.toSorted()).toEqual(["broken:Hello", "desk:Hello"]);

  // The phone was still pushed after the broken desktop died.
  expect(sent).toHaveLength(1);
});

test("a computer turned off, or out of the group, gets no pop-up, a choice for one away counts when it's back, and a take-back still reaches them", async () => {
  const received = Ref.makeUnsafe<ReadonlyArray<string>>([]);

  const away = {
    machine: "away",
    tools: ["notify-send", "gdbus"],
    connected: false,
  };

  const machines: ReadonlyArray<Desktop> = [
    { machine: "on", tools: ["notify-send", "gdbus"] },
    { machine: "off", tools: ["notify-send", "gdbus"] },
    { machine: "quiet", tools: ["notify-send", "gdbus"] },
    away,
    { machine: "bare", tools: ["gh"] },
  ];

  const result = await run(
    [],
    Effect.gen(function* () {
      const notifier = yield* Notifier;
      const before = yield* notifier.computers();

      // Shown before anything was turned off
      yield* notifier.notify(
        notification({ key: "early", title: "Early", urgent: true }),
      );

      yield* ticks;

      for (const [machine, on, categories] of [
        ["off", false, computerCategories],
        ["quiet", true, ["decisions"]],
        ["away", false, computerCategories],
      ] as const)
        yield* notifier.setComputer({
          machine: MachineId.make(machine),
          on,
          categories,
        });

      yield* notifier.notify(
        notification({
          key: "p",
          title: "Allow",
          category: "permissions",
          urgent: true,
        }),
      );

      yield* ticks;

      // It comes back: what was chosen while it was away is still so
      away.connected = true;

      yield* notifier.notify(
        notification({
          key: "d",
          title: "Pick",
          category: "decisions",
          urgent: true,
        }),
      );

      yield* ticks;

      yield* notifier.notify(
        notification({ key: "early", title: "Early", close: true }),
      );

      yield* ticks;

      const unknown = yield* notifier
        .setComputer({
          machine: MachineId.make("nope"),
          on: false,
          categories: [],
        })
        .pipe(Effect.flip);

      return {
        before,
        after: yield* notifier.computers(),
        unknown,
        received: yield* Ref.get(received),
      };
    }),
    { machines: desktops(machines, received) },
  );

  expect(result.before).toEqual(
    ["on", "off", "quiet", "away"].map((machine) => ({
      machine: MachineId.make(machine),
      on: true,
      categories: computerCategories,
    })),
  );

  expect(result.after.map((each) => [each.machine, each.on])).toEqual([
    [MachineId.make("on"), true],
    [MachineId.make("off"), false],
    [MachineId.make("quiet"), true],
    [MachineId.make("away"), false],
  ]);

  expect(result.unknown._tag).toBe("MachineNotFound");

  const shownOn = (title: string) =>
    result.received.filter((each) => each.endsWith(`:${title}`)).toSorted();

  expect(shownOn("Allow")).toEqual(["on:Allow"]);
  expect(shownOn("Pick")).toEqual(["on:Pick", "quiet:Pick"]);

  expect(
    result.received.filter((each) => each.includes(":close ")).toSorted(),
  ).toEqual([
    "away:close Early",
    "off:close Early",
    "on:close Early",
    "quiet:close Early",
  ]);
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

const ticks = Effect.gen(function* () {
  for (let tick = 0; tick < 50; tick++) yield* Effect.yieldNow;
});

const permission = (title: string, supersedes: ReadonlyArray<HeldId> = []) =>
  Effect.gen(function* () {
    const held = yield* Held;

    return yield* held.hold({
      kind: "permission",
      coordinator: CoordinatorId.make("general"),
      title,
      summary: `${title} wants to run a command`,
      choices: [],
      about: {},
      urgent: true,
      supersedes,
    });
  });

const settling: ReadonlyArray<
  readonly [string, (id: HeldId) => Effect.Effect<unknown, unknown, Held>]
> = [
  [
    "answered",
    (id) =>
      Effect.flatMap(Held, (held) =>
        held.answer({ held: id, from: "dashboard", choice: "allow-once" }),
      ),
  ],
  [
    "withdrawn",
    (id) => Effect.flatMap(Held, (held) => held.withdraw({ held: id })),
  ],
  ["superseded", (id) => permission("Replacement", [id])],
];

test("a permission a coordinator has pushes nothing until it passes to the user, then once", async () => {
  const sent: Array<Sent> = [];

  const before = await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;
      const asking = yield* Asking;
      const general = CoordinatorId.make("general");

      yield* notifier.subscribe(phone("https://push.example/a"));

      const item = yield* asking.hold(
        {
          kind: "permission",
          key: yield* onRecord("ses_run", "per_run"),
          coordinator: general,
          title: "Run it",
          summary: "Run it wants to run a command",
          choices: [],
          about: {},
          urgent: true,
        },
        general,
      );

      yield* ticks;

      const early = sent.length;

      yield* asking.passOn(item.id, "Not sure");
      yield* ticks;
      yield* asking.passOn(item.id, "Still not sure");
      yield* ticks;

      return early;
    }),
  );

  expect(before).toBe(0);
  expect(sent).toHaveLength(1);
});

for (const [how, settle] of settling) {
  test(`an urgent permission pushes with Allow once, Deny and an expiry, and is taken back when it's ${how}`, async () => {
    const sent: Array<Sent> = [];

    const id = await run(
      sent,
      Effect.gen(function* () {
        const notifier = yield* Notifier;

        yield* notifier.subscribe(phone("https://push.example/a"));

        const item = yield* permission("Run it");

        yield* ticks;

        const first = JSON.parse(sent[0]?.payload ?? "{}");

        expect(first).toMatchObject({
          title: "Run it",
          tag: `held:${item.id}`,
          level: "alert",
          expires: start + 30 * 60 * 1000,
          data: {
            held: item.id,
            expires: String(start + 30 * 60 * 1000),
          },
        });

        expect(
          first.actions.map(
            (action: { title: string; request: { body: unknown } }) => [
              action.title,
              action.request.body,
            ],
          ),
        ).toEqual([
          ["Allow once", { held: item.id, choice: "allow-once" }],
          ["Deny", { held: item.id, choice: "deny" }],
        ]);

        expect(sent[0]?.delivery).toEqual({ ttlSeconds: 1800, urgent: true });

        yield* settle(item.id);
        yield* ticks;

        return item.id;
      }),
    );

    const closes = sent.filter(
      (each) => each.payload === JSON.stringify({ close: [`held:${id}`] }),
    );

    expect(closes).toHaveLength(1);
  });
}

test("an item that never pushed isn't taken back when it settles", async () => {
  const sent: Array<Sent> = [];

  await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;
      const held = yield* Held;

      yield* notifier.subscribe(phone("https://push.example/a"));

      const calm = yield* held.hold({
        kind: "decision",
        coordinator: CoordinatorId.make("general"),
        title: "Calm",
        summary: "Whenever",
        choices: [{ id: "yes", label: "Yes" }],
        about: {},
      });

      yield* held.answer({ held: calm.id, from: "dashboard", choice: "yes" });
      yield* ticks;
    }),
  );

  expect(sent).toEqual([]);
});

test("a device gets only its categories, one that never chose gets all but live, and changing them takes effect at once", async () => {
  const sent: Array<Sent> = [];

  const result = await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;

      yield* notifier.subscribe(phone("https://push.example/everything"));

      const decisions = yield* notifier.subscribe({
        ...phone("https://push.example/decisions"),
        categories: ["decisions"],
      });

      yield* notifier.subscribe({
        ...phone("https://push.example/permissions-and-live"),
        categories: ["permissions", "live"],
      });

      yield* notifier.notify(
        notification({ key: "p1", urgent: true, category: "permissions" }),
      );

      yield* notifier.notify(
        notification({ key: "d1", urgent: true, category: "decisions" }),
      );

      const untagged = yield* notifier.notify(
        notification({ key: "u1", urgent: true }),
      );

      const changed = yield* notifier.setCategories({
        id: decisions.id,
        categories: ["permissions"],
      });

      yield* notifier.notify(
        notification({ key: "p2", urgent: true, category: "permissions" }),
      );

      const missing = yield* notifier
        .setCategories({ id: "sub_nope", categories: [] })
        .pipe(Effect.flip);

      return {
        untagged,
        changed,
        missing,
        listed: yield* notifier.subscriptions(),
      };
    }),
  );

  const who = (key: string) =>
    sent
      .flatMap((each) =>
        JSON.parse(each.payload).tag === key
          ? [each.destination.endpoint.split("/").at(-1) ?? ""]
          : [],
      )
      .toSorted();

  expect(who("p1")).toEqual(["everything", "permissions-and-live"]);
  expect(who("d1")).toEqual(["decisions", "everything"]);
  expect(who("u1")).toEqual([
    "decisions",
    "everything",
    "permissions-and-live",
  ]);
  expect(who("p2")).toEqual([
    "decisions",
    "everything",
    "permissions-and-live",
  ]);
  expect(result.changed.categories).toEqual(["permissions"]);
  expect(result.missing._tag).toBe("SubscriptionNotFound");

  expect(
    Object.fromEntries(
      result.listed.map((each) => [
        each.label.split("/").at(-1),
        each.categories,
      ]),
    ),
  ).toEqual({
    everything: ["permissions", "decisions", "failures", "reports"],
    decisions: ["permissions"],
    "permissions-and-live": ["permissions", "live"],
  });
});

test("a request on the user's list has buttons only on a device whose sign-in can answer it", async () => {
  const sent: Array<Sent> = [];

  await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;
      const infra = yield* Infra;
      const asking = yield* Asking;

      const signIn = Effect.fnUntraced(function* (name: string) {
        const { token } = yield* infra.issueToken({
          name,
          scope: "dashboard",
        });

        return { token: token.id, scope: token.scope };
      });

      const mine = yield* signIn("Phone");
      const other = yield* signIn("Unclaimed");

      yield* infra
        .claimTokens({ ids: [mine.token] })
        .pipe(Effect.provideService(CurrentCaller, mine));

      for (const [caller, device] of [
        [mine, "mine"],
        [other, "other"],
      ] as const)
        yield* notifier
          .subscribe(phone(`https://push.example/${device}`))
          .pipe(Effect.provideService(CurrentCaller, caller));

      yield* notifier.subscribe(phone("https://push.example/untokened"));

      yield* asking.hold(
        {
          kind: "permission",
          coordinator: CoordinatorId.make("general"),
          title: "Push",
          summary: "It asks to push",
          choices: [],
          about: {},
          urgent: true,
          permission: {
            id: "per_1",
            sentence: "Run `git push --force`",
            tool: "shell",
            code: "git push --force",
            language: "bash",
            sessionTitle: "Build",
            machine: "Station",
            required: true,
          },
        },
        undefined,
      );
      yield* ticks;
    }),
  );

  expect(
    Object.fromEntries(
      sent.map((each) => [
        each.destination.endpoint.split("/").at(-1),
        JSON.parse(each.payload).actions?.length ?? 0,
      ]),
    ),
  ).toEqual({ mine: 2, other: 0, untokened: 0 });
});

test("the list says what each device is sent: every alert, a light token's only its replies and a revoked token's nothing, and alerts go to the full ones", async () => {
  const sent: Array<Sent> = [];

  const result = await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;
      const infra = yield* Infra;

      const subscribeAs = ({ token }: IssuedToken, endpoint: string) =>
        notifier.subscribe(phone(endpoint)).pipe(
          Effect.provideService(CurrentCaller, {
            token: token.id,
            scope: token.scope,
          }),
        );

      const desk = yield* infra.issueToken({
        name: "Desk",
        scope: "dashboard",
      });

      const sam = yield* infra.issueToken({ name: "Sam", scope: "light" });

      const gone = yield* infra.issueToken({
        name: "Gone",
        scope: "dashboard",
      });

      yield* notifier.subscribe(phone("https://push.example/untokened"));
      yield* subscribeAs(desk, "https://push.example/full");
      const light = yield* subscribeAs(sam, "https://push.example/light");
      yield* subscribeAs(gone, "https://push.example/revoked");

      yield* infra.revokeToken({ id: gone.token.id });
      yield* notifier.notify(notification({ urgent: true }));

      return { light, listed: yield* notifier.subscriptions() };
    }),
  );

  const lightKind = DeviceKind.cases.Light.make({ name: "Sam" });

  expect(result.light.kind).toEqual(lightKind);

  expect(
    Object.fromEntries(
      result.listed.map((each) => [each.label.split("/").at(-1), each.kind]),
    ),
  ).toEqual({
    untokened: DeviceKind.cases.Full.make({}),
    full: DeviceKind.cases.Full.make({}),
    light: lightKind,
    revoked: DeviceKind.cases.Revoked.make({}),
  });

  expect(
    sent
      .map((each) => each.destination.endpoint.split("/").at(-1) ?? "")
      .toSorted(),
  ).toEqual(["full", "untokened"]);
});

const runItem = (id: string, started: number, step?: string) =>
  LiveItem.cases.Run.make({
    coordinator: CoordinatorId.make("general"),
    why: "Checking a thing",
    since: DateTime.makeUnsafe(started),
    run: RunId.make(id),
    automation: AutomationId.make("check-a-thing"),
    ...(step !== undefined && { step }),
  });

test("work running reaches only the devices that opted into live, replacing itself and no more than every 15 seconds, and is taken back when it's idle", async () => {
  const sent: Array<Sent> = [];

  await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;
      const feed = yield* LiveFeed;

      yield* notifier.subscribe(phone("https://push.example/quiet"));

      yield* notifier.subscribe({
        ...phone("https://push.example/live"),
        categories: ["live"],
      });

      // The subscribe above asks for the work running now, which is none
      yield* ticks;
      yield* TestClock.adjust(15_000);
      yield* ticks;

      expect(sent).toEqual([]);

      const publish = (change: LiveChange) =>
        PubSub.publish(feed, change).pipe(Effect.andThen(ticks));

      yield* publish(
        LiveChange.cases.Upsert.make({
          item: runItem("run_1", start, "agent"),
        }),
      );
      yield* TestClock.adjust(15_000);
      yield* ticks;

      // A second run inside the window, and a queued one that isn't working
      yield* publish(
        LiveChange.cases.Upsert.make({
          item: runItem("run_2", start + 5_000, "agent"),
        }),
      );
      yield* publish(
        LiveChange.cases.Upsert.make({ item: runItem("run_3", start) }),
      );
      yield* publish(
        LiveChange.cases.Upsert.make({
          item: runItem("run_2", start + 5_000, "agent"),
        }),
      );
      yield* TestClock.adjust(15_000);
      yield* ticks;

      yield* publish(LiveChange.cases.Remove.make({ key: "run:run_1" }));
      yield* publish(LiveChange.cases.Remove.make({ key: "run:run_2" }));
      yield* TestClock.adjust(15_000);
      yield* ticks;
    }),
  );

  const pushes = sent.map((each) => [
    each.destination.endpoint.split("/").at(-1),
    JSON.parse(each.payload),
    each.delivery,
  ]);

  expect(pushes.slice(0, 2)).toEqual([
    [
      "live",
      {
        title: "Upkeep",
        level: "passive",
        tag: "live",
        ongoing: { id: "live", status: "1 run working", started: start },
      },
      { ttlSeconds: 60, urgent: false },
    ],
    [
      "live",
      {
        title: "Upkeep",
        level: "passive",
        tag: "live",
        ongoing: { id: "live", status: "2 runs working", started: start },
      },
      { ttlSeconds: 60, urgent: false },
    ],
  ]);

  // Idle takes the update back only from the device that was shown it; the one that never opted in gets nothing
  expect(pushes.slice(2).map(([who, payload]) => [who, payload])).toEqual([
    ["live", { close: ["live"] }],
  ]);
});

test("with a slow desktop and restarts, a prompt settled while its turn waits is never pushed, and a take-back queued at a restart or refused is sent by a later start", async () => {
  const pushed: Array<string> = [];
  const received = Ref.makeUnsafe<ReadonlyArray<string>>([]);

  // The push service: each push waits on `answering`, and can be refused
  let answering = Deferred.makeUnsafe<void>();
  let refusing = false;

  const sender = Layer.succeed(
    PushSender,
    PushSender.of({
      send: (destination, payload) =>
        Effect.suspend(() => {
          const body = JSON.parse(payload);
          const what = body.close ? `close ${body.close}` : body.title;

          if (refusing)
            return Effect.fail(
              new PushFailed({
                endpoint: destination.endpoint,
                message: "Down",
                body: "",
              }),
            );

          pushed.push(what);

          return Deferred.await(answering);
        }),
      generateKeys: Effect.succeed({ publicKey: "p", privateKey: "k" }),
    }),
  );

  const answer = () => Deferred.doneUnsafe(answering, Effect.void);

  const stall = () => {
    answering = Deferred.makeUnsafe<void>();
  };

  answer();

  await Effect.runPromise(
    Effect.gen(function* () {
      const held = yield* Held;
      const sql = yield* SqlClient.SqlClient;

      const start = Effect.gen(function* () {
        const scope = yield* Scope.make();

        const context = yield* Layer.build(
          Layer.fresh(layerSql).pipe(Layer.provide(sender)),
        ).pipe(Scope.provide(scope));

        yield* ticks;

        return { context, stop: Scope.close(scope, Exit.void) };
      });

      const kept = sql<{
        readonly key: string;
      }>`SELECT key FROM notify_keys`.pipe(
        Effect.map((rows) => rows.map((row) => row.key).toSorted()),
      );

      const first = yield* start;

      yield* Effect.flatMap(Notifier, (notifier) =>
        notifier.subscribe(phone("https://push.example/a")),
      ).pipe(Effect.provide(first.context));

      stall();
      const a = yield* permission("A");
      yield* ticks;

      // B is settled while the loop is still busy with A
      const b = yield* permission("B");
      yield* held.withdraw({ held: b.id });
      answer();
      yield* ticks;

      expect(pushed).toEqual(["A"]);

      // Settled, A is taken back at once, though the desktop is still busy
      yield* held.withdraw({ held: a.id });
      yield* ticks;

      expect(pushed).toEqual(["A", `close held:${a.id}`]);

      const c = yield* permission("C");
      yield* ticks;
      stall();
      const d = yield* permission("D");
      yield* ticks;

      // C's take-back waits behind D's push when the server stops
      yield* held.withdraw({ held: c.id });
      yield* ticks;
      yield* first.stop;
      answer();
      pushed.length = 0;

      refusing = true;
      const second = yield* start;

      expect(yield* kept).toEqual([`held:${c.id}`, `held:${d.id}`].toSorted());

      yield* second.stop;
      refusing = false;
      yield* start;

      expect(pushed).toEqual([`close held:${c.id}`]);
      expect(yield* kept).toEqual([`held:${d.id}`]);

      yield* TestClock.adjust("85 seconds");

      const desktop = yield* Ref.get(received);

      // The worker that can close pop-ups is told to; one that can't would show the take-back as a new one
      expect(desktop).toContain("slow:close C");
      expect(desktop.filter((each) => each.startsWith("old:close"))).toEqual(
        [],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          fakeLive(),
          fixedCalendar({
            workTime: true,
            away: false,
            changesAt: DateTime.makeUnsafe(start + 3_600_000),
          }),
          desktops(
            [
              { machine: "slow", tools: ["notify-send", "gdbus"] },
              { machine: "old", tools: ["notify-send"] },
            ],
            received,
          ),
        ).pipe(
          Layer.provideMerge(
            infraLayer.pipe(
              Layer.provide(Secrets.layerRandom),
              Layer.provide(BunServices.layer),
            ),
          ),
          Layer.provideMerge(heldLayer()),
          Layer.provideMerge(clock),
        ),
      ),
      Effect.scoped,
    ),
  );
});

test("a take-back reaches only the devices that were sent the push", async () => {
  const sent: Array<Sent> = [];

  await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;

      yield* notifier.subscribe(phone("https://push.example/permissions"));

      yield* notifier.subscribe({
        ...phone("https://push.example/decisions-only"),
        categories: ["decisions"],
      });

      const item = yield* permission("Run it");

      yield* ticks;

      // Subscribed after the push went out, so it never showed it
      yield* notifier.subscribe(phone("https://push.example/late"));

      yield* Effect.flatMap(Held, (held) =>
        held.answer({ held: item.id, from: "dashboard", choice: "allow-once" }),
      );

      yield* ticks;
    }),
  );

  expect(
    sent.map((each) => [
      each.destination.endpoint.split("/").at(-1),
      Object.keys(JSON.parse(each.payload)),
    ]),
  ).toEqual([
    ["permissions", expect.arrayContaining(["title", "tag"])],
    ["permissions", ["close"]],
  ]);
});

test("a device that never showed the Live Update isn't sent a close when it changes its groups, and one that did is", async () => {
  const sent: Array<Sent> = [];

  await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;
      const feed = yield* LiveFeed;

      const never = yield* notifier.subscribe(
        phone("https://push.example/never"),
      );

      const shown = yield* notifier.subscribe({
        ...phone("https://push.example/shown"),
        categories: ["live"],
      });

      yield* PubSub.publish(
        feed,
        LiveChange.cases.Upsert.make({
          item: runItem("run_1", start, "agent"),
        }),
      );

      yield* ticks;
      yield* TestClock.adjust(15_000);
      yield* ticks;

      yield* notifier.setCategories({ id: never.id, categories: ["reports"] });
      yield* notifier.setCategories({ id: shown.id, categories: ["reports"] });
    }),
  );

  expect(
    sent.map((each) => [
      each.destination.endpoint.split("/").at(-1),
      Object.keys(JSON.parse(each.payload)),
    ]),
  ).toEqual([
    ["shown", expect.arrayContaining(["ongoing"])],
    ["shown", ["close"]],
  ]);
});

test("a pull request's permission pushes a link to its card, with no buttons", async () => {
  const sent: Array<Sent> = [];

  await run(
    sent,
    Effect.gen(function* () {
      const notifier = yield* Notifier;
      const asking = yield* Asking;
      const repo = RepoSlug.make("o/r");

      yield* notifier.subscribe(phone("https://push.example/mine"));
      yield* asking.hold(
        {
          kind: "permission",
          coordinator: CoordinatorId.make("general"),
          title: "Open a pull request",
          summary: "It asks to open one",
          choices: [],
          about: {},
          urgent: true,
          permission: {
            id: "per_1",
            sentence: "Open a pull request on `o/r`",
            tool: "gh.pr_create",
            code: "await tools.gh.pr_create({});",
            language: "js",
            sessionTitle: "Build",
            machine: "Station",
          },
          detail: {
            repo,
            branch: "change",
            base: "main",
            commits: [],
            patch: "",
            pull: {
              repo,
              headRepo: repo,
              branch: "change",
              base: "main",
              title: "Add a change",
              body: "Why",
              draft: false,
              boxes: [],
              shepherd: false,
              hidden: {
                comments: [],
                template: false,
                invisible: [],
                mentions: [],
              },
              call: {},
            },
          },
        },
        undefined,
      );
      yield* ticks;
    }),
  );

  const [payload] = sent.map((each) => JSON.parse(each.payload));

  expect(payload.link).toContain("?sheet=review&held=");
  expect(payload.actions ?? []).toEqual([]);
});
