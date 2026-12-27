/**
 * Coordinators over its real `layerSql`, S1's `:memory:` store and the real
 * Log, Work and Held: seeding, messages, declines
 * and bounces, retiring, remit clashes, briefs, fresh sessions and the
 * change stream, and which messages a worker's token may send.
 */
import { expect, test } from "bun:test";
import { Service } from "@upkeep/api/coordinators/Service";
import {
  builtInCoordinators,
  CoordinatorId,
  MachineId,
  MessageId,
  RepoSlug,
  SessionId,
  WikiPath,
} from "@upkeep/api/ids";
import { CannotRetire } from "@upkeep/api/coordinators/Schema";
import * as Held from "@upkeep/api/held/Service";
import type { Caller } from "@upkeep/api/infra/Schema";
import {
  Profile,
  SessionNotFound,
  type Session,
} from "@upkeep/api/sessions/Schema";
import type { Interface as SessionsInterface } from "@upkeep/api/sessions/Service";
import {
  DateTime,
  Effect,
  Fiber,
  Layer,
  Predicate,
  Ref,
  type Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { CoordinatorHooks, noMore } from "./Hooks.ts";
import * as Log from "@upkeep/api/log/Service";
import * as Work from "@upkeep/api/work/Service";
import { heldItems, recordSessions, testLayer } from "./testing.ts";
import { layerSql } from "./Sql.ts";
import { SqlClient } from "effect/sql";
import { guardSend } from "./messaging.ts";

const id = (value: string) => CoordinatorId.make(value);

const run = <A, E>(
  effect: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof testLayer>>,
) => Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(testLayer)));

const emptyRemit = {
  repos: [],
  ownerGlobs: [],
  paths: [],
  machines: [],
  topics: [],
};

const newWork = (coordinator: string) =>
  Work.Service.use((work) =>
    work.create({
      kind: "task",
      title: "A task",
      stages: ["build"],
      coordinator: id(coordinator),
    }),
  );

test("seeding gives the seven in order, and running it again changes nothing", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;

      const seeded = yield* coordinators.list();

      expect(seeded.map((c) => c.id)).toEqual(
        builtInCoordinators.map((name) => id(name)),
      );

      yield* coordinators.update({
        coordinator: id("kestrel"),
        description: "Edited by hand",
      });

      const again = yield* Service.pipe(Effect.provide(layerSql));
      const after = yield* again.list();

      expect(after).toHaveLength(7);
      expect(after.find((c) => c.id === id("kestrel"))?.description).toBe(
        "Edited by hand",
      );
    }),
  );
});

test("the seeded remits route Home Assistant Core's integration to System Bridge", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;

      expect(
        yield* coordinators.route({
          repo: RepoSlug.make("home-assistant/core"),
          path: "homeassistant/components/system_bridge/sensor.py",
        }),
      ).toEqual({ coordinator: id("system-bridge"), by: "repo-path" });

      expect(
        yield* coordinators.route({
          repo: RepoSlug.make("home-assistant/core"),
          path: "homeassistant/components/hue/light.py",
        }),
      ).toEqual({ coordinator: id("home-assistant"), by: "owner-glob" });

      expect(
        yield* coordinators.route({
          repo: RepoSlug.make("timmo001/kestrel"),
        }),
      ).toEqual({ coordinator: id("kestrel"), by: "repo" });
    }),
  );
});

test("routing uses the work's coordinator while it is open, and not once it is done", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const work = yield* Work.Service;
      const item = yield* newWork("machines");

      expect(
        yield* coordinators.route({
          work: item.id,
          repo: RepoSlug.make("timmo001/kestrel"),
        }),
      ).toEqual({ coordinator: id("machines"), by: "open-work" });

      yield* work.update({ work: item.id, patch: { state: "done" } });

      expect(
        yield* coordinators.route({
          work: item.id,
          repo: RepoSlug.make("timmo001/kestrel"),
        }),
      ).toEqual({ coordinator: id("kestrel"), by: "repo" });
    }),
  );
});

test("a handover wakes its receiver, is accepted and moves the work; an FYI never wakes", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const work = yield* Work.Service;
      const { wakes } = yield* recordSessions;
      const item = yield* newWork("upkeep");

      const handover = yield* coordinators.send({
        kind: "handover",
        from: id("upkeep"),
        to: id("kestrel"),
        work: item.id,
        body: "Please take this",
      });

      expect(handover.state).toBe("open");
      expect(handover.read).toBe(false);
      expect(yield* Ref.get(wakes)).toEqual([
        {
          coordinator: id("kestrel"),
          reason: "handover",
          message: [
            `Handover ${handover.id} from upkeep: Please take this`,
            "",
            `Take it with coordinators.accept({ message: "${handover.id}" }), or turn it down with coordinators.decline({ message: "${handover.id}", by: "kestrel", reason }).`,
          ].join("\n"),
        },
      ]);

      yield* coordinators.send({
        kind: "fyi",
        from: id("upkeep"),
        to: id("kestrel"),
        body: "For your information",
      });

      expect(yield* Ref.get(wakes)).toHaveLength(1);

      const accepted = yield* coordinators.accept({ message: handover.id });

      expect(accepted.state).toBe("accepted");
      expect((yield* work.get({ work: item.id })).coordinator).toBe(
        id("kestrel"),
      );

      const closed = yield* coordinators
        .accept({ message: handover.id })
        .pipe(Effect.flip);

      expect(closed._tag).toBe("MessageClosed");
    }),
  );
});

