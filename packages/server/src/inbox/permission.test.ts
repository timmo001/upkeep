/**
 * Permission cards in the Inbox: the thread each goes in, what words about one
 * still open do, and what never gets archived or said twice.
 */
import { expect, test } from "bun:test";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import type {
  NewHeld,
  PermissionContext,
  PullCard,
} from "@upkeep/api/held/Schema";
import * as Held from "@upkeep/api/held/Service";
import { seenOf } from "@upkeep/api/held/pull";
import type { IncomingReply } from "@upkeep/api/inbox/Schema";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import {
  CoordinatorId,
  InboxMessageId,
  MachineId,
  RepoSlug,
  SessionId,
} from "@upkeep/api/ids";
import * as Work from "@upkeep/api/work/Service";
import { DateTime, Effect, type Layer, type Scope, Struct } from "effect";
import { serverHooks } from "../machines/testing.ts";
import { Asking } from "../held/Asking.ts";
import { onRecord } from "../held/testing.ts";
import {
  attachDoor,
  layer,
  machineId,
  newDoorState,
  SessionLog,
  threadId,
} from "./testing.ts";

const general = CoordinatorId.make("general");
const home = CoordinatorId.make("home-assistant");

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

const settle = Effect.sleep("50 millis");

const permission = (
  code: string,
  options: {
    readonly session?: string;
    readonly coordinator?: CoordinatorId;
    readonly context?: Partial<PermissionContext>;
    readonly about?: NewHeld["about"];
  } = {},
): NewHeld => ({
  kind: "permission",
  coordinator: options.coordinator ?? home,
  title: `Build asks: ${code}`,
  summary: code,
  choices: [],
  about: options.about ?? {
    session: SessionId.make(options.session ?? "ses_build"),
  },
  permission: {
    id: `per_${code}`,
    sentence: "Run `dot run` on Station",
    tool: "shell",
    code,
    language: "bash",
    sessionTitle: "Build",
    machine: "Station",
    ...options.context,
  },
});

let replies = 0;

const reply = (
  thread: string,
  body: {
    readonly inReplyTo?: string;
    readonly text?: string;
    readonly answers?: Record<string, string>;
    readonly session?: string;
  },
): IncomingReply => ({
  door: MachineId.make("a"),
  thread: threadId(thread),
  message: InboxMessageId.make(`reply-${++replies}`),
  text: body.text ?? "",
  answers: body.answers ?? {},
  at: DateTime.makeUnsafe("2026-12-19T12:00:00.000Z"),
  ...(body.inReplyTo !== undefined && {
    inReplyTo: InboxMessageId.make(body.inReplyTo),
  }),
  ...(body.session !== undefined && {
    session: SessionId.make(body.session),
  }),
});

/** Holds it and waits for the send that a permission gets by itself. */
const sent = (item: NewHeld) =>
  Effect.gen(function* () {
    const held = yield* Held.Service;
    const made = yield* held.hold(item);

    yield* settle;

    const found = yield* held.get({ held: made.id });

    return {
      id: made.id,
      thread: found.sent?.thread ?? "",
      message: found.sent?.message ?? "",
    };
  });

const stateOf = (id: Parameters<Held.Service["Service"]["get"]>[0]["held"]) =>
  Effect.gen(function* () {
    return yield* (yield* Held.Service).get({ held: id });
  });

/** A piece of work whose thread is `thread`. */
const working = (thread: string) =>
  Effect.gen(function* () {
    const work = yield* Work.Service;

    const made = yield* work.create({
      kind: "task",
      title: "Fix it",
      stages: [],
      coordinator: home,
    });

    yield* work.update({
      work: made.id,
      patch: { thread: threadId(thread) },
    });

    return made.id;
  });

test("a permission a coordinator has gets no Inbox card until it passes to the user, then one", async () => {
  const result = await run(
    Effect.gen(function* () {
      const door = yield* attachDoor(machineId("a"));
      const asking = yield* Asking;
      const key = yield* onRecord("ses_build", "per_push");

      const item = yield* asking.hold(
        Struct.assign(permission("git push"), { key }),
        home,
      );

      yield* settle;

      const before = door.state.sends.length;

      yield* asking.passOn(item.id, "Not sure");
      yield* settle;
      yield* asking.passOn(item.id, "Still not sure");
      yield* settle;

      return { before, bodies: door.state.sends.map((each) => each.send.body) };
    }),
  );

  expect(result.before).toBe(0);
  expect(result.bodies).toHaveLength(1);
  expect(result.bodies[0]).toContain("Not sure");
});

