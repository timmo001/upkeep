/**
 * Requests spoken to a home speaker, on the real `layerSql` over `:memory:`,
 * a test clock and a stand-in Home Assistant: the reply names the request and
 * says where it was spoken, its coordinator is given only that conversation, and a
 * reply is announced only when the speaker has stopped waiting, on that
 * speaker alone and in the daytime. And the files a request takes, over
 * `Files` in memory.
 */
import { expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { CurrentCaller } from "@upkeep/api/auth";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { maxAttachmentBytes } from "@upkeep/api/files";
import {
  CoordinatorId,
  MachineId,
  RequestId,
  SessionId,
} from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import * as Log from "@upkeep/api/log/Service";
import { MachineNotFound } from "@upkeep/api/machines/Schema";
import * as Machines from "@upkeep/api/machines/Service";
import { Service } from "@upkeep/api/requests/Service";
import {
  Profile,
  type Session,
  SessionNotFound,
  type TranscriptMessage,
} from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import { Service as Work } from "@upkeep/api/work/Service";
import {
  DateTime,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Ref,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { CoordinatorHooks } from "../coordinators/Hooks.ts";
import { recordSessions, testLayer } from "../coordinators/testing.ts";
import { TokenPush } from "../notifier/TokenPush.ts";
import { layerSql as infraSql } from "../settings/Sql.ts";
import * as Secrets from "../tokens/Secrets.ts";
import { Files, layerMemory } from "./Files.ts";
import { HomeAssistant } from "./HomeAssistant.ts";
import { layerSql } from "./Sql.ts";

const announced: Array<readonly [string, ReadonlyArray<string>]> = [];

/** What was pushed: to one token's phones, or to the user's. */
const pushed: Array<readonly [string, string]> = [];

/** What the statuses are worked out from: General's session and its transcript. */
interface Seen {
  session: Session | undefined;
  transcript: ReadonlyArray<TranscriptMessage>;
}

const seen: Seen = { session: undefined, transcript: [] };

const layer = layerSql.pipe(
  Layer.provide(
    Layer.succeed(TokenPush, {
      send: ({ token, notification }) =>
        Effect.sync(() => {
          pushed.push([token, notification.url ?? ""]);

          return 1;
        }),
      sendToUser: ({ notification }) =>
        Effect.sync(() => {
          pushed.push(["user", notification.url ?? ""]);

          return 2;
        }),
    }),
  ),
  Layer.provide(
    Layer.succeed(HomeAssistant, {
      home: Effect.succeed({ people: [], speakers: [] }),
      state: () => Effect.succeed(Option.some("home")),
      update: () => Effect.succeedNone,
      atHome: Effect.succeed(Option.some(["Alex"])),
      announce: (message, satellites) =>
        Effect.sync(() => {
          announced.push([message, satellites]);

          return true;
        }),
    }),
  ),
  Layer.provideMerge(layerMemory),
  // Nothing to see of any coordinator: what a status is worked out from
  Layer.provide(
    Layer.mock(Sessions.Service)({
      get: ({ session }) =>
        Effect.suspend(() =>
          seen.session === undefined
            ? Effect.fail(new SessionNotFound({ session }))
            : Effect.succeed(seen.session),
        ),
      list: () => Effect.succeed([]),
      transcript: ({ session }) =>
        Effect.sync(() => ({ session, messages: seen.transcript })),
      changes: () => Stream.never,
    }),
  ),
  Layer.provide(
    Layer.mock(Machines.Service)({
      get: ({ machine }) => Effect.fail(new MachineNotFound({ machine })),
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
    coordinator: "general",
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

test("the user's pages share one thread: a reply reaches all their phones and is never announced, and a speaker or a light user stays apart", async () => {
  announced.length = 0;
  pushed.length = 0;

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const requests = yield* Service;
      const { wakes } = yield* recordSessions;

      const issue = (name: string, scope: "dashboard" | "cli" | "light") =>
        infra
          .issueToken({ name, scope })
          .pipe(Effect.map((issued) => issued.token.id));

      const laptop = yield* issue("Laptop", "dashboard");
      const phone = yield* issue("Phone", "cli");
      const sam = yield* issue("Sam", "light");

      // A light user's phone made full again keeps its person
      const upgraded = (yield* infra.issueToken({
        name: "Upgraded",
        scope: "light",
        person: "person.alex",
      })).token.id;

      yield* infra.setTokenScope({ id: upgraded, scope: "dashboard" });
      yield* infra.setSettings(
        Object.assign({}, yield* infra.settings(), {
          speakers: ["assist_satellite.hall"],
          ownerPerson: "person.sam",
        }),
      );

      const as = <A, E, R>(
        token: string,
        scope: "dashboard" | "cli" | "light",
        call: Effect.Effect<A, E, R>,
      ) => call.pipe(Effect.provideService(CurrentCaller, { token, scope }));

      const texts = (token: string, scope: "dashboard" | "cli" | "light") =>
        as(token, scope, requests.list({})).pipe(
          Effect.map((messages) => messages.map((each) => each.text)),
        );

      yield* TestClock.adjust("12 hours");

      const sent = yield* as(
        laptop,
        "dashboard",
        requests.send({ text: "Water the plants" }),
      );

      const onPhone = yield* texts(phone, "cli");
      const onSam = yield* texts(sam, "light");

      const spokenByFull = yield* as(
        laptop,
        "dashboard",
        requests.send({
          text: "Is the bin out?",
          satellite: "assist_satellite.kitchen",
        }),
      );

      const answered = yield* requests.reply({
        request: sent.id,
        text: "I'll remind you at 6",
      });

      const fromUpgraded = yield* as(
        upgraded,
        "dashboard",
        requests.send({ text: "Hello" }),
      );

      const toUpgraded = yield* requests.reply({
        request: fromUpgraded.id,
        text: "Hi",
      });

      // Revoking the device that asked leaves their thread answerable
      yield* as(laptop, "dashboard", infra.revokeToken({ id: laptop }));

      const afterRevoke = yield* requests.reply({
        request: sent.id,
        text: "Done",
      });

      const beforeFresh = yield* texts(phone, "cli");

      yield* as(phone, "cli", requests.fresh());

      return {
        threads: [sent.thread, spokenByFull.thread === laptop],
        onPhone,
        onSam,
        woken: (yield* Ref.get(wakes))[0]?.message.split("\n")[0],
        upgradedWoke: (yield* Ref.get(wakes)).find((each) =>
          each.message.includes("> Hello"),
        )?.message,
        replies: [answered, toUpgraded, afterRevoke].map((each) => [
          each.message.thread,
          each.announced,
          each.phones,
        ]),
        beforeFresh,
        fresh: yield* texts(upgraded, "dashboard"),
      };
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provide(TestClock.layer()),
    ),
  );

  expect(result.threads).toEqual(["owner", true]);
  expect(result.onPhone).toEqual(["Water the plants"]);
  expect(result.onSam).toEqual([]);
  expect(result.woken).toBe(
    "A message from the user, sent through the simple page.",
  );
  // The user's own person, never the one a token made full still holds
  expect(result.upgradedWoke).toContain(
    "Home Assistant: person.sam, home right now",
  );
  expect(result.upgradedWoke).not.toContain("person.alex");
  expect(result.replies).toEqual([
    ["owner", "not-asked", 2],
    ["owner", "not-asked", 2],
    ["owner", "not-asked", 2],
  ]);
  // Ids made in one instant of the test clock don't order among themselves
  expect(result.beforeFresh.toSorted()).toEqual(
    [
      "Water the plants",
      "I'll remind you at 6",
      "Hello",
      "Hi",
      "Done",
    ].toSorted(),
  );
  expect(result.fresh).toEqual([]);
  expect(pushed.map(([to, url]) => `${to} ${url}`)).toEqual([
    "user ./?view=simple",
    "user ./?view=simple",
    "user ./?view=simple",
  ]);
  expect(announced).toEqual([]);
});

test("a request takes only the sender's unbound files, starts or wakes General with them, keeps them for another try when it doesn't go, and sweeps what nothing took, then what it took", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const requests = yield* Service;
      const files = yield* Files;
      const { wakes, started, general } = yield* recordSessions;

      const issue = (name: string) =>
        infra
          .issueToken({ name, scope: "light" })
          .pipe(Effect.map((issued) => issued.token.id));

      const sam = yield* issue("Sam");
      const alex = yield* issue("Alex");

      const upload = (thread: string, name: string, size = 3) =>
        files.write(
          { thread, name, mime: "image/png" },
          Stream.make(new Uint8Array(size)),
        );

      const send = (ids: ReadonlyArray<string>, text = "") =>
        requests.send({ text, files: ids }).pipe(
          Effect.provideService(CurrentCaller, {
            token: sam,
            scope: "light",
          }),
          Effect.map((message) => message.files?.map((file) => file.name)),
          Effect.catchTag("NotDelivered", (error) =>
            Effect.succeed(error.refused ?? "unreachable"),
          ),
        );

      const hers = yield* upload(alex, "hers.png");
      const mine = yield* upload(sam, "mine.png");

      const theirs = yield* send([mine.id, hers.id]);

      const big = yield* Effect.forEach(["a", "b", "c"], (name) =>
        upload(sam, name),
      );

      // Three full files, without holding three in memory
      const sql = yield* SqlClient.SqlClient;

      yield* sql`UPDATE request_files SET bytes = ${maxAttachmentBytes}
        WHERE ${sql.in(
          "id",
          big.map((file) => file.id),
        )}`;

      const tooBig = yield* send(big.map((file) => file.id));

      const megabyte = new Uint8Array(1024 * 1024);

      const oversize = yield* files
        .write(
          { thread: sam, name: "d", mime: "image/png" },
          Stream.fromIterable(
            Array.from(
              { length: maxAttachmentBytes / megabyte.length + 1 },
              () => megabyte,
            ),
          ),
        )
        .pipe(
          Effect.as("kept"),
          Effect.catchTag("FileTooLarge", () => Effect.succeed("refused")),
        );

      yield* Ref.set(general, "unreachable");

      const unreachable = yield* send([mine.id]);

      yield* Ref.set(general, "none");

      const cold = yield* send([mine.id]);
      const again = yield* send([mine.id]);
      const before = yield* requests.list({ thread: sam });

      yield* TestClock.adjust("61 minutes");
      yield* files.sweep();

      const swept = yield* Effect.forEach([hers, ...big], (file) =>
        files.read(file.id).pipe(Effect.map(Option.isNone)),
      );

      const kept = Option.isSome(yield* files.read(mine.id));

      yield* TestClock.adjust("30 days");
      yield* files.sweep();

      return {
        theirs,
        tooBig,
        oversize,
        unreachable,
        cold,
        again,
        handovers: (yield* Ref.get(started)).map((spec) => ({
          files: spec.files?.map((id) => id === mine.id),
          words:
            spec.handover.includes("(no words; files attached)") &&
            spec.handover.includes(
              "> mine.png (application/octet-stream, 3 B)",
            ),
        })),
        woken: (yield* Ref.get(wakes)).length,
        read: before.map((message) =>
          message.files?.map((file) => file.id === mine.id),
        ),
        kept,
        swept,
        expired: Option.isNone(yield* files.read(mine.id)),
      };
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provide(TestClock.layer()),
    ),
  );

  expect(result).toEqual({
    theirs: "no-file",
    tooBig: "too-big",
    oversize: "refused",
    unreachable: "unreachable",
    cold: ["mine.png"],
    again: "no-file",
    handovers: [{ files: [true], words: true }],
    woken: 0,
    read: [[true]],
    kept: true,
    swept: [true, true, true, true],
    expired: true,
  });
  // It writes a whole over-limit file, which takes a while on a busy machine
}, 30_000);

test("a slow send is answered either way, and the thread is told of one that may have arrived and didn't", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const requests = yield* Service;
      const hooks = yield* CoordinatorHooks;
      // One for each handover that began, to end it by
      const handovers: Array<Deferred.Deferred<boolean>> = [];

      yield* hooks.registerSessions({
        cooled: Effect.succeed(new Set<string>()),
        wake: () =>
          Effect.gen(function* () {
            const handover = yield* Deferred.make<boolean>();
            handovers.push(handover);

            return yield* Deferred.await(handover);
          }),
        settleFresh: () => Effect.succeed(Effect.void),
        startFresh: () => Effect.die("Nothing starts here"),
        sleep: () => Effect.die("Nothing sleeps here"),
        session: () => Effect.succeed(undefined),
      });

      const { token } = yield* infra.issueToken({
        name: "Home Assistant",
        scope: "home-assistant",
      });

      const own = Effect.provideService(CurrentCaller, {
        token: token.id,
        scope: "home-assistant",
      });

      const send = (text: string) =>
        requests.send({ text }).pipe(
          own,
          Effect.map((message) => message.text),
          Effect.catchTag("NotDelivered", () =>
            Effect.succeed("not delivered"),
          ),
          Effect.forkChild,
        );

      const first = yield* send("One");
      yield* TestClock.adjust("1 second");
      const second = yield* send("Two");
      yield* TestClock.adjust("20 seconds");

      const answers = [yield* Fiber.join(first), yield* Fiber.join(second)];

      // The first handover fails after its sender was answered
      yield* Deferred.die(
        handovers[0] ?? (yield* Deferred.make<boolean>()),
        "gone",
      );
      yield* TestClock.adjust("1 second");

      // Its caller hangs up while General is being handed it
      const third = yield* send("Three");
      yield* TestClock.adjust("1 second");
      yield* Fiber.interrupt(third);
      yield* Deferred.succeed(
        handovers[1] ?? (yield* Deferred.make<boolean>()),
        true,
      );
      yield* TestClock.adjust("1 second");

      return {
        answers,
        handovers: handovers.length,
        thread: yield* requests.list({}).pipe(own),
      };
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provide(TestClock.layer()),
    ),
  );

  expect(result.answers).toEqual(["One", "not delivered"]);
  // The second never reached its turn
  expect(result.handovers).toBe(2);
  expect(result.thread.map((each) => [each.from, each.text])).toEqual([
    ["person", "One"],
    [
      "general",
      "That didn't get through. Please send it again in a few minutes.",
    ],
    ["person", "Three"],
  ]);
  expect(result.thread[1]?.replyTo).toBe(result.thread[0]?.id);
});