test("an ask is answered by one reply, which never invites another", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const { wakes } = yield* recordSessions;

      const ask = yield* coordinators.send({
        kind: "ask",
        from: id("upkeep"),
        to: id("machines"),
        body: "Which disk?",
      });

      const answer = yield* coordinators.reply({
        message: ask.id,
        from: id("machines"),
        body: "The big one",
      });

      expect(answer.kind).toBe("reply");
      expect(answer.to).toBe(id("upkeep"));
      expect(answer.replyTo).toBe(ask.id);
      expect(answer.state).toBe("answered");

      const messages = yield* coordinators.messages({
        coordinator: id("upkeep"),
      });

      expect(messages.map((m) => m.id)).toEqual([answer.id, ask.id]);
      expect(messages.find((m) => m.id === ask.id)?.state).toBe("answered");
      expect((yield* Ref.get(wakes)).map((w) => w.reason)).toEqual([
        "ask",
        "reply",
      ]);

      expect((yield* Ref.get(wakes))[0]?.message).toBe(
        [
          `Ask ${ask.id} from upkeep: Which disk?`,
          "",
          `Answer it with coordinators.reply({ message: "${ask.id}", from: "machines", body }), not in this session's text, so upkeep receives it.`,
        ].join("\n"),
      );

      for (const message of [ask.id, answer.id]) {
        const error = yield* coordinators
          .reply({ message, from: id("upkeep"), body: "And another" })
          .pipe(Effect.flip);

        expect(error._tag).toBe("MessageClosed");
      }
    }),
  );
});

test("markRead clears unread, and an unknown message isn't found", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;

      const fyi = yield* coordinators.send({
        kind: "fyi",
        from: id("upkeep"),
        to: id("kestrel"),
        body: "Read me",
      });

      expect(
        yield* coordinators.messages({
          coordinator: id("kestrel"),
          unreadOnly: true,
        }),
      ).toHaveLength(1);

      yield* coordinators.markRead({ message: fyi.id });

      expect(
        yield* coordinators.messages({
          coordinator: id("kestrel"),
          unreadOnly: true,
        }),
      ).toHaveLength(0);

      const missing = yield* coordinators
        .markRead({ message: MessageId.make("msg_missing") })
        .pipe(Effect.flip);

      expect(missing._tag).toBe("MessageNotFound");

      const unknown = yield* coordinators
        .messages({ coordinator: id("nobody") })
        .pipe(Effect.flip);

      expect(unknown._tag).toBe("CoordinatorNotFound");
    }),
  );
});

test("a declined handover goes back, a second decline bounces to General, and General's decline holds one decision", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const work = yield* Work.Service;
      const { wakes } = yield* recordSessions;
      const item = yield* newWork("upkeep");

      const first = yield* coordinators.send({
        kind: "handover",
        from: id("upkeep"),
        to: id("kestrel"),
        work: item.id,
        body: "A task for you",
      });

      const declined = yield* coordinators.decline({
        message: first.id,
        by: id("kestrel"),
        reason: "Not cameras",
      });

      expect(declined.state).toBe("declined");
      expect(declined.declined).toEqual({
        by: id("kestrel"),
        reason: "Not cameras",
      });
      expect((yield* work.get({ work: item.id })).coordinator).toBe(
        id("upkeep"),
      );
      expect((yield* Ref.get(wakes)).map((w) => w.coordinator)).toEqual([
        id("kestrel"),
        id("upkeep"),
      ]);

      const again = yield* coordinators
        .decline({ message: first.id, by: id("kestrel"), reason: "Still no" })
        .pipe(Effect.flip);

      expect(again._tag).toBe("AlreadyDeclined");

      const resent = yield* coordinators.send({
        kind: "handover",
        from: id("upkeep"),
        to: id("groundwork"),
        work: item.id,
        body: "A task for you",
      });

      const bounced = yield* coordinators.decline({
        message: resent.id,
        by: id("groundwork"),
        reason: "Not the library",
      });

      expect(bounced.state).toBe("bounced");

      const forwarded = (yield* coordinators.messages({
        coordinator: id("general"),
      })).find((m) => m.kind === "handover");

      expect(forwarded?.from).toBe(id("upkeep"));
      expect(forwarded?.state).toBe("open");
      expect(forwarded?.body).toContain("Declined by kestrel: Not cameras");
      expect(forwarded?.body).toContain(
        "Declined by groundwork: Not the library",
      );
      expect(forwarded?.body).toContain("A task for you");

      yield* coordinators.decline({
        message: forwarded?.id ?? first.id,
        by: id("general"),
        reason: "Nobody should have it",
      });

      const decisions = yield* heldItems;

      expect(decisions).toHaveLength(1);
      expect(decisions[0]?.kind).toBe("decision");
      expect(decisions[0]?.coordinator).toBe(id("general"));
      expect(decisions[0]?.recommendation).toBe("upkeep");
      expect(decisions[0]?.choices.map((c) => c.id)).toEqual([
        ...builtInCoordinators,
        "keep",
      ]);

      const toGeneral = (yield* coordinators.messages({
        coordinator: id("general"),
      })).filter((m) => m.kind === "handover");

      expect(toGeneral).toHaveLength(1);
      expect(toGeneral[0]?.state).toBe("declined");
    }),
  );
});