test("a permission goes in its work's thread under the session's name, and answering it says nothing more there", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const door = yield* attachDoor(machineId("a"));
      const id = yield* working("thr_work");
      const context = { workTitle: "Fix it" };

      const one = yield* sent(
        permission("one", { context, about: { work: id } }),
      );

      const two = yield* sent(
        permission("two", { context, about: { work: id } }),
      );

      yield* inbox.ingest(
        reply("thr_work", {
          inReplyTo: one.message,
          answers: { [`${one.message}/q`]: "Allow once" },
        }),
      );
      yield* settle;

      const afterCard = door.state.withdrawals.length;

      yield* (yield* Held.Service).answer({
        held: two.id,
        from: "dashboard",
        choice: "deny",
      });
      yield* settle;

      return {
        sends: door.state.sends.map((each) => each.send),
        threads: yield* inbox.threads({}),
        afterCard,
        withdrawals: door.state.withdrawals.map((each) => each.archive),
        read: door.state.withdrawals.map((each) => each.read),
        cards: [one.message, two.message],
        one: (yield* stateOf(one.id)).state,
      };
    }),
  );

  expect(result.sends).toMatchObject([
    { thread: threadId("thr_work"), agentName: "Build" },
    { thread: threadId("thr_work") },
  ]);
  expect(result.threads).toMatchObject([
    { id: threadId("thr_work"), subject: "Fix it" },
  ]);
  expect(result.one).toBe("answered");
  expect(result.afterCard).toBe(0);
  // The one answered elsewhere is closed, and the thread stays
  expect(result.withdrawals).toEqual([undefined]);
  // ...marked read over both cards, as neither is open now
  expect(result.read).toEqual([result.cards]);
});

test("a permission closed while another in its work's thread is open doesn't have the thread marked read", async () => {
  const read = await run(
    Effect.gen(function* () {
      const door = yield* attachDoor(machineId("a"));
      const id = yield* working("thr_work");

      const one = yield* sent(permission("one", { about: { work: id } }));
      yield* sent(permission("two", { about: { work: id } }));

      yield* (yield* Held.Service).answer({
        held: one.id,
        from: "dashboard",
        choice: "deny",
      });
      yield* settle;

      return door.state.withdrawals.map((each) => each.read);
    }),
  );

  expect(read).toEqual([undefined]);
});

test("the same sentence for another command is asked in other words, so the Inbox can't take one for the other", async () => {
  const bodies = await run(
    Effect.gen(function* () {
      const door = yield* attachDoor(machineId("a"));
      const id = yield* working("thr_work");

      yield* sent(permission("one", { about: { work: id } }));
      yield* sent(permission("two", { about: { work: id } }));

      return door.state.sends.map((each) => each.send.body);
    }),
  );

  expect(bodies[0]).toContain(":::question\nRun `dot run` on Station?\n");
  expect(bodies[1]).toContain(":::question\nRun `dot run` on Station? (2)\n");
});

test("a work thread the Inbox doesn't have gives the permission a thread of its own, saying why, archived with its card", async () => {
  const result = await run(
    Effect.gen(function* () {
      const state = newDoorState();
      state.missing.add("thr_gone");

      const door = yield* attachDoor(machineId("a"), state);
      const id = yield* working("thr_gone");

      const one = yield* sent(
        permission("one", {
          context: { workTitle: "Fix it" },
          about: { work: id },
        }),
      );

      yield* (yield* Held.Service).answer({
        held: one.id,
        from: "dashboard",
        choice: "deny",
      });
      yield* settle;

      return {
        send: door.state.sends[0]?.send,
        withdrawals: door.state.withdrawals.map((each) => each.archive),
      };
    }),
  );

  expect(result.send).toMatchObject({
    subject: "Permission: Run dot run on Station",
  });
  expect(result.send?.body).toContain(
    "The work's Inbox thread couldn't be found, so this has a thread of its own.",
  );
  expect(result.withdrawals).toEqual([true]);
});

test("a card in a thread Upkeep didn't start leaves a later reply there to link the session that posted it", async () => {
  const threads = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;

      yield* attachDoor(machineId("a"));

      const id = yield* working("thr_work");

      yield* sent(
        permission("one", {
          context: { workTitle: "Fix it" },
          about: { work: id },
        }),
      );

      yield* inbox.ingest(
        reply("thr_work", {
          inReplyTo: "msg_theirs",
          text: "start now",
          session: "ses_poster",
        }),
      );

      return yield* inbox.threads({});
    }),
  );

  expect(threads).toMatchObject([
    { id: threadId("thr_work"), session: SessionId.make("ses_poster") },
  ]);
});

