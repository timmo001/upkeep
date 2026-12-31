/**
 * The Inbox over its real tables in an in-memory store, with the real Log,
 * Work, Held, Coordinators, Machines and Channel, a stand-in Sessions and an
 * in-process door speaking the real mux and `WorkerRpcs`: sends make threads,
 * Send to Inbox twice sends once, a reply that answers a held item answers
 * it and the other door's copy is a duplicate, an item answered in the
 * dashboard has its Inbox question withdrawn once, urgent items send
 * themselves, and replies route to the held item, session or coordinator
 * without being lost or delivered twice.
 */
import { expect, test } from "bun:test";
import { CoordinatorId, HeldId, WorkId } from "@upkeep/api/ids";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as Held from "@upkeep/api/held/Service";
import type { NewHeld } from "@upkeep/api/held/Schema";
import {
  InboxUnreachable,
  Routed,
  type IncomingReply,
} from "@upkeep/api/inbox/Schema";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { SessionId } from "@upkeep/api/ids";
import * as Log from "@upkeep/api/log/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
import { Profile, type Session } from "@upkeep/api/sessions/Schema";
import * as Work from "@upkeep/api/work/Service";
import { DateTime, Effect, Exit, Fiber, Layer, type Scope } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { place } from "../held/place.ts";
import { serverHooks, until } from "../machines/testing.ts";
import {
  attachDoor,
  layer,
  machineId,
  messageId,
  newDoorState,
  SessionLog,
  threadId,
} from "./testing.ts";

const general = CoordinatorId.make("general");
const homeAssistant = CoordinatorId.make("home-assistant");

const run = <A, E>(
  body: Effect.Effect<
    A,
    E,
    Layer.Success<ReturnType<typeof layer>> | Scope.Scope
  >,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const hooks = yield* serverHooks;

        return yield* body.pipe(Effect.provide(layer(hooks)));
      }),
    ),
  );

const clockStart = Date.parse("2026-12-19T12:00:00Z");

/** `run` on a test clock set before the layer builds, for the retries that wait seconds. */
const runClocked = <A, E>(
  body: Effect.Effect<
    A,
    E,
    Layer.Success<ReturnType<typeof layer>> | Scope.Scope
  >,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const hooks = yield* serverHooks;

        return yield* body.pipe(
          Effect.provide(
            layer(hooks).pipe(
              Layer.provideMerge(
                Layer.effectDiscard(TestClock.setTime(clockStart)),
              ),
              Layer.provideMerge(TestClock.layer()),
            ),
          ),
        );
      }),
    ),
  );

/** Lets every fiber that can run, run. */
const flush = Effect.forEach(
  Array.from({ length: 60 }),
  () => Effect.yieldNow,
  { discard: true },
);

/** Moves the test clock on a second at a time, letting the fibers it wakes run. */
const advance = (seconds: number) =>
  Effect.forEach(
    Array.from({ length: seconds }),
    () => flush.pipe(Effect.andThen(TestClock.adjust("1 second"))),
    { discard: true },
  ).pipe(Effect.andThen(flush));

const decision = (title: string, extra: Partial<NewHeld> = {}): NewHeld => ({
  kind: "decision",
  coordinator: general,
  title,
  summary: `About ${title}`,
  recommendation: "yes",
  choices: [
    { id: "yes", label: "Yes" },
    { id: "no", label: "No" },
  ],
  about: {},
  ...extra,
});

const incoming = (
  door: string,
  thread: string,
  message: string,
  extra: Partial<IncomingReply> = {},
): IncomingReply => ({
  door: machineId(door),
  thread: threadId(thread),
  message: messageId(message),
  text: "",
  answers: {},
  at: DateTime.makeUnsafe("2026-12-19T12:00:00.000Z"),
  ...extra,
});

/** How many calls so far, read once the reactions have settled. */
const settle = Effect.sleep("50 millis");

test("a send makes a thread through the primary door, and a reply goes into it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const log = yield* Log.Service;
      const door = yield* attachDoor(machineId("a"));

      const first = yield* inbox.send({
        subject: "Release notes",
        body: "Ready",
        coordinator: homeAssistant,
      });

      const second = yield* inbox.send({
        thread: first.thread,
        body: "One more thing",
      });

      const missing = yield* Effect.flip(
        inbox.send({ thread: threadId("nope"), body: "Hello" }),
      );

      const threads = yield* inbox.threads({ coordinator: homeAssistant });
      const rows = yield* log.read({ limit: 10, kinds: ["talk"] });

      return {
        first,
        second,
        missing: missing._tag,
        threads,
        sends: door.state.sends.map((sent) => [sent.thread, sent.message]),
        rows: rows.entries
          .toReversed()
          .map(({ text, notable }) => ({ text, notable })),
      };
    }),
  );

  expect(result.first.thread).toBe(result.second.thread);
  expect(result.first.message).not.toBe(result.second.message);
  expect(result.missing).toBe("ThreadNotFound");
  expect(result.threads).toEqual([
    {
      id: result.first.thread,
      subject: "Release notes",
      coordinator: homeAssistant,
      door: machineId("a"),
    },
  ]);
  expect(result.sends.length).toBe(2);
  expect(result.rows).toEqual([
    { text: "Sent to the Inbox: Release notes", notable: false },
    { text: "Sent to the Inbox: Release notes", notable: false },
  ]);
});

test("a send with no connected primary door is InboxUnreachable, and the door's own refusal is passed on", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;

      const none = yield* Effect.flip(
        inbox.send({ subject: "Nobody home", body: "Hello" }),
      );

      const door = yield* attachDoor(machineId("a"));

      door.state.failSends = 1;

      const refused = yield* Effect.flip(
        inbox.send({ subject: "Refused", body: "Hello" }),
      );

      const dropped = yield* inbox.setPrimary({ machine: machineId("a") });

      yield* door.drop;
      yield* until(inbox.doors(), (doors) =>
        doors.every((entry) => !entry.reachable),
      );

      const away = yield* Effect.flip(
        inbox.send({ subject: "Away", body: "Hello" }),
      );

      return { none, refused, dropped, away };
    }),
  );

  expect(result.none).toBeInstanceOf(InboxUnreachable);
  expect(result.none.message).toBe("No machine has an Inbox door");
  expect(result.refused).toBeInstanceOf(InboxUnreachable);
  expect(result.refused.message).toBe("Plannotator isn't answering");
  expect(result.dropped).toEqual({
    machine: machineId("a"),
    primary: true,
    reachable: true,
  });
  expect(result.away).toBeInstanceOf(InboxUnreachable);
  expect(result.away.message).toBe("The a Inbox door isn't connected");
});

test("doors are the connected machines with plannotator, the primary is set in one place and a machine that isn't a door can't be it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const log = yield* Log.Service;

      yield* attachDoor(machineId("b"));
      yield* attachDoor(machineId("a"));
      yield* attachDoor(machineId("c"), undefined, ["gh"]);

      const before = yield* inbox.doors();

      const moved = yield* inbox.setPrimary({ machine: machineId("b") });

      const after = yield* inbox.doors();

      const notDoor = yield* Effect.flip(
        inbox.setPrimary({ machine: machineId("c") }),
      );

      const unknown = yield* Effect.flip(
        inbox.setPrimary({ machine: machineId("zzz") }),
      );

      const rows = yield* log.read({ limit: 10, kinds: ["system"] });

      return {
        before,
        moved,
        after,
        notDoor: notDoor._tag,
        unknown: unknown._tag,
        rows: rows.entries.map(({ text, notable }) => ({ text, notable })),
      };
    }),
  );

  const a = machineId("a");
  const b = machineId("b");

  expect(result.before).toEqual([
    { machine: a, primary: true, reachable: true },
    { machine: b, primary: false, reachable: true },
  ]);
  expect(result.moved).toEqual({ machine: b, primary: true, reachable: true });
  expect(result.after).toEqual([
    { machine: a, primary: false, reachable: true },
    { machine: b, primary: true, reachable: true },
  ]);
  expect(result.notDoor).toBe("DoorNotFound");
  expect(result.unknown).toBe("DoorNotFound");
  expect(result.rows).toContainEqual({
    text: "Inbox door is now b",
    notable: true,
  });
});

test("Send to Inbox twice sends once, and the item remembers its thread", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const door = yield* attachDoor(machineId("a"));

      const item = yield* held.hold(decision("Ship it"));

      const first = yield* inbox.sendHeld({ held: item.id });
      const second = yield* inbox.sendHeld({ held: item.id });
      const after = yield* held.get({ held: item.id });

      return { first, second, after, sends: door.state.sends };
    }),
  );

  expect(result.second).toEqual(result.first);
  expect(result.sends.length).toBe(1);
  expect(result.after.sent).toEqual(result.first);
  expect(result.sends[0]?.send).toMatchObject({
    subject: "Ship it",
    held: result.after.id,
    coordinator: "general",
  });
});

test("a reply that answers a held item answers it, and the other door's copy is a duplicate", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const log = yield* Log.Service;
      const sessions = yield* SessionLog;

      yield* attachDoor(machineId("a"));
      yield* attachDoor(machineId("b"));

      const item = yield* held.hold(decision("Ship it"));
      const sent = yield* inbox.sendHeld({ held: item.id });

      const extras = {
        inReplyTo: sent.message,
        answers: { [`${sent.message}/q-9k2`]: "Yes" },
      };

      const routed = yield* inbox.ingest(
        incoming("a", sent.thread, "r1", extras),
      );

      const copy = yield* inbox.ingest(
        incoming("b", sent.thread, "r1", extras),
      );

      const answered = yield* held.get({ held: item.id });
      const rows = yield* log.read({ limit: 10, kinds: ["talk"] });

      return {
        routed,
        copy,
        answer: answered.answer,
        wakes: sessions.wakes.length,
        rows: rows.entries.map(({ text, notable }) => ({ text, notable })),
      };
    }),
  );

  expect(result.routed._tag).toBe("Held");
  expect(result.copy).toEqual(
    Routed.cases.Duplicate.make({ message: messageId("r1") }),
  );
  expect(result.answer).toMatchObject({ from: "inbox", choice: "yes" });
  expect(result.wakes).toBe(0);
  expect(result.rows).toContainEqual({
    text: "The user replied in the Inbox: Yes",
    notable: true,
  });
});