test("an ask or an FYI can't be declined, and a handover without work bounces at once", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;

      const ask = yield* coordinators.send({
        kind: "ask",
        from: id("upkeep"),
        to: id("kestrel"),
        body: "A question",
      });

      const closed = yield* coordinators
        .decline({ message: ask.id, by: id("kestrel"), reason: "No" })
        .pipe(Effect.flip);

      expect(closed._tag).toBe("MessageClosed");

      const handover = yield* coordinators.send({
        kind: "handover",
        from: id("upkeep"),
        to: id("kestrel"),
        body: "No work attached",
      });

      const bounced = yield* coordinators.decline({
        message: handover.id,
        by: id("kestrel"),
        reason: "Not mine",
      });

      expect(bounced.state).toBe("bounced");
      expect(
        (yield* coordinators.messages({ coordinator: id("general") })).some(
          (m) => m.kind === "handover" && m.body.includes("Not mine"),
        ),
      ).toBe(true);
    }),
  );
});

test("retiring moves open work and open messages, and refuses the four cases", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const work = yield* Work.Service;

      const open = yield* newWork("kestrel");
      const done = yield* newWork("kestrel");

      yield* work.update({ work: done.id, patch: { state: "done" } });

      const message = yield* coordinators.send({
        kind: "fyi",
        from: id("upkeep"),
        to: id("kestrel"),
        body: "Heads up",
      });

      const retired = yield* coordinators.retire({
        coordinator: id("kestrel"),
        successor: id("upkeep"),
      });

      expect(retired.state).toBe("retired");
      expect(retired.successor).toBe(id("upkeep"));
      expect((yield* work.get({ work: open.id })).coordinator).toBe(
        id("upkeep"),
      );
      expect((yield* work.get({ work: done.id })).coordinator).toBe(
        id("kestrel"),
      );
      expect(
        (yield* coordinators.messages({ coordinator: id("upkeep") })).some(
          (m) => m.id === message.id && m.to === id("upkeep"),
        ),
      ).toBe(true);

      const to = yield* coordinators
        .send({
          kind: "fyi",
          from: id("upkeep"),
          to: id("kestrel"),
          body: "Too late",
        })
        .pipe(Effect.flip);

      expect(to._tag).toBe("CoordinatorRetired");
      expect(to).toMatchObject({ successor: id("upkeep") });

      const reason = (coordinator: string, successor: string) =>
        coordinators
          .retire({ coordinator: id(coordinator), successor: id(successor) })
          .pipe(
            Effect.flip,
            Effect.map((error) =>
              error instanceof CannotRetire ? error.reason : error._tag,
            ),
          );

      expect(yield* reason("general", "upkeep")).toBe("general");
      expect(yield* reason("machines", "machines")).toBe("own-successor");
      expect(yield* reason("kestrel", "upkeep")).toBe("already-retired");
      expect(yield* reason("machines", "kestrel")).toBe("successor-retired");
      expect(yield* reason("nobody", "upkeep")).toBe("CoordinatorNotFound");
      expect(yield* reason("machines", "nobody")).toBe("CoordinatorNotFound");
    }),
  );
});

test("a remit clash is refused and writes nothing; overlapping globs and retired remits don't clash", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;

      const before = yield* coordinators.list();

      const created = yield* coordinators
        .create({
          id: id("cameras"),
          name: "Cameras",
          description: "",
          remit: {
            ...emptyRemit,
            repos: [RepoSlug.make("timmo001/KESTREL")],
          },
        })
        .pipe(Effect.flip);

      expect(created._tag).toBe("RemitClash");
      expect(created).toMatchObject({
        coordinator: id("cameras"),
        other: id("kestrel"),
      });
      expect(yield* coordinators.list()).toEqual(before);

      yield* coordinators.update({
        coordinator: id("upkeep"),
        remit: { ...emptyRemit, machines: [MachineId.make("m1")] },
      });

      const updated = yield* coordinators
        .update({
          coordinator: id("machines"),
          remit: { ...emptyRemit, machines: [MachineId.make("m1")] },
        })
        .pipe(Effect.flip);

      expect(updated._tag).toBe("RemitClash");
      expect(updated).toMatchObject({
        other: id("upkeep"),
        entry: "m1",
      });

      yield* coordinators.create({
        id: id("overlap"),
        name: "Overlap",
        description: "",
        remit: { ...emptyRemit, ownerGlobs: ["home-assistant/c*"] },
      });

      yield* coordinators.retire({
        coordinator: id("overlap"),
        successor: id("general"),
      });

      yield* coordinators.create({
        id: id("again"),
        name: "Again",
        description: "",
        remit: { ...emptyRemit, ownerGlobs: ["home-assistant/c*"] },
      });

      const created2 = yield* coordinators.get({ coordinator: id("again") });

      expect(created2.state).toBe("active");

      const exists = yield* coordinators
        .create({
          id: id("again"),
          name: "Again",
          description: "",
          remit: emptyRemit,
        })
        .pipe(Effect.flip);

      expect(exists._tag).toBe("CoordinatorExists");
    }),
  );
});