test("the user's own, light users' and speakers' go to the coordinator Settings picks, General when none or it's retired", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const requests = yield* Service;
      const coordinators = yield* Coordinators;
      const hooks = yield* CoordinatorHooks;
      const log = yield* Log.Service;
      const sql = yield* SqlClient.SqlClient;
      const woken: Array<readonly [string, string]> = [];
      // Holds General's handovers back while it's busy
      let busy: Deferred.Deferred<void> | undefined;

      yield* hooks.registerSessions({
        cooled: Effect.succeed(new Set<string>()),
        wake: (wake) =>
          Effect.gen(function* () {
            if (wake.coordinator === "general" && busy !== undefined)
              yield* Deferred.await(busy);

            woken.push([wake.coordinator, wake.message]);

            return true;
          }),
        settleFresh: () => Effect.succeed(Effect.void),
        startFresh: () => Effect.die("Nothing starts here"),
        sleep: () => Effect.die("Nothing sleeps here"),
        session: () => Effect.succeed(undefined),
      });

      const issue = (
        name: string,
        scope: "dashboard" | "light" | "home-assistant",
      ) =>
        infra
          .issueToken({ name, scope })
          .pipe(Effect.map((issued) => ({ token: issued.token.id, scope })));

      const laptop = yield* issue("Laptop", "dashboard");
      const sam = yield* issue("Sam", "light");
      const speakers = yield* issue("Home speakers", "home-assistant");

      const send = (caller: typeof laptop, text: string, satellite?: string) =>
        requests
          .send({ text, ...(satellite !== undefined && { satellite }) })
          .pipe(Effect.provideService(CurrentCaller, caller));

      const everyone = Effect.gen(function* () {
        woken.length = 0;
        yield* send(laptop, "Only the user's words");
        yield* send(sam, "Sam's");
        yield* send(speakers, "Spoken", "assist_satellite.hall");

        return [...woken];
      });

      const pick = (homeCoordinator: CoordinatorId) =>
        Effect.flatMap(infra.settings(), (settings) =>
          infra.setSettings(Object.assign({}, settings, { homeCoordinator })),
        );

      // A reply General wrote before rows named their coordinator
      yield* sql`INSERT INTO requests (id, thread, author, text, at)
        VALUES ('req_old', ${sam.token}, 'general', 'Done', '1970-01-01T00:00:00.000Z')`;

      const unset = yield* everyone;

      // Sent to General before the pick, and still being handed over after it
      busy = yield* Deferred.make<void>();
      const slow = yield* send(laptop, "Slow").pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* pick(CoordinatorId.make("upkeep"));
      woken.length = 0;
      const asked = yield* send(sam, "Quick");
      const meanwhile = woken.map(([coordinator]) => coordinator);
      yield* Deferred.succeed(busy, undefined);
      const sent = yield* Fiber.join(slow);
      busy = undefined;

      // What General was sent stays General's to answer
      const earlier = yield* requests.reply({
        request: sent.id,
        text: "Done",
      });

      const picked = yield* everyone;

      const { message } = yield* requests.reply({
        request: asked.id,
        text: "On it",
      });

      const thread = yield* requests
        .list({})
        .pipe(Effect.provideService(CurrentCaller, sam));

      yield* coordinators.retire({
        coordinator: CoordinatorId.make("upkeep"),
        successor: CoordinatorId.make("general"),
      });
      const retired = yield* everyone;

      return {
        unset,
        picked,
        meanwhile,
        earlier: earlier.message.coordinator,
        reply: [message.from, message.coordinator],
        old: thread.find((each) => each.id === "req_old"),
        retired,
        told: (yield* log.read({ limit: 100 })).entries.filter((row) =>
          row.text.startsWith(
            "Requests from home and your messages on Just ask go to General",
          ),
        ).length,
      };
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provide(TestClock.layer()),
    ),
  );

  const to = (woken: typeof result.unset) =>
    woken.map(([coordinator]) => coordinator);

  expect(to(result.unset)).toEqual(["general", "general", "general"]);
  expect(to(result.picked)).toEqual(["upkeep", "upkeep", "upkeep"]);
  expect(result.picked[0]?.[1]).toStartWith(
    "A message from the user, sent through the simple page.",
  );
  expect(result.picked[1]?.[1]).toStartWith("A request from home");
  expect(result.picked[1]?.[1]).toContain("Sam's");
  expect(result.picked[1]?.[1]).not.toContain("Only the user's words");
  expect(result.picked[2]?.[1]).not.toContain("Only the user's words");
  expect(result.meanwhile).toEqual(["upkeep"]);
  expect(result.earlier).toBe(CoordinatorId.make("general"));
  expect(result.reply).toEqual(["general", CoordinatorId.make("upkeep")]);
  expect(result.old).toMatchObject({
    from: "general",
    coordinator: "general",
    text: "Done",
  });
  expect(to(result.retired)).toEqual(["general", "general", "general"]);
  expect(result.told).toBe(1);
});