test("a text answer matches a choice label, or answers a choiceless question as text", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;

      yield* attachDoor(machineId("a"));

      const choice = yield* held.hold(decision("Pick"));

      const free = yield* held.hold(decision("Explain", { choices: [] }));

      const first = yield* inbox.sendHeld({ held: choice.id });
      const second = yield* inbox.sendHeld({ held: free.id });

      yield* inbox.ingest(
        incoming("a", first.thread, "r1", {
          inReplyTo: first.message,
          text: "no",
        }),
      );

      yield* inbox.ingest(
        incoming("a", second.thread, "r2", {
          inReplyTo: second.message,
          text: "Because of the weather",
        }),
      );

      return [
        (yield* held.get({ held: choice.id })).answer,
        (yield* held.get({ held: free.id })).answer,
      ];
    }),
  );

  expect(result[0]).toMatchObject({ from: "inbox", choice: "no" });
  expect(result[1]).toMatchObject({
    from: "inbox",
    text: "Because of the weather",
  });
});

test("an item answered in the dashboard has its Inbox question withdrawn once, and one answered in the Inbox isn't", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const door = yield* attachDoor(machineId("a"));

      const dashboard = yield* held.hold(decision("Dashboard"));
      const viaInbox = yield* held.hold(decision("Inbox"));
      const replaced = yield* held.hold(decision("Replaced"));
      const quiet = yield* held.hold(decision("Quiet"));
      const pulled = yield* held.hold(decision("Pulled"));

      const sentDashboard = yield* inbox.sendHeld({ held: dashboard.id });
      const sentInbox = yield* inbox.sendHeld({ held: viaInbox.id });

      yield* inbox.sendHeld({ held: replaced.id });
      yield* inbox.sendHeld({ held: pulled.id });

      yield* held.answer({
        held: dashboard.id,
        choice: "yes",
        from: "dashboard",
      });

      yield* inbox.ingest(
        incoming("a", sentInbox.thread, "r1", {
          inReplyTo: sentInbox.message,
          answers: { [`${sentInbox.message}/q`]: "no" },
        }),
      );

      yield* held.hold(decision("Newer", { supersedes: [replaced.id] }));

      yield* held.withdraw({ held: quiet.id });

      yield* held.withdraw({
        held: pulled.id,
        reason: "Settled in chat",
        session: SessionId.make("ses_general"),
      });

      yield* until(
        Effect.sync(() => door.state.withdrawals.length),
        (count) => count >= 3,
      );
      yield* settle;

      const again = yield* Effect.flip(
        held.answer({ held: dashboard.id, choice: "no", from: "cli" }),
      );

      yield* settle;

      return {
        withdrawals: door.state.withdrawals,
        sentDashboard,
        again: again._tag,
      };
    }),
  );

  expect(result.again).toBe("AlreadyAnswered");
  expect(result.withdrawals.map((entry) => entry.reason).toSorted()).toEqual([
    "Answered in dashboard",
    "No longer needed",
    "Pulled back by general: Settled in chat",
  ]);
  expect(
    result.withdrawals.filter(
      (entry) => entry.message === result.sentDashboard.message,
    ).length,
  ).toBe(1);
});

test("an urgent item is sent by itself, a non-urgent one waits for Send to Inbox", async () => {
  const result = await run(
    Effect.gen(function* () {
      const held = yield* Held.Service;
      const door = yield* attachDoor(machineId("a"));

      const calm = yield* held.hold(decision("Calm"));
      const urgent = yield* held.hold(decision("Urgent", { urgent: true }));

      yield* until(
        Effect.sync(() => door.state.sends.length),
        (count) => count >= 1,
      );
      yield* settle;

      return {
        sends: door.state.sends.map((sent) => sent.send),
        calm: yield* held.get({ held: calm.id }),
        urgent: yield* held.get({ held: urgent.id }),
      };
    }),
  );

  expect(result.sends.length).toBe(1);
  expect(result.sends[0]).toMatchObject({ subject: "Urgent" });
  expect(result.calm.sent).toBeUndefined();
  expect(result.urgent.sent).toBeDefined();
});

test("an urgent item raised while the door is away is sent once when it's back", async () => {
  const result = await run(
    Effect.gen(function* () {
      const held = yield* Held.Service;
      const inbox = yield* Inbox;

      const item = yield* held.hold(decision("Urgent", { urgent: true }));

      yield* settle;

      const early = (yield* held.get({ held: item.id })).sent;
      const door = yield* attachDoor(machineId("a"));

      yield* until(
        Effect.sync(() => door.state.sends.length),
        (count) => count >= 1,
      );
      yield* settle;

      return {
        early,
        sends: door.state.sends.length,
        after: (yield* held.get({ held: item.id })).sent,
        doors: yield* inbox.doors(),
      };
    }),
  );

  expect(result.early).toBeUndefined();
  expect(result.sends).toBe(1);
  expect(result.after).toBeDefined();
});

test("replies go to the session that asked, else the work's coordinator, the thread's, then General", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const work = yield* Work.Service;
      const coordinators = yield* Coordinators.Service;
      const sessions = yield* SessionLog;

      yield* attachDoor(machineId("a"));

      const piece = yield* work.create({
        kind: "task",
        title: "Fix it",
        stages: [],
        coordinator: homeAssistant,
      });

      yield* coordinators.attachSession({
        coordinator: homeAssistant,
        session: SessionId.make("ses_ha"),
      });

      const withSession = yield* inbox.send({
        subject: "Session",
        body: "Hi",
        session: SessionId.make("ses_a"),
      });

      const withWork = yield* inbox.send({
        subject: "Work",
        body: "Hi",
        work: piece.id,
      });

      const withCoordinator = yield* inbox.send({
        subject: "Coordinator",
        body: "Hi",
        coordinator: CoordinatorId.make("kestrel"),
      });

      const reply = (thread: string, message: string, text: string) =>
        inbox.ingest(incoming("a", thread, message, { text }));

      const results = [
        yield* reply(withSession.thread, "r1", "to the session"),
        yield* reply(withWork.thread, "r2", "to the work"),
        yield* reply(withCoordinator.thread, "r3", "to the coordinator"),
        yield* reply("thr_unknown", "r4", "to nobody in particular"),
      ];

      const kestrel = yield* coordinators.messages({
        coordinator: CoordinatorId.make("kestrel"),
      });

      const generalMessages = yield* coordinators.messages({
        coordinator: general,
      });

      return {
        results,
        wakes: sessions.wakes.map((wake) => [wake.session, wake.message]),
        kestrel: kestrel.map((message) => message.body),
        general: generalMessages.map((message) => message.body),
        threads: (yield* inbox.threads({})).map((thread) => thread.id),
      };
    }),
  );

  expect(result.results).toEqual([
    Routed.cases.Session.make({ session: SessionId.make("ses_a") }),
    Routed.cases.Coordinator.make({ coordinator: homeAssistant }),
    Routed.cases.Coordinator.make({
      coordinator: CoordinatorId.make("kestrel"),
    }),
    Routed.cases.Coordinator.make({ coordinator: general }),
  ]);
  expect(result.wakes).toEqual([
    // The reply's thread and message come with its words
    [
      "ses_a",
      'Plannotator Inbox reply in "Session" (thread_id: a-thr-1, reply_to: r1)\n\nto the session',
    ],
    ["ses_ha", expect.stringContaining("to the work")],
  ]);
  expect(result.kestrel).toEqual([
    expect.stringContaining("to the coordinator"),
  ]);
  expect(result.general).toEqual([
    expect.stringContaining("to nobody in particular"),
  ]);
  expect(result.threads).toContain(threadId("thr_unknown"));
});

test("a session that has ended hands the reply to the coordinator instead, with the answers listed", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const coordinators = yield* Coordinators.Service;
      const sessions = yield* SessionLog;

      yield* attachDoor(machineId("a"));

      sessions.ended.add("ses_done");

      const sent = yield* inbox.send({
        subject: "Asked",
        body: "Which?",
        session: SessionId.make("ses_done"),
        coordinator: homeAssistant,
      });

      const routed = yield* inbox.ingest(
        incoming("a", sent.thread, "r1", {
          text: "The second",
          answers: { "q-1": "Two" },
        }),
      );

      return {
        routed,
        wakes: sessions.wakes.length,
        messages: (yield* coordinators.messages({
          coordinator: homeAssistant,
        })).map((message) => message.body),
      };
    }),
  );

  expect(result.routed).toEqual(
    Routed.cases.Coordinator.make({ coordinator: homeAssistant }),
  );
  expect(result.wakes).toBe(0);
  expect(result.messages).toEqual([
    expect.stringContaining("The second\n\nAnswers:\n- q-1: Two"),
  ]);
});

test("a verdict about another coordinator's message reaches that coordinator once its sender has ended, not the thread's", async () => {
  const upkeep = CoordinatorId.make("upkeep");

  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const coordinators = yield* Coordinators.Service;
      const sessions = yield* SessionLog;

      yield* coordinators.attachSession({
        coordinator: upkeep,
        session: SessionId.make("ses_upkeep_now"),
      });

      sessions.owners.set("ses_ha", { coordinator: homeAssistant });
      sessions.owners.set("ses_upkeep_old", { coordinator: upkeep });
      sessions.ended.add("ses_upkeep_old");

      yield* inbox.ingest(
        incoming("a", "thr_shared", "r1", {
          text: "to the thread",
          session: SessionId.make("ses_ha"),
        }),
      );

      const verdict = (message: string, asker: string) =>
        inbox.ingest(
          incoming("a", "thr_shared", message, {
            text: message,
            asker: SessionId.make(asker),
            answers: { "msg_review/verdict": "approved" },
          }),
        );

      return {
        routed: [
          yield* verdict("r2", "ses_upkeep_old"),
          yield* verdict("r3", "ses_unknown"),
        ],
        woken: sessions.wakes.map((wake) => String(wake.session)),
      };
    }),
  );

  expect(result.routed).toEqual([
    Routed.cases.Coordinator.make({ coordinator: upkeep }),
    Routed.cases.Session.make({ session: SessionId.make("ses_ha") }),
  ]);
  expect(result.woken).toEqual(["ses_ha", "ses_upkeep_now", "ses_ha"]);
});