test("a creation gets the next position, and an update replaces a remit whole", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;

      yield* coordinators.create({
        id: id("eighth"),
        name: "Eighth",
        description: "New",
        remit: { ...emptyRemit, topics: ["a"] },
      });

      const all = yield* coordinators.list();

      expect(all.at(-1)?.id).toBe(id("eighth"));

      const updated = yield* coordinators.update({
        coordinator: id("eighth"),
        remit: { ...emptyRemit, topics: ["b"] },
      });

      expect(updated.remit.topics).toEqual(["b"]);
      expect(updated.name).toBe("Eighth");
    }),
  );
});

test("a subscriber to changes sees every send once", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;

      const seen = yield* coordinators
        .changes()
        .pipe(Stream.take(3), Stream.runCollect, Effect.forkScoped);

      yield* Effect.yieldNow;

      const sent = yield* Effect.forEach(["one", "two", "three"], (body) =>
        coordinators.send({
          kind: "fyi",
          from: id("upkeep"),
          to: id("kestrel"),
          body,
        }),
      );

      const changes = yield* Fiber.join(seen);

      expect(
        changes.map((change) =>
          Predicate.isTagged(change, "Message") ? change.message.id : undefined,
        ),
      ).toEqual(sent.map((message) => message.id));
    }),
  );
});

test("the brief carries the remit's own work, others' work on its repositories, unread messages and the prompt", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const hooks = yield* CoordinatorHooks;
      const work = yield* Work.Service;

      yield* hooks.registerBrief((ask) =>
        Effect.succeed({
          ...noMore,
          state: `Saved by ${ask.coordinator.id}`,
          wiki: [WikiPath.make("repos/timmo001/kestrel")],
        }),
      );

      const mine = yield* newWork("kestrel");
      const finished = yield* newWork("kestrel");

      const theirs = yield* work.create({
        kind: "bug",
        title: "On Kestrel's repository",
        stages: ["build"],
        coordinator: id("machines"),
        repos: [RepoSlug.make("timmo001/kestrel")],
      });

      yield* work.update({ work: finished.id, patch: { state: "done" } });

      yield* coordinators.send({
        kind: "fyi",
        from: id("upkeep"),
        to: id("kestrel"),
        body: "Unread",
      });

      const brief = yield* coordinators.brief({ coordinator: id("kestrel") });

      expect(brief.coordinator.id).toBe(id("kestrel"));
      expect(brief.others.map((other) => other.id)).toEqual(
        builtInCoordinators.filter((name) => name !== "kestrel").map(id),
      );
      expect(brief.openWork.map((item) => item.id)).toEqual([mine.id]);
      expect(brief.openWork[0]).toMatchObject({
        title: mine.title,
        state: mine.state,
      });
      expect(brief.state).toBe("Saved by kestrel");
      expect(brief.othersOnRepos).toEqual([
        {
          work: theirs.id,
          coordinator: id("machines"),
          repo: RepoSlug.make("timmo001/kestrel"),
        },
      ]);
      expect(brief.unreadMessages.map((m) => m.body)).toEqual(["Unread"]);
      expect(brief.wiki).toEqual([WikiPath.make("repos/timmo001/kestrel")]);
      expect(brief.text).toContain("## State page\nSaved by kestrel");
      expect(brief.text).toContain(`- ${mine.id} [`);
      expect(brief.prompt).toContain("# Coordinator");
      expect(brief.prompt).not.toContain("Upkeep changes; it doesn't add.");

      const upkeep = yield* coordinators.brief({ coordinator: id("upkeep") });

      expect(upkeep.prompt).toContain("Upkeep changes; it doesn't add.");
    }),
  );
});

test("a brief lists the most pressing held items first, up to ten", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const held = yield* Held.Service;

      const hold = (
        kind: "failure" | "permission" | "asks-you" | "review" | "output",
        title: string,
        urgent = false,
      ) =>
        // Items made in the same millisecond tie, and ids break the tie at
        // random, so each gets a millisecond of its own
        held
          .hold({
            kind,
            coordinator: id("kestrel"),
            title,
            summary: "",
            choices: [],
            about: {},
            ...(urgent && { urgent }),
          })
          .pipe(Effect.tap(() => Effect.sleep("2 millis")));

      yield* hold("output", "Output");
      yield* hold("review", "Review");
      yield* hold("asks-you", "Asks you");
      yield* hold("permission", "Permission");
      yield* hold("failure", "Failure");
      yield* hold("output", "Urgent output", true);

      for (let n = 0; n < 8; n++) yield* hold("output", `Output ${n}`);

      const brief = yield* coordinators.brief({ coordinator: id("kestrel") });

      expect(brief.held).toHaveLength(10);
      expect(brief.heldMore).toBe(4);
      expect(brief.held.slice(0, 5).map((item) => item.title)).toEqual([
        "Urgent output",
        "Failure",
        "Permission",
        "Asks you",
        "Output 7",
      ]);
    }),
  );
});