test("one reply that answers a permission and a coordinator's question in its thread gives the coordinator its own part", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const sessions = yield* SessionLog;
      const coordinators = yield* Coordinators.Service;

      yield* attachDoor(machineId("a"));
      yield* coordinators.attachSession({
        coordinator: home,
        session: SessionId.make("ses_ha"),
      });

      const card = yield* sent(permission("one"));

      const question = yield* inbox.send({
        thread: threadId(card.thread),
        coordinator: home,
        body: "Which?",
      });

      yield* inbox.ingest(
        reply(card.thread, {
          answers: {
            [`${card.message}/q`]: "Allow once",
            [`${question.message}/q`]: "The second",
          },
        }),
      );

      return {
        item: yield* stateOf(card.id),
        wakes: sessions.wakes.map((wake) => wake.message ?? ""),
        card: card.message,
      };
    }),
  );

  expect(result.item.answer).toMatchObject({ choice: "allow-once" });
  expect(result.wakes).toHaveLength(1);
  expect(result.wakes[0]).toContain("The second");
  expect(result.wakes[0]).not.toContain(result.card);
});

test("words about an open permission allow nothing: they go to its coordinator, and a card they closed is asked again", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const sessions = yield* SessionLog;
      const coordinators = yield* Coordinators.Service;
      const door = yield* attachDoor(machineId("a"));

      yield* coordinators.attachSession({
        coordinator: home,
        session: SessionId.make("ses_ha"),
      });

      const card = yield* sent(permission("one"));

      // Typed under the card, which stays open
      yield* inbox.ingest(
        reply(card.thread, { inReplyTo: card.message, text: "Why?" }),
      );
      yield* settle;

      const typed = door.state.sends.length;

      // Written in the card's own box, which closes it, twice over
      let message = card.message;

      for (const words of ["What does it change?", "And why now?"]) {
        yield* inbox.ingest(
          reply(card.thread, {
            inReplyTo: message,
            text: "Answered 1 question.",
            answers: { [`${message}/q`]: words },
          }),
        );
        yield* settle;

        message = (yield* stateOf(card.id)).sent?.message ?? "";
      }

      yield* inbox.ingest(
        reply(card.thread, {
          inReplyTo: message,
          answers: { [`${message}/q`]: "Deny" },
        }),
      );
      yield* settle;

      return {
        typed,
        asked: door.state.sends.map((each) => each.send.body.split("\n")[1]),
        wakes: sessions.wakes.map((wake) => [wake.session, wake.message ?? ""]),
        item: yield* stateOf(card.id),
      };
    }),
  );

  expect(result.typed).toBe(1);
  expect(result.asked).toEqual([
    "Run `dot run` on Station?",
    "Run `dot run` on Station? (still waiting)",
    "Run `dot run` on Station? (still waiting, 2)",
  ]);
  expect(result.wakes.map(([session]) => session)).toEqual([
    SessionId.make("ses_ha"),
    SessionId.make("ses_ha"),
    SessionId.make("ses_ha"),
  ]);
  expect(result.wakes[0]?.[1]).toContain("Why?");
  expect(result.wakes[1]?.[1]).toContain("What does it change?");
  expect(result.wakes[1]?.[1]).not.toContain("Answered 1 question");
  expect(result.item.answer).toMatchObject({ choice: "deny" });
});

test("words about a permission its coordinator's own session waits on go to General, and General waiting too is said in the thread", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const sessions = yield* SessionLog;
      const coordinators = yield* Coordinators.Service;
      const door = yield* attachDoor(machineId("a"));

      yield* coordinators.attachSession({
        coordinator: home,
        session: SessionId.make("ses_ha"),
      });
      yield* coordinators.attachSession({
        coordinator: general,
        session: SessionId.make("ses_general"),
      });

      const card = yield* sent(permission("one", { session: "ses_ha" }));

      yield* inbox.ingest(
        reply(card.thread, { inReplyTo: card.message, text: "Why?" }),
      );
      yield* settle;

      const lines = door.state.sends.length;

      yield* sent(
        permission("two", { session: "ses_general", coordinator: general }),
      );

      const before = door.state.sends.length;

      yield* inbox.ingest(
        reply(card.thread, { inReplyTo: card.message, text: "Still why?" }),
      );
      yield* settle;

      return {
        lines,
        said: door.state.sends.slice(before).map((each) => each.send.body),
        woken: sessions.wakes.map((wake) => wake.session),
        item: (yield* stateOf(card.id)).state,
      };
    }),
  );

  expect(result.lines).toBe(1);
  expect(result.said).toHaveLength(1);
  expect(result.said[0]).toContain("General is waiting on a permission itself");
  expect(result.woken).toEqual([
    SessionId.make("ses_general"),
    SessionId.make("ses_general"),
  ]);
  expect(result.item).toBe("open");
});