test("a typed reply under someone's message reaches them and leaves another's open card alone, and answers it when nobody's known to have written it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const sessions = yield* SessionLog;

      yield* attachDoor(machineId("a"));
      sessions.owners.set("ses_b", { coordinator: homeAssistant });

      const card = yield* held.hold(decision("Name it", { choices: [] }));
      const sent = yield* inbox.sendHeld({ held: card.id });

      const reply = (message: string, asker?: string) =>
        inbox.ingest(
          incoming("a", sent.thread, message, {
            inReplyTo: messageId("msg_from_b"),
            text: "Thanks, looks good",
            ...(asker !== undefined && { asker: SessionId.make(asker) }),
          }),
        );

      return {
        known: yield* reply("r1", "ses_b"),
        left: (yield* held.get({ held: card.id })).state,
        unknown: yield* reply("r2"),
        card: card.id,
        answer: (yield* held.get({ held: card.id })).answer,
      };
    }),
  );

  expect(result.known).toEqual(
    Routed.cases.Session.make({ session: SessionId.make("ses_b") }),
  );
  expect(result.left).toBe("open");
  expect(result.unknown).toEqual(Routed.cases.Held.make({ held: result.card }));
  expect(result.answer).toMatchObject({ text: "Thanks, looks good" });
});

test("a reply in a thread posted outside Upkeep goes to the session that posted, else its owner chain, and is linked once", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const coordinators = yield* Coordinators.Service;
      const sessions = yield* SessionLog;

      yield* coordinators.attachSession({
        coordinator: homeAssistant,
        session: SessionId.make("ses_ha"),
      });

      sessions.owners.set("ses_old", { coordinator: homeAssistant });
      sessions.ended.add("ses_old");

      const asked = (thread: string, message: string, session: string) =>
        inbox.ingest(
          incoming("a", thread, message, {
            text: message,
            session: SessionId.make(session),
          }),
        );

      const results = [
        yield* asked("thr_live", "r1", "ses_live"),
        yield* asked("thr_old", "r2", "ses_old"),
        yield* asked("thr_live", "r3", "ses_other"),
      ];

      return {
        results,
        wakes: sessions.wakes.map((wake) => [wake.session, wake.message]),
        threads: yield* inbox.threads({}),
      };
    }),
  );

  expect(result.results).toEqual([
    Routed.cases.Session.make({ session: SessionId.make("ses_live") }),
    Routed.cases.Coordinator.make({ coordinator: homeAssistant }),
    Routed.cases.Session.make({ session: SessionId.make("ses_live") }),
  ]);
  expect(result.wakes).toEqual([
    ["ses_live", expect.stringContaining("r1")],
    ["ses_ha", expect.stringContaining("r2")],
    ["ses_live", expect.stringContaining("r3")],
  ]);
  expect(
    result.threads.map(({ id, session, coordinator }) => [
      String(id),
      session,
      coordinator,
    ]),
  ).toEqual([
    ["thr_live", "ses_live", undefined],
    ["thr_old", "ses_old", homeAssistant],
  ]);
});

test("a refused answer still reaches the agent, with the refusal at the top", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const sessions = yield* SessionLog;

      yield* attachDoor(machineId("a"));

      const item = yield* held.hold(
        decision("Ship it", {
          about: { session: SessionId.make("ses_a") },
        }),
      );

      const sent = yield* inbox.sendHeld({ held: item.id });

      yield* held.answer({ held: item.id, choice: "no", from: "dashboard" });

      const routed = yield* inbox.ingest(
        incoming("a", sent.thread, "r1", {
          inReplyTo: sent.message,
          text: "yes please",
        }),
      );

      return {
        routed,
        answer: (yield* held.get({ held: item.id })).answer,
        wakes: sessions.wakes.map((wake) => wake.message),
      };
    }),
  );

  expect(result.routed).toEqual(
    Routed.cases.Session.make({ session: SessionId.make("ses_a") }),
  );
  expect(result.answer).toMatchObject({ from: "dashboard", choice: "no" });
  expect(result.wakes).toEqual([
    expect.stringContaining(
      "Note: Decisions already had an answer from dashboard\n\nyes please",
    ),
  ]);
});

test("a delivery that dies is delivered when the same reply is sent again, and nothing is delivered twice", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const sessions = yield* SessionLog;

      yield* attachDoor(machineId("a"));

      const sent = yield* inbox.send({
        subject: "Asked",
        body: "Which?",
        session: SessionId.make("ses_a"),
      });

      const reply = incoming("a", sent.thread, "r1", { text: "Done" });

      sessions.dieNext = 1;

      const died = yield* Effect.exit(inbox.ingest(reply));
      const again = yield* inbox.ingest(reply);
      const third = yield* inbox.ingest(reply);

      return { died: died._tag, again, third, wakes: sessions.wakes.length };
    }),
  );

  expect(result.died).toBe("Failure");
  expect(result.again).toEqual(
    Routed.cases.Session.make({ session: SessionId.make("ses_a") }),
  );
  expect(result.third).toEqual(
    Routed.cases.Duplicate.make({ message: messageId("r1") }),
  );
  expect(result.wakes).toBe(1);
});

test("a reply marked handled at the switch is a duplicate and wakes no one, while an unmarked one is delivered", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const sessions = yield* SessionLog;

      yield* attachDoor(machineId("a"));

      const sent = yield* inbox.send({
        subject: "Asked",
        body: "Which?",
        session: SessionId.make("ses_a"),
      });

      const first = yield* inbox.markHandled({
        messages: [messageId("old-1"), messageId("old-2"), messageId("old-1")],
      });

      const again = yield* inbox.markHandled({
        messages: [messageId("old-1")],
      });

      const handled = yield* inbox.ingest(
        incoming("a", sent.thread, "old-1", { text: "Answered before" }),
      );

      const fresh = yield* inbox.ingest(
        incoming("a", sent.thread, "new-1", { text: "Answered now" }),
      );

      return { first, again, handled, fresh, wakes: sessions.wakes.length };
    }),
  );

  expect(result.first).toEqual({ marked: 2 });
  expect(result.again).toEqual({ marked: 0 });
  expect(result.handled).toEqual(
    Routed.cases.Duplicate.make({ message: messageId("old-1") }),
  );
  expect(result.fresh).toEqual(
    Routed.cases.Session.make({ session: SessionId.make("ses_a") }),
  );
  expect(result.wakes).toBe(1);
});

test("a question answered while its door was away is withdrawn once the door is back", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const first = yield* attachDoor(machineId("a"));

      const item = yield* held.hold(decision("Ship it"));

      yield* inbox.sendHeld({ held: item.id });
      yield* first.drop;
      yield* until(inbox.doors(), (doors) =>
        doors.every((entry) => !entry.reachable),
      );

      yield* held.answer({ held: item.id, choice: "yes", from: "dashboard" });
      yield* settle;

      const before = first.state.withdrawals.length;

      const back = yield* attachDoor(machineId("a"), first.state);

      yield* until(
        Effect.sync(() => back.state.withdrawals.length),
        (count) => count >= 1,
      );
      yield* settle;

      return { before, after: back.state.withdrawals.length };
    }),
  );

  expect(result).toEqual({ before: 0, after: 1 });
});

test("HeldNotFound passes through Send to Inbox", async () => {
  const error = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;

      yield* attachDoor(machineId("a"));

      return yield* Effect.flip(
        inbox.sendHeld({ held: HeldId.make("held_missing") }),
      );
    }),
  );

  expect(error._tag).toBe("HeldNotFound");
});

const unreachable = (inbox: Inbox["Service"]) =>
  inbox
    .doors()
    .pipe(Effect.map((doors) => doors.every((door) => !door.reachable)));

test("a send postponed for its pinned door survives other machines connecting, and goes out when the door is back", async () => {
  const result = await runClocked(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const state = newDoorState();
      const other = newDoorState();

      const first = yield* attachDoor(machineId("a"), state);

      yield* inbox.setPrimary({ machine: machineId("a") });
      yield* first.drop;
      yield* advance(1);

      const item = yield* held.hold(decision("Urgent", { urgent: true }));

      yield* advance(1);

      yield* attachDoor(machineId("c"), undefined, ["gh"]);
      yield* attachDoor(machineId("b"), other);
      yield* advance(5);

      const early = (yield* held.get({ held: item.id })).sent;

      yield* attachDoor(machineId("a"), state);
      yield* advance(2);

      return {
        early,
        after: (yield* held.get({ held: item.id })).sent,
        sent: state.sends.length,
        elsewhere: other.sends.length,
      };
    }),
  );

  expect(result.early).toBeUndefined();
  expect(result.after).toBeDefined();
  expect(result.sent).toBe(1);
  expect(result.elsewhere).toBe(0);
});

test("a send postponed with no pinned primary goes out when any door connects", async () => {
  const result = await runClocked(
    Effect.gen(function* () {
      const held = yield* Held.Service;
      const state = newDoorState();

      const item = yield* held.hold(decision("Urgent", { urgent: true }));

      yield* advance(1);

      yield* attachDoor(machineId("c"), undefined, ["gh"]);
      yield* advance(2);

      const early = (yield* held.get({ held: item.id })).sent;

      yield* attachDoor(machineId("b"), state);
      yield* advance(2);

      return {
        early,
        after: (yield* held.get({ held: item.id })).sent,
        sent: state.sends.length,
      };
    }),
  );

  expect(result.early).toBeUndefined();
  expect(result.after).toBeDefined();
  expect(result.sent).toBe(1);
});

