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
import { CoordinatorId, HeldId } from "@upkeep/api/ids";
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
import * as Work from "@upkeep/api/work/Service";
import { DateTime, Effect, type Layer, type Scope } from "effect";
import { serverHooks, until } from "../machines/testing.ts";
import {
  attachDoor,
  layer,
  machineId,
  messageId,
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
        answers: { "q-9k2": "Yes" },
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
    text: "He replied in the Inbox: Yes",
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

      const sentDashboard = yield* inbox.sendHeld({ held: dashboard.id });
      const sentInbox = yield* inbox.sendHeld({ held: viaInbox.id });

      yield* inbox.sendHeld({ held: replaced.id });

      yield* held.answer({
        held: dashboard.id,
        choice: "yes",
        from: "dashboard",
      });

      yield* inbox.ingest(
        incoming("a", sentInbox.thread, "r1", {
          inReplyTo: sentInbox.message,
          answers: { q: "no" },
        }),
      );

      yield* held.hold(decision("Newer", { supersedes: [replaced.id] }));

      yield* held.withdraw({ held: quiet.id });

      yield* until(
        Effect.sync(() => door.state.withdrawals.length),
        (count) => count >= 2,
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
    ["ses_a", "to the session"],
    ["ses_ha", "to the work"],
  ]);
  expect(result.kestrel).toEqual(["to the coordinator"]);
  expect(result.general).toEqual(["to nobody in particular"]);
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
  expect(result.messages).toEqual(["The second\n\nAnswers:\n- q-1: Two"]);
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
    "Note: Decisions already had an answer from dashboard\n\nyes please",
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