test("a fresh session without Sessions fails NoRunner; with it, it starts from the saved state page and the handover text, attaches, and records the checkpoint", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const hooks = yield* CoordinatorHooks;

      const failed = yield* coordinators
        .freshSession({ coordinator: id("kestrel"), reason: "by-hand" })
        .pipe(Effect.flip);

      expect(failed._tag).toBe("NoRunner");
      expect(
        yield* coordinators.messages({ coordinator: id("kestrel") }),
      ).toEqual([]);

      const { started, settled } = yield* recordSessions;

      yield* hooks.registerState((coordinator) =>
        Effect.succeed(
          coordinator === id("kestrel")
            ? "## Open work\n\nNothing."
            : undefined,
        ),
      );

      yield* coordinators.attachSession({
        coordinator: id("kestrel"),
        session: SessionId.make("old"),
      });

      yield* coordinators.checkpoint({
        coordinator: id("kestrel"),
        reason: "by-hand",
      });

      const session = yield* coordinators.freshSession({
        coordinator: id("kestrel"),
        handover: "Mind the branch",
        reason: "age",
      });

      expect(session.replaces).toBe(SessionId.make("old"));
      expect((yield* Ref.get(started))[0]).toEqual({
        coordinator: id("kestrel"),
        handover: `Your saved state, coordinators/kestrel/state:\n\n## Open work\n\nNothing.\n\n---\n\nMind the branch`,
        reason: "age",
        replaces: SessionId.make("old"),
        commit: expect.anything(),
      });
      expect(yield* Ref.get(settled)).toEqual([
        { replaced: SessionId.make("old"), successor: session.id },
      ]);

      const after = yield* coordinators.get({ coordinator: id("kestrel") });

      expect(after.session).toBe(session.id);
      expect(after.checkpoint?.pending).toBeUndefined();
      expect(after.checkpoint?.lastAt).toBeDefined();

      const briefed = yield* coordinators.brief({ coordinator: id("kestrel") });

      expect(briefed.lastCheckpointAt).toEqual(after.checkpoint?.lastAt);

      const bare = yield* coordinators.freshSession({
        coordinator: id("upkeep"),
        reason: "by-hand",
      });

      expect((yield* Ref.get(started))[1]?.handover).toBe(
        "No state page was saved: carry on from your brief.",
      );
      expect(bare.owner.coordinator).toBe(id("upkeep"));

      yield* coordinators.retire({
        coordinator: id("kestrel"),
        successor: id("upkeep"),
      });

      const retired = yield* coordinators
        .freshSession({
          coordinator: id("kestrel"),
          handover: "Too late",
          reason: "by-hand",
        })
        .pipe(Effect.flip);

      expect(retired._tag).toBe("CoordinatorRetired");
    }),
  );
});

test("a checkpoint wakes the coordinator once with the closure prompt, a repeat changes nothing, and with no one to wake it's dropped as NoRunner", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const hooks = yield* CoordinatorHooks;

      const unwoken = yield* coordinators
        .checkpoint({ coordinator: id("kestrel"), reason: "by-hand" })
        .pipe(Effect.flip);

      expect(unwoken._tag).toBe("NoRunner");
      expect(
        (yield* coordinators.get({ coordinator: id("kestrel") })).checkpoint
          ?.pending,
      ).toBeUndefined();

      const { wakes } = yield* recordSessions;

      const first = yield* coordinators.checkpoint({
        coordinator: id("kestrel"),
        reason: "work-done",
      });

      const again = yield* coordinators.checkpoint({
        coordinator: id("kestrel"),
        reason: "by-hand",
      });

      expect(first.checkpoint?.pending?.reason).toBe("work-done");
      expect(again.checkpoint?.pending?.reason).toBe("work-done");

      const sent = yield* Ref.get(wakes);

      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        coordinator: id("kestrel"),
        reason: "check",
      });
      expect(sent[0]?.message).toContain("wiki.saveState");
      expect(sent[0]?.message).toContain("coordinators.freshSession");
      expect(sent[0]?.message).toContain('reply "not now"');
      expect(yield* hooks.wikiState(id("kestrel"))).toBeUndefined();

      yield* coordinators.retire({
        coordinator: id("kestrel"),
        successor: id("upkeep"),
      });

      const retired = yield* coordinators
        .checkpoint({ coordinator: id("kestrel"), reason: "age" })
        .pipe(Effect.flip);

      expect(retired._tag).toBe("CoordinatorRetired");
    }),
  );
});

test("waking before Sessions registers logs a warning and succeeds", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const log = yield* Log.Service;

      yield* coordinators.send({
        kind: "ask",
        from: id("upkeep"),
        to: id("kestrel"),
        body: "Anyone there?",
      });

      expect(
        (yield* log.read({ limit: 200 })).entries.some(
          (entry) =>
            entry.level === "warn" &&
            entry.text === "Couldn't wake kestrel: sessions aren't running",
        ),
      ).toBe(true);
    }),
  );
});

test("every message is also a notable talk row", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const log = yield* Log.Service;
      const item = yield* newWork("upkeep");

      const message = yield* coordinators.send({
        kind: "handover",
        from: id("upkeep"),
        to: id("groundwork"),
        work: item.id,
        body: "Fix the library",
      });

      const entry = (yield* log.read({ limit: 200 })).entries.find(
        (row) => row.message === message.id,
      );

      expect(entry).toMatchObject({
        kind: "talk",
        notable: true,
        work: item.id,
        text: `Upkeep handed over ${item.id} to Groundwork: Fix the library`,
      });
    }),
  );
});