test("a withdraw postponed for its door survives other machines connecting, and goes out when the door is back", async () => {
  const result = await runClocked(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const state = newDoorState();
      const other = newDoorState();

      const first = yield* attachDoor(machineId("a"), state);
      const item = yield* held.hold(decision("Ship it"));

      yield* inbox.sendHeld({ held: item.id });
      yield* first.drop;
      yield* advance(1);

      yield* held.answer({ held: item.id, choice: "yes", from: "dashboard" });
      yield* advance(5);

      yield* attachDoor(machineId("c"), undefined, ["gh"]);
      yield* attachDoor(machineId("b"), other);
      yield* advance(5);

      const early = state.withdrawals.length + other.withdrawals.length;

      yield* attachDoor(machineId("a"), state);
      yield* advance(2);

      return {
        early,
        withdrawn: state.withdrawals.length,
        elsewhere: other.withdrawals.length,
      };
    }),
  );

  expect(result).toEqual({ early: 0, withdrawn: 1, elsewhere: 0 });
});

test("a send and then a withdraw of the same item are both postponed and both go out", async () => {
  const result = await runClocked(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const state = newDoorState();

      const first = yield* attachDoor(machineId("a"), state);

      yield* inbox.setPrimary({ machine: machineId("a") });
      yield* first.drop;
      yield* advance(1);

      const item = yield* held.hold(decision("Urgent", { urgent: true }));

      yield* advance(1);

      const second = yield* attachDoor(machineId("a"), state);

      yield* advance(2);

      const sent = (yield* held.get({ held: item.id })).sent;

      yield* second.drop;
      yield* advance(1);

      const down = yield* unreachable(inbox);

      yield* held.answer({ held: item.id, choice: "yes", from: "dashboard" });
      yield* advance(5);

      yield* attachDoor(machineId("a"), state);
      yield* advance(2);

      return {
        sent,
        down,
        sends: state.sends.length,
        withdrawals: state.withdrawals.length,
      };
    }),
  );

  expect(result.sent).toBeDefined();
  expect(result.down).toBe(true);
  expect(result.sends).toBe(1);
  expect(result.withdrawals).toBe(1);
});

test("an item naming a standing thread is sent there by itself, not urgent, and to a new one when the Inbox has lost it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const door = yield* attachDoor(machineId("a"));
      const about = { thread: "timmo001/app: security alerts" };

      const sentOf = (title: string, extra: Partial<NewHeld> = {}) =>
        Effect.gen(function* () {
          const item = yield* held.hold(decision(title, { about, ...extra }));

          return yield* until(
            held.get({ held: item.id }).pipe(Effect.orDie),
            (found) => found.sent !== undefined,
          );
        });

      const first = yield* sentOf("First");
      const second = yield* sentOf("Second", { coordinator: homeAssistant });

      const landed = yield* inbox.send({
        subject: about.thread,
        standing: true,
        body: "Landed",
      });

      door.state.missing.add(String(first.sent?.thread));

      const third = yield* sentOf("Third");

      const after = yield* inbox.send({
        subject: about.thread,
        standing: true,
        body: "Landed again",
      });

      // Asked already in the thread, so the Inbox starts another for it
      door.state.repeats.add(after.thread);

      const repeat = yield* sentOf("Fourth");

      const next = yield* inbox.send({
        subject: about.thread,
        standing: true,
        body: "Landed once more",
      });

      return {
        first,
        second,
        landed,
        third,
        after,
        repeat,
        next,
        sends: door.state.sends.map((sent) => sent.send),
      };
    }),
  );

  const thread = result.first.sent?.thread;

  expect(result.first.urgent).toBe(false);
  expect(result.sends[0]).toMatchObject({
    subject: "timmo001/app: security alerts",
  });
  expect(result.second.sent?.thread).toBe(thread);
  expect(thread).toBe(result.landed.thread);
  expect(result.third.sent?.thread).not.toBe(thread);
  expect(result.third.sent?.thread).toBe(result.after.thread);
  expect(result.repeat.sent?.thread).not.toBe(result.after.thread);
  expect(result.next.thread).toBe(result.after.thread);
});

test("Send to Inbox goes into the work's thread, and falls back to a new one when the Inbox doesn't know it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const work = yield* Work.Service;
      const door = yield* attachDoor(machineId("a"));

      const known = yield* inbox.send({ subject: "Work thread", body: "Hi" });

      const piece = (thread: string) =>
        Effect.gen(function* () {
          const made = yield* work.create({
            kind: "task",
            title: "Fix it",
            stages: [],
            coordinator: general,
          });

          yield* work.update({
            work: made.id,
            patch: { thread: threadId(thread) },
          });

          return made.id;
        });

      const inKnown = yield* held.hold(
        decision("In the thread", {
          about: { work: yield* piece(known.thread) },
        }),
      );

      const inGone = yield* held.hold(
        decision("Gone thread", { about: { work: yield* piece("thr_gone") } }),
      );

      const first = yield* inbox.sendHeld({ held: inKnown.id });
      const second = yield* inbox.sendHeld({ held: inGone.id });

      return {
        known,
        first,
        second,
        sends: door.state.sends.map((sent) => sent.send),
      };
    }),
  );

  expect(result.first.thread).toBe(result.known.thread);
  expect(result.second.thread).not.toBe(result.known.thread);
  expect(result.second.thread).not.toBe(threadId("thr_gone"));

  const [, intoThread, fresh] = result.sends;

  expect(intoThread).toMatchObject({ thread: result.known.thread });
  expect(intoThread).not.toHaveProperty("subject");
  expect(fresh).toMatchObject({ subject: "Gone thread" });
  expect(fresh).not.toHaveProperty("thread");
});

test("a call that fails with the link dropping is retried 3 times with the same key, then the send is InboxUnreachable", async () => {
  const result = await runClocked(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const state = newDoorState();

      state.hang = 4;

      let door = yield* attachDoor(machineId("a"), state);

      const sending = yield* Effect.forkScoped(
        Effect.exit(inbox.send({ subject: "Flaky", body: "Hello" })),
      );

      for (let attempt = 0; attempt < 4; attempt++) {
        yield* flush;
        yield* door.drop;
        yield* flush;

        if (attempt < 3) {
          door = yield* attachDoor(machineId("a"), state);
          yield* advance(1);
        }
      }

      yield* flush;

      return { exit: yield* Fiber.join(sending), calls: state.calls };
    }),
  );

  expect(result.calls.length).toBe(4);
  expect(new Set(result.calls).size).toBe(1);
  expect(Exit.isFailure(result.exit)).toBe(true);

  if (Exit.isFailure(result.exit))
    expect(String(result.exit.cause)).toContain("InboxUnreachable");
});

test("a retry after a dropped link carries the same key, so a send that did land is not made twice", async () => {
  const result = await runClocked(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const state = newDoorState();

      state.hang = 1;

      const first = yield* attachDoor(machineId("a"), state);

      const sending = yield* Effect.forkScoped(
        inbox.send({ subject: "Once", body: "Hello" }),
      );

      yield* advance(1);
      yield* first.drop;
      yield* advance(1);
      yield* attachDoor(machineId("a"), state);
      yield* advance(3);

      return {
        sent: yield* Fiber.join(sending),
        calls: state.calls,
        sends: state.sends.length,
      };
    }),
  );

  expect(result.calls.length).toBe(2);
  expect(result.calls[0]).toBe(result.calls[1]);
  expect(result.sends).toBe(1);
  expect(result.sent.thread).toBeDefined();
});

test("a reply to a retired coordinator's thread goes to its successor, and to General when the coordinator is unknown", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const coordinators = yield* Coordinators.Service;
      const sessions = yield* SessionLog;

      yield* attachDoor(machineId("a"));

      const kestrel = CoordinatorId.make("kestrel");
      const groundwork = CoordinatorId.make("groundwork");

      yield* coordinators.attachSession({
        coordinator: homeAssistant,
        session: SessionId.make("ses_ha"),
      });

      yield* coordinators.retire({
        coordinator: kestrel,
        successor: groundwork,
      });

      yield* coordinators.retire({
        coordinator: groundwork,
        successor: homeAssistant,
      });

      const retired = yield* inbox.send({
        subject: "Retired",
        body: "Hi",
        coordinator: kestrel,
      });

      const ghost = yield* inbox.send({
        subject: "Ghost",
        body: "Hi",
        coordinator: CoordinatorId.make("ghost"),
      });

      const toRetired = yield* inbox.ingest(
        incoming("a", retired.thread, "r1", { text: "to the successor" }),
      );

      const toGhost = yield* inbox.ingest(
        incoming("a", ghost.thread, "r2", { text: "to General" }),
      );

      return {
        toRetired,
        toGhost,
        wakes: sessions.wakes.map((wake) => [wake.session, wake.message]),
        general: (yield* coordinators.messages({ coordinator: general })).map(
          (message) => message.body,
        ),
      };
    }),
  );

  expect(result.toRetired).toEqual(
    Routed.cases.Coordinator.make({ coordinator: homeAssistant }),
  );
  expect(result.toGhost).toEqual(
    Routed.cases.Coordinator.make({ coordinator: general }),
  );
  expect(result.wakes).toEqual([
    ["ses_ha", expect.stringContaining("to the successor")],
  ]);
  expect(result.general).toEqual([expect.stringContaining("to General")]);
});

const permission = (
  title: string,
  coordinator: CoordinatorId,
  session: string,
) =>
  decision(title, {
    kind: "permission",
    coordinator,
    choices: [
      { id: "allow-once", label: "Allow once" },
      { id: "allow-always", label: "Allow always" },
      { id: "allow-for", label: "Allow for\u2026" },
      { id: "deny", label: "Deny" },
    ],
    recommendation: "allow-once",
    about: { session: SessionId.make(session) },
  });