test("typed under a shared card whose first item is settled, even a choice's name goes to the coordinator", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const sessions = yield* SessionLog;
      const coordinators = yield* Coordinators.Service;
      const held = yield* Held.Service;

      yield* attachDoor(machineId("a"));
      yield* coordinators.attachSession({
        coordinator: home,
        session: SessionId.make("ses_ha"),
      });

      const first = yield* sent(permission("one"));

      // A repeat that joined the card
      const second = yield* held.hold(permission("two"));
      yield* settle;
      yield* held.markSent({
        held: second.id,
        thread: threadId(first.thread),
        message: InboxMessageId.make(first.message),
        replace: true,
      });
      yield* held.answer({
        held: first.id,
        from: "dashboard",
        choice: "deny",
      });
      yield* settle;

      yield* inbox.ingest(
        reply(first.thread, { inReplyTo: first.message, text: "Allow once" }),
      );

      return {
        second: (yield* stateOf(second.id)).state,
        wakes: sessions.wakes.map((wake) => wake.message ?? ""),
      };
    }),
  );

  expect(result.second).toBe("open");
  expect(result.wakes).toHaveLength(1);
  expect(result.wakes[0]).toContain("nothing was allowed or denied");
});

test("an answer to a coordinator's question, or words under another message, leave the open permission in the thread alone", async () => {
  const result = await run(
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      const door = yield* attachDoor(machineId("a"));
      const card = yield* sent(permission("one"));

      const question = yield* inbox.send({
        thread: threadId(card.thread),
        coordinator: home,
        body: "Which?",
      });

      yield* inbox.ingest(
        reply(card.thread, {
          inReplyTo: question.message,
          text: "Answered 1 question.",
          answers: { [`${question.message}/q`]: "The second" },
        }),
      );
      yield* inbox.ingest(
        reply(card.thread, { inReplyTo: question.message, text: "Allow once" }),
      );
      yield* settle;

      return {
        item: (yield* stateOf(card.id)).state,
        sends: door.state.sends.length,
      };
    }),
  );

  expect(result).toEqual({ item: "open", sends: 2 });
});

test("a permission carrying a pull request is answered only on its card: no coordinator, lasting answer or Inbox card, and nothing else answers it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const door = yield* attachDoor(machineId("a"));
      const asking = yield* Asking;
      const held = yield* Held.Service;
      const inbox = yield* Inbox;
      const key = yield* onRecord("ses_build", "per_pr");
      const repo = RepoSlug.make("o/r");

      const card: PullCard = {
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
      };

      const item = yield* asking.hold(
        Struct.assign(permission("pr"), {
          key,
          detail: {
            repo,
            branch: "change",
            base: "main",
            commits: [],
            patch: "",
            pull: card,
          },
        }),
        home,
      );

      yield* settle;

      const by = { session: SessionId.make("ses_other"), name: "Other" };

      const refused = yield* Effect.forEach(
        [
          { from: "inbox" },
          { from: "cli" },
          { from: "session", recordedBy: by },
          { from: "session", decidedBy: by },
          { from: "dashboard" },
        ] as const,
        (as) =>
          held
            .answer({ held: item.id, choice: "allow-once", ...as })
            .pipe(Effect.flip),
      );

      const pushed = yield* inbox.sendHeld({ held: item.id }).pipe(Effect.flip);

      const allowed = yield* held.answer({
        held: item.id,
        choice: "allow-once",
        from: "dashboard",
        seen: seenOf(card),
      });

      return {
        item,
        refused,
        pushed,
        allowed,
        sends: door.state.sends.length,
        kept: yield* held.detail({ held: item.id }),
      };
    }),
  );

  expect(result.item).toMatchObject({
    permission: { required: true, pull: true },
    choices: [{ id: "allow-once" }, { id: "deny" }],
  });
  expect(result.item.withCoordinator).toBeUndefined();
  expect(result.refused.map((error) => error._tag)).toEqual(
    result.refused.map(() => "InvalidAnswer"),
  );
  expect(result.pushed._tag).toBe("InboxUnreachable");
  expect(result.sends).toBe(0);
  expect(result.allowed.state).toBe("answered");
  expect(result.kept?.pull?.body).toBe("Why");
});