test("a handover re-sent while General's bounced one is still open stays in the chain, so the next decline bounces", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const item = yield* newWork("upkeep");

      const send = (to: string) =>
        coordinators.send({
          kind: "handover",
          from: id("upkeep"),
          to: id(to),
          work: item.id,
          body: "A task for you",
        });

      const decline = (message: MessageId, by: string) =>
        coordinators.decline({ message, by: id(by), reason: `${by} says no` });

      const first = yield* send("kestrel");

      expect((yield* decline(first.id, "kestrel")).state).toBe("declined");

      const second = yield* send("groundwork");

      expect((yield* decline(second.id, "groundwork")).state).toBe("bounced");

      const forwarded = (yield* coordinators.messages({
        coordinator: id("general"),
      })).find((m) => m.kind === "handover");

      expect(forwarded?.state).toBe("open");

      const third = yield* send("machines");

      expect((yield* decline(third.id, "machines")).state).toBe("bounced");

      const toGeneral = (yield* coordinators.messages({
        coordinator: id("general"),
      })).filter((m) => m.kind === "handover");

      expect(toGeneral).toHaveLength(2);
    }),
  );
});

test("only an accepted handover starts a new chain", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const item = yield* newWork("upkeep");

      const first = yield* coordinators.send({
        kind: "handover",
        from: id("upkeep"),
        to: id("kestrel"),
        work: item.id,
        body: "Take it",
      });

      yield* coordinators.accept({ message: first.id });

      const second = yield* coordinators.send({
        kind: "handover",
        from: id("upkeep"),
        to: id("kestrel"),
        work: item.id,
        body: "Take it again",
      });

      const declined = yield* coordinators.decline({
        message: second.id,
        by: id("kestrel"),
        reason: "No",
      });

      expect(declined.state).toBe("declined");
    }),
  );
});

test("General's decision shows each earlier decline reason once", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const item = yield* newWork("upkeep");

      const first = yield* coordinators.send({
        kind: "handover",
        from: id("upkeep"),
        to: id("kestrel"),
        work: item.id,
        body: "A task for you",
      });

      yield* coordinators.decline({
        message: first.id,
        by: id("kestrel"),
        reason: "Not cameras",
      });

      const second = yield* coordinators.send({
        kind: "handover",
        from: id("upkeep"),
        to: id("groundwork"),
        work: item.id,
        body: "A task for you",
      });

      yield* coordinators.decline({
        message: second.id,
        by: id("groundwork"),
        reason: "Not the library",
      });

      const forwarded = (yield* coordinators.messages({
        coordinator: id("general"),
      })).find((m) => m.kind === "handover");

      yield* coordinators.decline({
        message: forwarded?.id ?? first.id,
        by: id("general"),
        reason: "Nobody",
      });

      const summary = (yield* heldItems)[0]?.summary ?? "";

      expect(summary.split("Declined by kestrel: Not cameras")).toHaveLength(2);
      expect(
        summary.split("Declined by groundwork: Not the library"),
      ).toHaveLength(2);
      expect(summary.split("Declined by general: Nobody")).toHaveLength(2);
    }),
  );
});

test("a retired coordinator is never routed to, by name or by remit", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;

      yield* coordinators.retire({
        coordinator: id("kestrel"),
        successor: id("upkeep"),
      });

      expect(yield* coordinators.route({ coordinator: id("kestrel") })).toEqual(
        { coordinator: id("general"), by: "general" },
      );
      expect(
        yield* coordinators.route({ repo: RepoSlug.make("timmo001/kestrel") }),
      ).toEqual({ coordinator: id("general"), by: "general" });
    }),
  );
});

test("a refused retire moves no work and no messages", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const work = yield* Work.Service;

      yield* coordinators.retire({
        coordinator: id("kestrel"),
        successor: id("upkeep"),
      });

      const owned = yield* newWork("machines");
      const heldByGeneral = yield* newWork("general");

      const message = yield* coordinators.send({
        kind: "fyi",
        from: id("upkeep"),
        to: id("machines"),
        body: "Stay",
      });

      const refused = [
        yield* coordinators
          .retire({ coordinator: id("machines"), successor: id("kestrel") })
          .pipe(Effect.flip),
        yield* coordinators
          .retire({ coordinator: id("machines"), successor: id("machines") })
          .pipe(Effect.flip),
        yield* coordinators
          .retire({ coordinator: id("general"), successor: id("upkeep") })
          .pipe(Effect.flip),
      ];

      expect(refused.map((error) => error._tag)).toEqual([
        "CannotRetire",
        "CannotRetire",
        "CannotRetire",
      ]);
      expect((yield* work.get({ work: owned.id })).coordinator).toBe(
        id("machines"),
      );
      expect((yield* work.get({ work: heldByGeneral.id })).coordinator).toBe(
        id("general"),
      );
      expect(
        (yield* coordinators.messages({ coordinator: id("machines") })).some(
          (m) => m.id === message.id,
        ),
      ).toBe(true);
      expect(
        (yield* coordinators.get({ coordinator: id("machines") })).state,
      ).toBe("active");
    }),
  );
});