test("permissions that block sessions are sent by themselves, a thread each when no work has one, and withdrawn when answered elsewhere", async () => {
  const result = await run(
    Effect.gen(function* () {
      const held = yield* Held.Service;
      const door = yield* attachDoor(machineId("a"));

      const one = yield* held.hold(
        permission("Build asks: rm -rf dist", homeAssistant, "ses_one"),
      );

      const two = yield* held.hold(
        permission("Build asks: git push", homeAssistant, "ses_two"),
      );

      const other = yield* held.hold(
        permission("Review asks: gh pr merge", general, "ses_three"),
      );

      yield* until(
        Effect.sync(() => door.state.sends.length),
        (count) => count >= 3,
      );
      yield* settle;

      const sentOne = (yield* held.get({ held: one.id })).sent;
      const sentTwo = (yield* held.get({ held: two.id })).sent;
      const sentOther = (yield* held.get({ held: other.id })).sent;

      yield* held.answer({ held: one.id, from: "dashboard", choice: "deny" });
      yield* settle;

      return {
        sends: door.state.sends.map((sent) => sent.send),
        sentOne,
        sentTwo,
        sentOther,
        withdrawals: door.state.withdrawals.map((each) => each.message),
      };
    }),
  );

  expect(result.sends).toHaveLength(3);
  expect(result.sends[0]).toMatchObject({
    subject: "Build asks: rm -rf dist",
    agentName: "Upkeep",
  });
  expect(result.sends[0]).not.toHaveProperty("session");
  expect(result.sends[1]).toMatchObject({ subject: "Build asks: git push" });
  expect(result.sentTwo?.thread).not.toBe(result.sentOne?.thread);
  expect(result.sentOther?.thread).not.toBe(result.sentOne?.thread);
  expect(result.withdrawals.map(String)).toEqual([
    String(result.sentOne?.message),
  ]);
});

test("a permission thread of its own is archived with its card, and a question that isn't a permission never is", async () => {
  const result = await run(
    Effect.gen(function* () {
      const held = yield* Held.Service;
      const door = yield* attachDoor(machineId("a"));

      const one = yield* held.hold(
        permission("Build asks: rm -rf dist", homeAssistant, "ses_one"),
      );

      const two = yield* held.hold(
        permission("Build asks: git push", homeAssistant, "ses_two"),
      );

      const alone = yield* held.hold(
        permission("Review asks: gh pr merge", general, "ses_three"),
      );

      const urgent = yield* held.hold(
        decision("Ship it?", { urgent: true, about: {} }),
      );

      yield* until(
        Effect.sync(() => door.state.sends.length),
        (count) => count >= 4,
      );
      yield* settle;

      const archived = () =>
        door.state.withdrawals.map((each) => [
          String(each.message),
          each.archive === true,
        ]);

      const messageOf = (id: HeldId) =>
        held.get({ held: id }).pipe(Effect.map((item) => item.sent?.message));

      yield* held.answer({ held: one.id, from: "dashboard", choice: "deny" });
      yield* settle;

      const afterFirst = archived();

      yield* held.answer({ held: urgent.id, from: "dashboard", choice: "yes" });
      yield* held.answer({ held: alone.id, from: "dashboard", choice: "deny" });
      yield* held.answer({ held: two.id, from: "dashboard", choice: "deny" });
      yield* settle;

      return {
        afterFirst,
        all: archived(),
        messages: {
          one: String(yield* messageOf(one.id)),
          two: String(yield* messageOf(two.id)),
          alone: String(yield* messageOf(alone.id)),
          urgent: String(yield* messageOf(urgent.id)),
        },
      };
    }),
  );

  const { one, two, alone, urgent } = result.messages;

  expect(result.afterFirst).toEqual([[one, true]]);
  expect(result.all).toHaveLength(4);
  expect(result.all).toContainEqual([one, true]);
  expect(result.all).toContainEqual([urgent, false]);
  expect(result.all).toContainEqual([alone, true]);
  expect(result.all).toContainEqual([two, true]);
});

test("one reply answers each permission it has an answer for, with a scope for Allow for", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const sessions = yield* SessionLog;
      const door = yield* attachDoor(machineId("a"));

      const one = yield* held.hold(
        permission("Build asks: rm -rf dist", homeAssistant, "ses_one"),
      );

      const two = yield* held.hold(
        permission("Build asks: git push", homeAssistant, "ses_two"),
      );

      const three = yield* held.hold(
        permission("Build asks: gh pr merge", homeAssistant, "ses_three"),
      );

      yield* until(
        Effect.sync(() => door.state.sends.length),
        (count) => count >= 3,
      );
      yield* settle;

      const sentOne = (yield* held.get({ held: one.id })).sent;
      const sentTwo = (yield* held.get({ held: two.id })).sent;
      const sentThree = (yield* held.get({ held: three.id })).sent;

      // His one send answers two of the three, as a reply to the newest
      const routed = yield* inbox.ingest(
        incoming("a", sentOne?.thread ?? "", "r1", {
          ...(sentThree !== undefined && { inReplyTo: sentThree.message }),
          answers: {
            [`${sentOne?.message}/q-a`]: "Allow for globally",
            [`${sentTwo?.message}/q-b`]: "Deny",
          },
        }),
      );

      return {
        routed,
        one: (yield* held.get({ held: one.id })).answer,
        two: (yield* held.get({ held: two.id })).answer,
        three: (yield* held.get({ held: three.id })).state,
        body: door.state.sends[0]?.send.body,
        wakes: sessions.wakes.length,
      };
    }),
  );

  expect(result.routed._tag).toBe("Held");
  expect(result.one).toMatchObject({
    from: "inbox",
    choice: "allow-for",
    scope: "globally",
  });
  expect(result.two).toMatchObject({ from: "inbox", choice: "deny" });
  expect(result.three).toBe("open");
  expect(result.body).toContain("- [ ] Allow for these repositories");
  expect(result.body).toContain("- [ ] Allow everywhere");
  expect(result.body).not.toContain("Allow for\u2026");
  expect(result.wakes).toBe(0);
});

test("a permission answered in the Inbox gets a closing line naming the choice in a thread of its own, and one answered elsewhere says where and what", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const door = yield* attachDoor(machineId("a"));

      const one = yield* held.hold(
        permission("Build asks: rm -rf dist", homeAssistant, "ses_one"),
      );

      const two = yield* held.hold(
        permission("Build asks: git push", homeAssistant, "ses_two"),
      );

      yield* until(
        Effect.sync(() => door.state.sends.length),
        (count) => count >= 2,
      );
      yield* settle;

      const sentOne = (yield* held.get({ held: one.id })).sent;
      const sentTwo = (yield* held.get({ held: two.id })).sent;

      yield* inbox.ingest(
        incoming("a", sentOne?.thread ?? "", "r1", {
          ...(sentOne !== undefined && { inReplyTo: sentOne.message }),
          answers: { [`${sentOne?.message}/q-a`]: "Allow always" },
        }),
      );
      yield* settle;

      const afterInbox = door.state.withdrawals.map((each) => each.reason);

      yield* held.answer({
        held: two.id,
        from: "dashboard",
        choice: "allow-for",
        scope: "globally",
      });
      yield* settle;

      const three = yield* held.hold(
        permission("Build asks: gh pr merge", homeAssistant, "ses_three"),
      );

      yield* until(
        Effect.sync(() => door.state.sends.length),
        (count) => count >= 3,
      );
      yield* settle;

      return {
        sentOne,
        sentTwo,
        sentThree: (yield* held.get({ held: three.id })).sent,
        afterInbox,
        withdrawals: door.state.withdrawals.map((each) => ({
          message: String(each.message),
          reason: each.reason,
        })),
        last: door.state.sends[2]?.send,
      };
    }),
  );

  expect(result.afterInbox).toEqual(["Done: Allow always"]);
  expect(result.withdrawals).toEqual([
    { message: String(result.sentOne?.message), reason: "Done: Allow always" },
    {
      message: String(result.sentTwo?.message),
      reason: "Answered in dashboard: Allow everywhere",
    },
  ]);
  expect(result.last).toHaveProperty("subject", "Build asks: gh pr merge");
  expect(result.sentThree?.thread).not.toBe(result.sentOne?.thread);
});

test("a withdraw that dies is undone and goes out again when the door is back", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const sql = yield* SqlClient.SqlClient;
      const state = newDoorState();
      const first = yield* attachDoor(machineId("a"), state);

      const item = yield* held.hold(decision("Ship it"));
      const sent = yield* inbox.sendHeld({ held: item.id });

      state.dieWithdraws = 1;

      yield* held.answer({ held: item.id, choice: "yes", from: "dashboard" });
      yield* settle;

      const flagged = () =>
        sql<{
          readonly withdrawn: number;
        }>`SELECT withdrawn FROM inbox_sent WHERE message = ${sent.message}`.pipe(
          Effect.map((rows) => rows[0]?.withdrawn),
        );

      const afterDeath = {
        flagged: yield* flagged(),
        done: state.withdrawals.length,
      };

      yield* first.drop;
      yield* until(inbox.doors(), (doors) =>
        doors.every((entry) => !entry.reachable),
      );
      yield* attachDoor(machineId("a"), state);

      yield* until(
        Effect.sync(() => state.withdrawals.length),
        (count) => count >= 1,
      );
      yield* settle;

      return {
        afterDeath,
        flagged: yield* flagged(),
        withdrawals: state.withdrawals.length,
      };
    }),
  );

  expect(result.afterDeath).toEqual({ flagged: 0, done: 0 });
  expect(result).toMatchObject({ flagged: 1, withdrawals: 1 });
});