test("an open message is sent again as where it's got to changes, to its own thread alone", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const infra = yield* Infra.Service;
      const requests = yield* Service;
      const coordinators = yield* Coordinators;
      const work = yield* Work;
      const { wakes } = yield* recordSessions;
      const general = CoordinatorId.make("general");

      yield* coordinators.freshSession({
        coordinator: general,
        reason: "request",
      });

      /** Moves the clock on, then lets what that woke, or an event did, finish. */
      const wait = Effect.fnUntraced(function* (time: Duration.Input) {
        const run = Effect.forEach(
          Array.from({ length: 500 }),
          () => Effect.yieldNow,
          { discard: true },
        );

        yield* run;
        yield* TestClock.adjust(time);
        yield* run;
      });

      const began = yield* DateTime.now;

      seen.session = {
        id: SessionId.make("session-1"),
        title: "Coordinator",
        role: "coordinator",
        owner: { coordinator: general },
        why: "Requests",
        profile: Profile.make("github-copilot/claude-opus-5.5#high"),
        machine: MachineId.make("desktop"),
        runner: "headless",
        directory: "/tmp",
        state: "running",
        startedAt: began,
      };

      /** A light token's page: what it's sent, and what it's sent of itself. */
      const page = Effect.fnUntraced(function* (name: string) {
        const { token } = yield* infra.issueToken({ name, scope: "light" });

        const caller = Effect.provideService(CurrentCaller, {
          token: token.id,
          scope: "light",
        });

        const shown: Array<string> = [];

        yield* requests.changes({}).pipe(
          Stream.filter((message) => message.from === "person"),
          Stream.runForEach((message) =>
            Effect.sync(() => {
              shown.push(`${message.text}: ${message.status?.text ?? "-"}`);
            }),
          ),
          caller,
          Effect.forkScoped,
        );

        return {
          say: (text: string) => caller(requests.send({ text })),
          fresh: caller(requests.fresh()),
          list: caller(requests.list({})),
          /** What the page has been sent since this was last asked. */
          since: () => shown.splice(0),
        };
      });

      /** The turn's prompts, newest first, with the tool it's on. */
      const turn = Effect.fnUntraced(function* (tool: string) {
        const prompts = (yield* Ref.get(wakes)).map(
          (wake, index): TranscriptMessage => ({
            id: `msg_${index}`,
            role: "user",
            text: wake.message,
            at: began,
          }),
        );

        seen.transcript = [
          {
            id: "msg_tool",
            role: "assistant",
            text: "",
            parts: [
              {
                type: "tool",
                name: "execute",
                state: {
                  status: "running",
                  metadata: { toolCalls: [{ tool }] },
                },
              },
            ],
            at: yield* DateTime.now,
          },
          ...prompts.toReversed(),
        ];
      });

      const sam = yield* page("Sam");
      const alex = yield* page("Alex");

      yield* wait("1 second");

      const first = yield* sam.say("one");
      const queued = sam.since();

      yield* turn("kestrel.status");
      yield* wait("2 seconds");

      const second = yield* sam.say("two");
      const both = sam.since();

      // Too soon after the last words for new ones to show
      yield* turn("ha-bridge.get_entities");
      yield* wait("1 second");

      const soon = sam.since();

      yield* wait("4 seconds");

      const after = sam.since();

      // A looking note with only words to say and a picture, then an answer of
      // a picture alone
      const files = yield* Files;

      const attach = Effect.fnUntraced(function* (
        request: RequestId,
        over: { readonly spoken?: string; readonly announce?: boolean },
      ) {
        const file = yield* files.write(
          { thread: "coordinator", name: "porch.png", mime: "image/png" },
          Stream.make(new Uint8Array(3)),
        );

        yield* requests
          .reply({ request, text: "", files: [file.id], ...over })
          .pipe(
            Effect.provideService(CurrentCaller, {
              token: "coordinator",
              scope: "dashboard",
            }),
          );
      });

      yield* attach(first.id, { spoken: "I'm looking", announce: false });
      yield* attach(second.id, {});
      yield* wait("2 seconds");

      const outOfOrder = sam.since();

      const job = yield* work.create({
        kind: "task",
        title: "Fix the porch light",
        stages: ["build"],
        coordinator: general,
      });

      yield* requests.reply({ request: first.id, text: "On it", work: job.id });
      yield* wait("1 second");

      const sent = sam.since();

      yield* work.update({ work: job.id, patch: { state: "in-progress" } });
      yield* wait("1 second");

      const worked = sam.since();

      yield* work.update({ work: job.id, patch: { state: "done" } });
      yield* wait("1 second");

      const ready = sam.since();

      yield* wait("24 hours");
      yield* wait("2 minutes");

      const dayLater = sam.since();

      yield* Ref.set(wakes, []);
      yield* sam.say("three");
      yield* turn("kestrel.status");
      yield* wait("2 seconds");
      yield* alex.say("four");
      alex.since();
      yield* sam.fresh;
      sam.since();
      yield* wait("10 seconds");

      return {
        queued,
        both,
        soon,
        after,
        outOfOrder,
        sent,
        worked,
        ready,
        dayLater,
        cleared: sam.since(),
        other: (yield* alex.list).map((each) => each.status?.text),
        alex: alex.since(),
      };
    }).pipe(
      Effect.scoped,
      Effect.provide(layer.pipe(Layer.provideMerge(TestClock.layer()))),
    ),
  );

  expect(result.queued).toContain("one: Waiting its turn");
  expect(result.both).toContain("one: Checking the cameras");
  expect(result.both).toContain("two: Waiting its turn");
  expect(result.soon).toEqual([]);
  // "two" is taken into the same turn, so neither is told of a tool
  expect(result.after).toContain("one: Thinking");
  expect(result.after).toContain("two: Thinking");
  expect(result.outOfOrder).toContain("two: -");
  expect(result.outOfOrder).not.toContain("one: -");
  expect(result.sent.at(-1)).toBe("one: Request sent");
  expect(result.worked).toEqual(["one: Being worked on"]);
  expect(result.ready).toEqual(["one: Ready"]);
  expect(result.dayLater).toContain("one: -");
  expect(result.cleared).toEqual([]);
  expect(result.other).toEqual(["Waiting its turn"]);
  expect(result.alex.join()).not.toMatch(/Checking|three/);
}, 30_000);