test("a reply to a handover or an FYI leaves it open", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const item = yield* newWork("upkeep");

      const handover = yield* coordinators.send({
        kind: "handover",
        from: id("upkeep"),
        to: id("kestrel"),
        work: item.id,
        body: "Take it",
      });

      const fyi = yield* coordinators.send({
        kind: "fyi",
        from: id("upkeep"),
        to: id("kestrel"),
        body: "Note",
      });

      for (const original of [handover, fyi]) {
        const answer = yield* coordinators.reply({
          message: original.id,
          from: id("kestrel"),
          body: "Noted",
        });

        expect(answer.replyTo).toBe(original.id);
        expect(answer.state).toBe("answered");
      }

      const sent = yield* coordinators.messages({ coordinator: id("kestrel") });

      expect(sent.find((m) => m.id === handover.id)?.state).toBe("open");
      expect(sent.find((m) => m.id === fyi.id)?.state).toBe("open");
    }),
  );
});

test("accepting an ask or an FYI closes it without moving any work", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const work = yield* Work.Service;
      const item = yield* newWork("upkeep");

      const ask = yield* coordinators.send({
        kind: "ask",
        from: id("upkeep"),
        to: id("kestrel"),
        work: item.id,
        body: "Question",
      });

      const fyi = yield* coordinators.send({
        kind: "fyi",
        from: id("upkeep"),
        to: id("kestrel"),
        body: "Note",
      });

      expect((yield* coordinators.accept({ message: ask.id })).state).toBe(
        "accepted",
      );
      expect((yield* coordinators.accept({ message: fyi.id })).state).toBe(
        "accepted",
      );
      expect((yield* work.get({ work: item.id })).coordinator).toBe(
        id("upkeep"),
      );
    }),
  );
});

const sessionOn = (
  coordinator: string,
  machine: string,
  session: string,
  extra: Partial<Session> = {},
): Session => ({
  id: SessionId.make(session),
  title: session,
  role: "builder",
  owner: { coordinator: id(coordinator) },
  why: "a test",
  profile: Profile.make("github-copilot/claude-opus-5.5#high"),
  machine: MachineId.make(machine),
  runner: "headless",
  directory: "/tmp",
  state: "running",
  startedAt: DateTime.makeUnsafe(0),
  ...extra,
});

test("a worker's token sends an FYI or an ask for the session it names, to that session's own coordinator, and nothing else", async () => {
  const sessions: Array<Session> = [
    sessionOn("kestrel", "station", "ses_kestrel"),
    sessionOn("machines", "station", "ses_machines"),
    sessionOn("machines", "laptop", "ses_laptop"),
    sessionOn("upkeep", "station", "ses_gone", { state: "ended" }),
    sessionOn("general", "station", "ses_orphan", {
      owner: { coordinator: id("general"), flagged: "unowned" },
    }),
  ];

  const list: Pick<SessionsInterface, "get" | "ownerOf"> = {
    get: ({ session }) => {
      const found = sessions.find((each) => each.id === session);

      return found === undefined
        ? Effect.fail(new SessionNotFound({ session }))
        : Effect.succeed(found);
    },
    ownerOf: ({ session }) => {
      const found = sessions.find((each) => each.id === session);

      return found === undefined
        ? Effect.fail(new SessionNotFound({ session }))
        : Effect.succeed(found.owner);
    },
  };

  const worker = (machine: string): Caller => ({
    token: "tok",
    scope: "worker",
    machine: MachineId.make(machine),
  });

  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;

      const attempt = (
        caller: Caller,
        kind: "fyi" | "ask" | "handover",
        from: string,
        to: string,
        session?: string,
      ) =>
        Effect.gen(function* () {
          const input = {
            kind,
            from: id(from),
            to: id(to),
            body: "Hello",
            ...(session !== undefined && { session: SessionId.make(session) }),
          };

          yield* guardSend(caller, input, list);
          yield* coordinators.send(input);

          return "sent" as const;
        }).pipe(
          Effect.catchTag("Unauthorized", () =>
            Effect.succeed("refused" as const),
          ),
        );

      const station = worker("station");

      // Its own coordinator, through its own session: an FYI and an ask both arrive
      expect(
        yield* attempt(station, "fyi", "kestrel", "kestrel", "ses_kestrel"),
      ).toBe("sent");
      expect(
        yield* attempt(station, "ask", "kestrel", "kestrel", "ses_kestrel"),
      ).toBe("sent");

      // Another session of the machine is its own coordinator's, not kestrel's
      expect(
        yield* attempt(station, "fyi", "machines", "machines", "ses_machines"),
      ).toBe("sent");
      expect(
        yield* attempt(station, "fyi", "kestrel", "kestrel", "ses_machines"),
      ).toBe("refused");
      expect(
        yield* attempt(station, "fyi", "machines", "machines", "ses_kestrel"),
      ).toBe("refused");

      // Between two coordinators, whatever the session
      expect(
        yield* attempt(station, "fyi", "kestrel", "machines", "ses_kestrel"),
      ).toBe("refused");
      expect(
        yield* attempt(station, "ask", "machines", "kestrel", "ses_kestrel"),
      ).toBe("refused");

      // A handover, even to its own coordinator
      expect(
        yield* attempt(
          station,
          "handover",
          "kestrel",
          "kestrel",
          "ses_kestrel",
        ),
      ).toBe("refused");

      // No session, one the server doesn't have, one that ended, and one on another machine
      expect(yield* attempt(station, "fyi", "kestrel", "kestrel")).toBe(
        "refused",
      );
      expect(
        yield* attempt(station, "fyi", "kestrel", "kestrel", "ses_nowhere"),
      ).toBe("refused");
      expect(
        yield* attempt(station, "fyi", "upkeep", "upkeep", "ses_gone"),
      ).toBe("refused");
      expect(
        yield* attempt(station, "fyi", "machines", "machines", "ses_laptop"),
      ).toBe("refused");
      expect(
        yield* attempt(
          worker("laptop"),
          "fyi",
          "kestrel",
          "kestrel",
          "ses_kestrel",
        ),
      ).toBe("refused");

      // A session nothing owned is General's, and tells General only
      expect(
        yield* attempt(station, "fyi", "general", "general", "ses_orphan"),
      ).toBe("sent");
      expect(
        yield* attempt(station, "fyi", "kestrel", "kestrel", "ses_orphan"),
      ).toBe("refused");

      // Only the four that were allowed were ever stored
      expect(
        (yield* Effect.forEach(
          ["kestrel", "machines", "upkeep", "general"],
          (each) => coordinators.messages({ coordinator: id(each) }),
        )).flat(),
      ).toHaveLength(4);

      // The plugin's, the CLI's and the dashboard's tokens are asked nothing more
      for (const scope of ["plugin", "cli", "dashboard"] as const)
        expect(
          yield* guardSend(
            { token: "tok", scope },
            {
              kind: "handover",
              from: id("upkeep"),
              to: id("kestrel"),
              body: "Hello",
            },
            list,
          ).pipe(Effect.as("through")),
        ).toBe("through");
    }),
  );
});