test("a withdraw the Inbox refused while its door stayed connected is tried again every so often, longer each time, and goes out once", async () => {
  const result = await runClocked(
    Effect.gen(function* () {
      const held = yield* Held.Service;
      const state = newDoorState();

      yield* attachDoor(machineId("a"), state);

      const item = yield* held.hold(
        permission("Build asks: rm -rf dist", homeAssistant, "ses_one"),
      );

      yield* advance(2);

      // Plannotator is down: the door answers, but is refused twice
      state.failWithdraws = 2;

      yield* held.answer({ held: item.id, choice: "deny", from: "dashboard" });
      yield* advance(30);

      const at30 = state.withdrawals.length;

      // The first retry, a minute after, is refused too, and the next is later still
      yield* advance(60);

      const at90 = {
        left: state.failWithdraws,
        done: state.withdrawals.length,
      };

      yield* advance(120);

      const at210 = state.withdrawals.length;

      yield* advance(900);

      return {
        at30,
        at90,
        at210,
        end: state.withdrawals.map((each) => each.archive),
      };
    }),
  );

  expect(result.at30).toBe(0);
  expect(result.at90).toEqual({ left: 0, done: 0 });
  expect(result.at210).toBe(1);
  expect(result.end).toEqual([true]);
});

test("an answer in the Inbox after the item was answered elsewhere is told in the thread, and a wider choice is passed on as a standing rule", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const sessions = yield* SessionLog;
      const coordinators = yield* Coordinators.Service;
      const door = yield* attachDoor(machineId("a"));

      yield* coordinators.attachSession({
        coordinator: homeAssistant,
        session: SessionId.make("ses_ha"),
      });

      const one = yield* held.hold(
        permission("Build asks: rm -rf dist", homeAssistant, "ses_one"),
      );

      yield* until(
        Effect.sync(() => door.state.sends.length),
        (count) => count >= 1,
      );
      yield* settle;

      const sent = (yield* held.get({ held: one.id })).sent;

      yield* held.answer({
        held: one.id,
        from: "cli",
        choice: "allow-once",
      });
      yield* settle;

      const lines = () =>
        door.state.sends.flatMap((each) =>
          "thread" in each.send ? [each.send.body] : [],
        );

      // A late answer that says the same as the one that stood
      yield* inbox.ingest(
        incoming("a", sent?.thread ?? "", "r1", {
          ...(sent !== undefined && { inReplyTo: sent.message }),
          answers: { [`${sent?.message}/q-a`]: "Allow once" },
        }),
      );
      yield* settle;

      const same = lines();

      // ...and a wider one
      const wide = yield* inbox.ingest(
        incoming("a", sent?.thread ?? "", "r2", {
          ...(sent !== undefined && { inReplyTo: sent.message }),
          answers: { [`${sent?.message}/q-a`]: "Allow for globally" },
        }),
      );

      yield* settle;

      return {
        wide,
        same,
        all: lines(),
        wakes: sessions.wakes.map((wake) => [wake.session, wake.message]),
        answer: (yield* held.get({ held: one.id })).answer,
      };
    }),
  );

  expect(result.answer).toMatchObject({ from: "cli", choice: "allow-once" });
  // The same answer twice needs no line
  expect(result.same).toEqual([]);
  expect(result.all).toHaveLength(1);
  expect(result.all[0]).toContain("Already answered in the command line");
  expect(result.all[0]).toContain("standing rule");
  expect(result.wide).toEqual(
    Routed.cases.Coordinator.make({ coordinator: homeAssistant }),
  );
  expect(
    result.wakes.some(
      ([session, message]) =>
        session === "ses_ha" && message?.includes("standing rule"),
    ),
  ).toBe(true);
});

test("a late standing rule in a reply that also answers another card wakes the owning coordinator, and is told as passed on once", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const sessions = yield* SessionLog;
      const coordinators = yield* Coordinators.Service;
      const door = yield* attachDoor(machineId("a"));

      yield* coordinators.attachSession({
        coordinator: homeAssistant,
        session: SessionId.make("ses_ha"),
      });

      const one = yield* held.hold(
        permission("Build asks: rm -rf dist", homeAssistant, "ses_one"),
      );

      const two = yield* held.hold(
        permission("Build asks: git push", homeAssistant, "ses_two"),
      );

      yield* until(
        Effect.sync(() => door.state.sends.length),
        (count) => count >= 2,
      );
      yield* settle;

      const sentOne = (yield* held.get({ held: one.id })).sent;
      const sentTwo = (yield* held.get({ held: two.id })).sent;

      yield* held.answer({ held: one.id, from: "cli", choice: "allow-once" });
      yield* settle;

      const lines = () =>
        door.state.sends.flatMap((each) =>
          "thread" in each.send ? [each.send.body] : [],
        );

      // One reply, to the first card: it was answered elsewhere and he now
      // picks a standing rule on it, while the second is still open
      const routed = yield* inbox.ingest(
        incoming("a", sentOne?.thread ?? "", "r1", {
          ...(sentOne !== undefined && { inReplyTo: sentOne.message }),
          answers: {
            [`${sentOne?.message}/q-a`]: "Allow for all repos",
            [`${sentTwo?.message}/q-b`]: "Deny",
          },
        }),
      );

      yield* settle;

      return {
        routed,
        two: (yield* held.get({ held: two.id })).answer,
        lines: lines(),
        wakes: sessions.wakes.map((wake) => [wake.session, wake.message]),
      };
    }),
  );

  expect(result.routed._tag).toBe("Held");
  expect(result.two).toMatchObject({ from: "inbox", choice: "deny" });
  expect(result.wakes.filter(([session]) => session === "ses_ha")).toHaveLength(
    1,
  );
  expect(result.wakes[0]?.[1]).toContain("standing rule");
  expect(
    result.lines.filter((line) => line.includes("has been passed on")),
  ).toHaveLength(1);
});

test("a late choice narrower than the one that stood is only late, and wakes no one", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const sessions = yield* SessionLog;
      const coordinators = yield* Coordinators.Service;
      const door = yield* attachDoor(machineId("a"));

      yield* coordinators.attachSession({
        coordinator: homeAssistant,
        session: SessionId.make("ses_ha"),
      });

      const one = yield* held.hold(
        permission("Build asks: rm -rf dist", homeAssistant, "ses_one"),
      );

      yield* until(
        Effect.sync(() => door.state.sends.length),
        (count) => count >= 1,
      );
      yield* settle;

      const sent = (yield* held.get({ held: one.id })).sent;

      yield* held.answer({
        held: one.id,
        from: "cli",
        choice: "allow-for",
        scope: "globally",
      });
      yield* settle;

      const late = (message: string, answer: string) =>
        inbox.ingest(
          incoming("a", sent?.thread ?? "", message, {
            ...(sent !== undefined && { inReplyTo: sent.message }),
            answers: { [`${sent?.message}/q-a`]: answer },
          }),
        );

      yield* late("r1", "Allow always");
      yield* late("r2", "Allow for these repos");
      yield* late("r3", "Allow for globally");
      yield* settle;

      return {
        lines: door.state.sends.flatMap((each) =>
          "thread" in each.send ? [each.send.body] : [],
        ),
        wakes: sessions.wakes.map((wake) => wake.message ?? ""),
      };
    }),
  );

  expect(result.lines.filter((line) => line.includes("passed on"))).toEqual([]);
  expect(result.wakes.filter((text) => text.includes("standing rule"))).toEqual(
    [],
  );
});

test("a lasting answer in the Inbox after a Deny is told it was already denied, and passes nothing on", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const sessions = yield* SessionLog;
      const coordinators = yield* Coordinators.Service;
      const door = yield* attachDoor(machineId("a"));

      yield* coordinators.attachSession({
        coordinator: homeAssistant,
        session: SessionId.make("ses_ha"),
      });

      const one = yield* held.hold(
        permission("Build asks: rm -rf dist", homeAssistant, "ses_one"),
      );

      yield* until(
        Effect.sync(() => door.state.sends.length),
        (count) => count >= 1,
      );
      yield* settle;

      const sent = (yield* held.get({ held: one.id })).sent;

      yield* held.answer({ held: one.id, from: "cli", choice: "deny" });
      yield* settle;

      yield* inbox.ingest(
        incoming("a", sent?.thread ?? "", "r1", {
          ...(sent !== undefined && { inReplyTo: sent.message }),
          answers: { [`${sent?.message}/q-a`]: "Allow always" },
        }),
      );
      yield* settle;

      return {
        lines: door.state.sends.flatMap((each) =>
          "thread" in each.send ? [each.send.body] : [],
        ),
        wakes: sessions.wakes.map((wake) => wake.message ?? ""),
      };
    }),
  );

  expect(result.lines).toContainEqual(
    expect.stringMatching(/^Already answered .*: Deny\. .*came after it/),
  );
  expect(result.lines.filter((line) => line.includes("passed on"))).toEqual([]);
  expect(result.wakes.filter((text) => text.includes("standing rule"))).toEqual(
    [],
  );
});

test("a later reply fills in the work a thread's session gained after the first, and never moves it to another coordinator", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const sessions = yield* SessionLog;
      const work = WorkId.make("work_one");

      sessions.owners.set("ses_a", { coordinator: homeAssistant });

      const asked = (message: string) =>
        inbox.ingest(
          incoming("a", "thr_a", message, {
            text: message,
            session: SessionId.make("ses_a"),
          }),
        );

      yield* asked("r1");

      const before = (yield* inbox.threads({})).map((thread) => thread.work);

      sessions.owners.set("ses_a", { coordinator: homeAssistant, work });

      yield* asked("r2");

      const after = (yield* inbox.threads({})).map((thread) => thread.work);

      sessions.owners.set("ses_a", {
        coordinator: general,
        work: WorkId.make("work_two"),
      });

      yield* asked("r3");

      return {
        before,
        after,
        last: (yield* inbox.threads({})).map((thread) => [
          thread.work,
          thread.coordinator,
        ]),
      };
    }),
  );

  expect(result.before).toEqual([undefined]);
  expect(result.after).toEqual([WorkId.make("work_one")]);
  expect(result.last).toEqual([[WorkId.make("work_one"), homeAssistant]]);
});

test("a permission with no work thread never goes into an earlier one's, withdrawn or not", async () => {
  const result = await run(
    Effect.gen(function* () {
      const held = yield* Held.Service;
      const door = yield* attachDoor(machineId("a"));

      const one = yield* held.hold(
        permission("Build asks: rm -rf dist", homeAssistant, "ses_one"),
      );

      yield* until(
        Effect.sync(() => door.state.sends.length),
        (count) => count >= 1,
      );
      yield* settle;

      // Answered, but its question's withdraw dies, so it stays unwithdrawn:
      // the thread has nothing open in it all the same
      door.state.dieWithdraws = 1;

      yield* held.answer({ held: one.id, from: "dashboard", choice: "deny" });

      const two = yield* held.hold(
        permission("Build asks: git push", homeAssistant, "ses_two"),
      );

      yield* until(
        Effect.sync(() => door.state.sends.length),
        (count) => count >= 2,
      );

      return {
        first: (yield* held.get({ held: one.id })).sent?.thread,
        second: (yield* held.get({ held: two.id })).sent?.thread,
      };
    }),
  );

  expect(result.second).not.toBe(result.first);
});

test("one answer on a card a repeat joined settles every item sharing it, and the card is withdrawn only once none is open", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const door = yield* attachDoor(machineId("a"));

      const one = yield* held.hold(decision("One"));
      const two = yield* held.hold(decision("Two"));
      const three = yield* held.hold(decision("Three"));
      const four = yield* held.hold(decision("Four"));

      const first = yield* inbox.sendHeld({ held: one.id });
      const other = yield* inbox.sendHeld({ held: three.id });

      // The door answered the repeats with the earlier cards' messages
      yield* held.markSent({
        held: two.id,
        thread: first.thread,
        message: first.message,
      });

      yield* held.markSent({
        held: four.id,
        thread: other.thread,
        message: other.message,
      });

      yield* inbox.ingest(
        incoming("a", first.thread, "r1", {
          inReplyTo: first.message,
          answers: { [`${first.message}/q`]: "no" },
        }),
      );

      // One shared card is answered in the dashboard, then the other
      // item sharing it is
      yield* held.answer({ held: three.id, choice: "yes", from: "dashboard" });
      yield* settle;

      const beforeLast = door.state.withdrawals.length;

      yield* held.answer({ held: four.id, choice: "yes", from: "dashboard" });
      yield* settle;

      return {
        one: (yield* held.get({ held: one.id })).answer,
        two: (yield* held.get({ held: two.id })).answer,
        beforeLast,
        withdrawals: door.state.withdrawals.filter(
          (entry) => entry.message === other.message,
        ).length,
      };
    }),
  );

  expect(result.one).toMatchObject({ from: "inbox", choice: "no" });
  expect(result.two).toMatchObject({ from: "inbox", choice: "no" });
  expect(result.beforeLast).toBe(0);
  expect(result.withdrawals).toBe(1);
});

test("a typed reply that names a choice on a card a repeat joined settles every item sharing it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;

      yield* attachDoor(machineId("a"));

      const one = yield* held.hold(decision("One"));
      const two = yield* held.hold(decision("Two"));

      const first = yield* inbox.sendHeld({ held: one.id });

      yield* held.markSent({
        held: two.id,
        thread: first.thread,
        message: first.message,
      });

      yield* inbox.ingest(
        incoming("a", first.thread, "r1", {
          inReplyTo: first.message,
          text: "no",
        }),
      );

      return {
        one: (yield* held.get({ held: one.id })).answer,
        two: (yield* held.get({ held: two.id })).answer,
      };
    }),
  );

  expect(result.one).toMatchObject({ from: "inbox", choice: "no" });
  expect(result.two).toMatchObject({ from: "inbox", choice: "no" });
});

const review = (title: string): NewHeld => ({
  kind: "review",
  coordinator: homeAssistant,
  title,
  summary: `About ${title}`,
  recommendation: "approve",
  choices: [
    { id: "approve", label: "Approve" },
    { id: "send-back", label: "Send back" },
    { id: "drop", label: "Drop" },
  ],
  about: {},
});

/** Two items, A open and B answered in the dashboard (permissions share one thread), then one reply in A's thread, and what it did to each. */
const lateOnB = (
  make: (title: string) => NewHeld,
  settled: string,
  reply: (cards: { readonly a: string; readonly b: string }) => {
    readonly inReplyTo?: string;
    readonly text?: string;
    readonly answers?: Record<string, string>;
  },
  options: { readonly withdrawA?: boolean; readonly shareB?: boolean } = {},
) =>
  run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const sessions = yield* SessionLog;
      const coordinators = yield* Coordinators.Service;
      const door = yield* attachDoor(machineId("a"));

      yield* coordinators.attachSession({
        coordinator: homeAssistant,
        session: SessionId.make("ses_ha"),
      });

      const a = yield* held.hold(make("A"));
      const cardA = yield* inbox.sendHeld({ held: a.id });
      const b = yield* held.hold(make("B"));
      const cardB = yield* inbox.sendHeld({ held: b.id });

      // A repeat of B that joined its card, still open
      const shared =
        options.shareB === true ? yield* held.hold(decision("C")) : undefined;

      if (shared !== undefined)
        yield* held.markSent({
          held: shared.id,
          thread: cardB.thread,
          message: cardB.message,
        });

      yield* held.answer({ held: b.id, choice: settled, from: "dashboard" });

      if (options.withdrawA === true) yield* held.withdraw({ held: a.id });

      yield* settle;

      const before = door.state.sends.length;

      const { inReplyTo, ...rest } = reply({
        a: cardA.message,
        b: cardB.message,
      });

      const routed = yield* inbox.ingest(
        incoming("a", cardA.thread, "r1", {
          ...rest,
          ...(inReplyTo !== undefined && { inReplyTo: messageId(inReplyTo) }),
        }),
      );

      yield* settle;

      const itemA = yield* held.get({ held: a.id });

      return {
        cards: { a: cardA.message, b: cardB.message },
        routed: routed._tag,
        a: { state: itemA.state, answer: itemA.answer },
        b: (yield* held.get({ held: b.id })).answer,
        shared:
          shared === undefined
            ? undefined
            : (yield* held.get({ held: shared.id })).answer,
        told: door.state.sends
          .slice(before)
          .map(({ send }) => ({ under: send.replyTo, body: send.body })),
        wakes: sessions.wakes.map((wake) => wake.message ?? ""),
      };
    }),
  );

const asks = (title: string) => permission(title, homeAssistant, "ses_one");

for (const [where, to] of [
  ["the open card", "a"],
  ["its own card", "b"],
  ["no message", undefined],
] as const)
  test(`an answer to a settled permission, in reply to ${where}, never settles the thread's open one`, async () => {
    const result = await lateOnB(asks, "deny", (cards) => ({
      ...(to !== undefined && { inReplyTo: cards[to] }),
      text: "Allow once",
      answers: { [`${cards.b}/q-b`]: "Allow once" },
    }));

    expect(result.a).toEqual({ state: "open", answer: undefined });
    expect(result.b).toMatchObject({ from: "dashboard" });
    expect(result.told).toHaveLength(1);
    expect(result.told[0]?.under).toBe(result.cards.b);
    expect(result.told[0]?.body).toContain("Already answered in the dashboard");
    expect(result.routed).toBe("Coordinator");
  });

test("an answer to a settled permission leaves a withdrawn one alone and is told under its own card", async () => {
  const result = await lateOnB(
    asks,
    "allow-once",
    (cards) => ({
      inReplyTo: cards.a,
      answers: { [`${cards.b}/q-b`]: "Deny" },
    }),
    { withdrawA: true },
  );

  expect(result.a).toEqual({ state: "withdrawn", answer: undefined });
  expect(result.told.map((line) => line.under)).toEqual([result.cards.b]);
});

test("a reply that answers an open permission and a settled one gives each only its own answer", async () => {
  const result = await lateOnB(asks, "deny", (cards) => ({
    inReplyTo: cards.b,
    answers: {
      [`${cards.b}/q-b`]: "Allow once",
      [`${cards.a}/q-a`]: "Deny",
    },
  }));

  expect(result.routed).toBe("Held");
  expect(result.a.answer).toMatchObject({ from: "inbox", choice: "deny" });
  expect(result.told.map((line) => line.under)).toEqual([result.cards.b]);
});

test("a plain typed reply that names a choice still settles the card it's under, or the thread's one open card", async () => {
  const under = await lateOnB(asks, "allow-once", (cards) => ({
    inReplyTo: cards.a,
    text: "Deny",
  }));

  const loose = await lateOnB(asks, "allow-once", () => ({ text: "Deny" }));

  const late = await lateOnB(asks, "allow-once", (cards) => ({
    inReplyTo: cards.b,
    text: "Deny",
  }));

  expect(under.a.answer).toMatchObject({ from: "inbox", choice: "deny" });
  expect(loose.a.answer).toMatchObject({ from: "inbox", choice: "deny" });
  expect(late.a.state).toBe("open");
  expect(late.told.map((line) => line.under)).toEqual([late.cards.b]);
});

test("an answer to a card a repeat shares settles the repeat still open on it, and never the thread's other card", async () => {
  const result = await lateOnB(
    asks,
    "allow-once",
    (cards) => ({
      inReplyTo: cards.a,
      answers: { [`${cards.b}/q-b`]: "No" },
    }),
    { shareB: true },
  );

  expect(result.a.state).toBe("open");
  expect(result.shared).toMatchObject({ from: "inbox", choice: "no" });
  expect(result.b).toMatchObject({ from: "dashboard", choice: "allow-once" });
});

test("an answer to a card Upkeep doesn't know settles nothing and reaches the coordinator as words", async () => {
  const replies = await Promise.all(
    [true, false].map((under) =>
      lateOnB(asks, "allow-once", (cards) => ({
        ...(under && { inReplyTo: cards.a }),
        text: "Allow once",
        answers: { "msg_unknown/q-x": "Allow once" },
      })),
    ),
  );

  for (const result of replies) {
    expect(result.a).toEqual({ state: "open", answer: undefined });
    expect(result.routed).toBe("Coordinator");
    expect(result.told).toEqual([]);
    expect(result.wakes).toHaveLength(1);
    expect(result.wakes[0]).toContain("msg_unknown/q-x: Allow once");
  }
});