test("status tiles are replaced whole by the call that sets them, read by the one that doesn't, and shown in the brief; the server's tiles lead and win a label", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const hooks = yield* CoordinatorHooks;

      expect(
        yield* coordinators.status({ coordinator: id("kestrel") }),
      ).toEqual([]);

      const set = yield* coordinators.status({
        coordinator: id("kestrel"),
        tiles: [
          { label: "Cameras", value: "4 of 4 online", state: "ok", ttl: 600 },
          { label: "Storage", value: "91% full", state: "warn" },
        ],
      });

      expect(
        set.map((tile) => [tile.label, tile.state, tile.ttl, tile.by]),
      ).toEqual([
        ["Cameras", "ok", 600, "coordinator"],
        ["Storage", "warn", 14400, "coordinator"],
      ]);

      const replaced = yield* coordinators.status({
        coordinator: id("kestrel"),
        tiles: [{ label: "Storage", value: "60% full", state: "ok" }],
      });

      expect(replaced.map((tile) => tile.value)).toEqual(["60% full"]);
      expect(
        (yield* coordinators.status({ coordinator: id("kestrel") })).map(
          (tile) => tile.label,
        ),
      ).toEqual(["Storage"]);

      expect(
        (yield* coordinators.brief({ coordinator: id("kestrel") })).text,
      ).toContain("Storage: 60% full [ok]");

      yield* hooks.registerTiles(() =>
        Effect.succeed([
          {
            label: "Storage",
            value: "from the server",
            state: "off" as const,
            ttl: 300,
            setAt: DateTime.makeUnsafe("2026-12-18T14:00:00.000Z"),
            by: "server" as const,
          },
        ]),
      );

      expect(
        (yield* coordinators.status({ coordinator: id("kestrel") })).map(
          (tile) => tile.value,
        ),
      ).toEqual(["from the server"]);

      const unknown = yield* coordinators
        .status({ coordinator: id("nobody") })
        .pipe(Effect.flip);

      expect(unknown._tag).toBe("CoordinatorNotFound");
    }),
  );
});

test("a note past its ttl is gone, and what's marked running reaches the server's rows until its own passes", async () => {
  await run(
    Effect.gen(function* () {
      const coordinators = yield* Service;
      const hooks = yield* CoordinatorHooks;
      let marked: ReadonlyArray<string> = [];

      yield* hooks.registerTiles((_, running) =>
        Effect.sync(() => {
          marked = running.map((tile) => tile.label);

          return [];
        }),
      );

      const labels = coordinators
        .status({ coordinator: id("kestrel") })
        .pipe(Effect.map((tiles) => tiles.map((tile) => tile.label)));

      yield* coordinators.status({
        coordinator: id("kestrel"),
        tiles: [
          { label: "Deploy", value: "held", state: "warn", ttl: 60 },
          { label: "Sweep", value: "going", state: "ok", kind: "running" },
        ],
      });

      expect(marked).toEqual(["Sweep"]);

      const sql = yield* SqlClient.SqlClient;

      const stored = sql<{
        readonly tiles: string;
      }>`SELECT tiles FROM coordinator_tiles WHERE coordinator = 'kestrel'`;

      yield* TestClock.adjust("2 minutes");

      expect(yield* labels).toEqual(["Sweep"]);
      expect((yield* stored)[0]?.tiles).not.toContain("Deploy");

      yield* TestClock.adjust("4 hours");

      expect(yield* labels).toEqual([]);
      expect(yield* stored).toEqual([]);
      expect(marked).toEqual([]);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