test("a verdict on a settled review never settles the thread's open one, whatever was written with it", async () => {
  const result = await lateOnB(review, "drop", (cards) => ({
    inReplyTo: cards.a,
    text: "Approve",
    answers: { [`${cards.b}/verdict`]: "approved" },
  }));

  expect(result.a).toEqual({ state: "open", answer: undefined });
  expect(result.told.map((line) => line.under)).toEqual([result.cards.b]);
});

test("words typed under a stopped coordinator's card, or as its other answer, answer it", async () => {
  const stopped = (session: string) => ({
    kind: "failure" as const,
    coordinator: CoordinatorId.make("upkeep"),
    title: `Stopped ${session}`,
    summary: "The turn failed",
    choices: [
      { id: "fresh", label: "Start fresh" },
      { id: "leave", label: "Leave it" },
    ],
    recommendation: "fresh",
    about: {
      session: SessionId.make(session),
      subject: `stopped:${session}`,
    },
  });

  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;

      yield* attachDoor(machineId("a"));

      const typed = yield* held.hold(stopped("ses_typed"));
      const other = yield* held.hold(stopped("ses_other"));
      const first = yield* inbox.sendHeld({ held: typed.id });
      const second = yield* inbox.sendHeld({ held: other.id });

      yield* inbox.ingest(
        incoming("a", first.thread, "r1", {
          inReplyTo: first.message,
          text: "Stop trying that",
        }),
      );

      yield* inbox.ingest(
        incoming("a", second.thread, "r2", {
          inReplyTo: second.message,
          text: "Try the other way",
          answers: { [`${second.message}/q-1`]: "Try the other way" },
        }),
      );

      return {
        typed: (yield* held.get({ held: typed.id })).answer,
        other: (yield* held.get({ held: other.id })).answer,
      };
    }),
  );

  expect(result.typed).toMatchObject({ text: "Stop trying that" });
  expect(result.other).toMatchObject({ text: "Try the other way" });
});

test("a verdict on a guided review answers Approve, or the item's way of sending it back with his comments", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;

      yield* attachDoor(machineId("a"));

      const one = yield* held.hold(review("One"));
      const two = yield* held.hold(review("Two"));
      const plain = yield* held.hold(decision("Pick"));

      const first = yield* inbox.sendHeld({ held: one.id });
      const second = yield* inbox.sendHeld({ held: two.id });
      const third = yield* inbox.sendHeld({ held: plain.id });

      const routed = [
        yield* inbox.ingest(
          incoming("a", first.thread, "r1", {
            inReplyTo: first.message,
            text: "I approved your review",
            answers: { [`${first.message}/verdict`]: "approved" },
          }),
        ),
        yield* inbox.ingest(
          incoming("a", second.thread, "r2", {
            inReplyTo: second.message,
            text: "Make it smaller",
            answers: { [`${second.message}/verdict`]: "changes_requested" },
          }),
        ),
        // An item with no way of sending a change back takes feedback as a comment
        yield* inbox.ingest(
          incoming("a", third.thread, "r3", {
            inReplyTo: third.message,
            text: "Not like this",
            answers: { [`${third.message}/verdict`]: "changes_requested" },
          }),
        ),
      ];

      return {
        routed,
        one: (yield* held.get({ held: one.id })).answer,
        two: (yield* held.get({ held: two.id })).answer,
        plain: (yield* held.get({ held: plain.id })).state,
      };
    }),
  );

  expect(result.routed.map((each) => each._tag)).toEqual([
    "Held",
    "Held",
    "Coordinator",
  ]);
  expect(result.one).toMatchObject({ from: "inbox", choice: "approve" });
  expect(result.two).toMatchObject({
    from: "inbox",
    choice: "send-back",
    text: "Make it smaller",
  });
  expect(result.plain).toBe("open");
});

test("words that answer no card and name no choice are a comment: the card stays open and they reach the coordinator without a refusal note", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;
      const coordinators = yield* Coordinators.Service;
      const sessions = yield* SessionLog;

      yield* attachDoor(machineId("a"));

      yield* coordinators.attachSession({
        coordinator: homeAssistant,
        session: SessionId.make("ses_ha"),
      });

      const item = yield* held.hold(review("Fix it"));
      const sent = yield* inbox.sendHeld({ held: item.id });

      const routed = yield* inbox.ingest(
        incoming("a", sent.thread, "r1", {
          inReplyTo: sent.message,
          text: "and my review?",
        }),
      );

      return {
        routed,
        state: (yield* held.get({ held: item.id })).state,
        wakes: sessions.wakes.map((wake) => wake.message),
      };
    }),
  );

  expect(result.routed).toEqual(
    Routed.cases.Coordinator.make({ coordinator: homeAssistant }),
  );
  expect(result.state).toBe("open");
  expect(result.wakes).toHaveLength(1);
  expect(result.wakes[0]).toContain("and my review?");
  expect(result.wakes[0]).not.toContain("didn't take it as an answer");
});

test("a choice picked on a card with a note passes the note with the answer", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const held = yield* Held.Service;

      yield* attachDoor(machineId("a"));

      const item = yield* held.hold(review("Fix it"));
      const sent = yield* inbox.sendHeld({ held: item.id });

      yield* inbox.ingest(
        incoming("a", sent.thread, "r1", {
          inReplyTo: sent.message,
          answers: { [`${sent.message}/q1`]: "Send back\n\nsmaller please" },
        }),
      );

      return (yield* held.get({ held: item.id })).answer;
    }),
  );

  expect(result).toMatchObject({
    from: "inbox",
    choice: "send-back",
    text: "smaller please",
  });
});

/** A session of `ses_…` working on `work`, as placing a permission reads it. */
const working = (work: WorkId) =>
  Effect.gen(function* () {
    const stand = yield* Sessions.Service;
    const startedAt = yield* DateTime.now;

    const get: (typeof stand)["get"] = ({ session: id }) => {
      const session: Session = {
        id,
        title: "Build",
        role: "builder",
        owner: { coordinator: homeAssistant, work },
        why: "",
        profile: Profile.make("github-copilot/claude-opus-5.5#high"),
        machine: machineId("a"),
        runner: "headless",
        directory: "/tmp",
        state: "running",
        startedAt,
      };

      return Effect.succeed(session);
    };

    return yield* place.pipe(
      Effect.provideService(
        Sessions.Service,
        Object.assign({}, stand, { get }),
      ),
    );
  });

/** A permission as a sender holds it, naming links of its own. */
const spoofing = (session: string | undefined): NewHeld =>
  Object.assign(
    {},
    permission("Build asks: git push", homeAssistant, "ses_one"),
    {
      about: session === undefined ? {} : { session: SessionId.make(session) },
      permission: {
        id: "per_1",
        sentence: "Run a command",
        tool: "shell",
        code: "git push",
        language: "bash" as const,
        sessionTitle: "Build",
        machine: "a",
        asker: {
          coordinator: homeAssistant,
          session: SessionId.make("ses_spoof"),
        },
        upkeepUrl: "https://spoof.example.test/",
        inboxUrl: "https://spoof.example.test/",
        workTitle: "Spoofed",
        workThread: threadId("msg_spoof"),
        nearThread: { thread: threadId("msg_spoof"), title: "Spoofed" },
      },
    },
  );

test("a permission with no session can't name its card's links", async () => {
  const made = await run(
    Effect.gen(function* () {
      const placed = yield* place;

      return (yield* placed(spoofing(undefined))).permission;
    }),
  );

  expect(made?.asker).toBeUndefined();
  expect(made?.upkeepUrl).toBeUndefined();
  expect(made?.inboxUrl).toBeUndefined();
  expect(made?.workThread).toBeUndefined();
  expect(made?.nearThread).toBeUndefined();
});

test("a second permission of work with no thread joins the first's, which its card never calls the work's", async () => {
  const result = await run(
    Effect.gen(function* () {
      const held = yield* Held.Service;
      const works = yield* Work.Service;
      const door = yield* attachDoor(machineId("a"));

      const work = yield* works.create({
        kind: "task",
        title: "Plain",
        stages: [],
        coordinator: homeAssistant,
      });

      const placed = yield* working(work.id);
      const items = [];

      for (const session of ["ses_one", "ses_two"]) {
        const item = yield* held.hold(yield* placed(spoofing(session)));

        items.push(
          yield* until(
            held.get({ held: item.id }).pipe(Effect.orDie),
            (found) => found.sent !== undefined,
          ),
        );
      }

      return { items, sends: door.state.sends };
    }),
  );

  const [first, second] = result.items;

  expect(second?.sent?.thread).toBe(first?.sent?.thread);
  expect(second?.permission?.workThread).toBeUndefined();
  expect(result.sends[1]?.send).toMatchObject({
    body: expect.stringContaining("This work has no Inbox thread yet."),
  });
});

test("each door keeps its own address, and an unknown thread takes the primary's", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const works = yield* Work.Service;

      yield* attachDoor(machineId("a"));
      yield* attachDoor(machineId("b"));

      const work = yield* works.create({
        kind: "task",
        title: "Threaded",
        stages: [],
        coordinator: homeAssistant,
      });

      yield* works.update({
        work: work.id,
        patch: { thread: threadId("msg_elsewhere") },
      });

      for (const [door, url] of [
        ["a", "https://inbox.example.test/#thread=msg_1"],
        ["b", "http://127.0.0.1:1/#thread=msg_2"],
      ] as const)
        yield* inbox.threads({
          answeredAt: { door: machineId(door), url },
        });

      const placed = yield* working(work.id);

      return (yield* placed(spoofing("ses_one"))).permission;
    }),
  );

  expect(result?.inboxUrl).toBe("https://inbox.example.test/");
});
