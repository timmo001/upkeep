/**
 * Assist's guarantees on the server: one run per URL at a time, a newer draft
 * replacing a waiting one, and a draft posted as the bot only once you
 * approve it, only once however often the answer is read, and only when its
 * issue hasn't changed since or you've said to post it anyway.
 */
import { BunServices } from "@effect/platform-bun";
import { Api, type Domain } from "@upkeep/api";
import { expect, test } from "bun:test";
import { Effect, Ref } from "effect";
import { Bot } from "./Bot";
import { answerAssist, postOnArrival } from "./Server";
import { Store } from "./Store";

const url = "https://github.com/timmo001/a/issues/1";

const run = <A, E>(effect: Effect.Effect<A, E, Store>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(Store.layerFile(":memory:")),
      Effect.provide(BunServices.layer),
    ),
  );

const draft = (
  body: string,
  at = url,
  head: string | null = null,
  run = "run-1",
): Api.AssistDraftInput => ({
  url: at,
  ask: "Why does it fail?",
  body,
  model: "Sonnet",
  checked: "Read the logs",
  head,
  run,
  media: [],
});

/**
 * A bot that counts what it posts and deletes, failing to post when `fails`
 * is set, finding `changed` on the issue since the draft, and allowed to
 * post straight away when `now` is set.
 */
const counting = (
  fails = false,
  changed: ReadonlyArray<string> = [],
  now = false,
) =>
  Effect.gen(function* () {
    const posted = yield* Ref.make<ReadonlyArray<string>>([]);
    const removed = yield* Ref.make<ReadonlyArray<string>>([]);

    const bot = Bot.of({
      enabled: true,
      changes: () => Effect.succeed(changed),
      mayPostNow: () => Effect.succeed(now),
      remove: (held: Domain.AssistDraft) =>
        Ref.update(removed, (all) => [...all, held.id]),
      shepherd: () => Effect.succeed("https://github.com/me/app/pull/1"),
      post: (held: Domain.AssistDraft) =>
        fails
          ? Effect.fail(
              new Api.AssistPostError({
                id: held.id,
                reason: "GitHub said no",
              }),
            )
          : Ref.update(posted, (all) => [...all, held.id]).pipe(
              Effect.as(`${held.url}#issuecomment-1`),
            ),
    });

    return { bot, posted, removed };
  });

/** Queue and claim an assist run, so a draft's `run` names a real one. */
const assistRun = (at: string, hold: boolean) =>
  Effect.gen(function* () {
    const store = yield* Store;

    const queued = yield* store.queueAssist({
      kind: "assist",
      url: at,
      ask: "Why?",
      ...(hold && { hold }),
    });

    return queued.id;
  });

test("a draft the rule allows is posted on arrival, unless its run said hold or the rule says no", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const allowed = yield* counting(false, [], true);
      const refused = yield* counting(false, [], false);

      const heldUrl = "https://github.com/timmo001/a/issues/3";
      const free = yield* assistRun(url, false);

      yield* store.putAssistDraft(
        "now",
        "desktop",
        draft("Hello", url, null, free),
      );
      yield* postOnArrival(store, allowed.bot, "now");

      expect((yield* store.assistDraft("now")).state).toBe("posted");

      const held = yield* assistRun(heldUrl, true);

      yield* store.putAssistDraft(
        "held",
        "desktop",
        draft("Hello", heldUrl, null, held),
      );
      yield* postOnArrival(store, allowed.bot, "held");

      expect((yield* store.assistDraft("held")).state).toBe("waiting");

      yield* store.putAssistDraft(
        "other",
        "desktop",
        draft("Hello", "https://github.com/timmo001/a/issues/2"),
      );
      yield* postOnArrival(store, refused.bot, "other");

      expect((yield* store.assistDraft("other")).state).toBe("waiting");
      expect(yield* Ref.get(allowed.posted)).toEqual(["now"]);
    }),
  ));

test("a post on arrival that fails leaves the draft waiting for you, with why", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const { bot } = yield* counting(true, [], true);

      yield* store.putAssistDraft("one", "desktop", draft("Hello"));
      yield* postOnArrival(store, bot, "one");

      const held = yield* store.assistDraft("one");

      expect(held.state).toBe("waiting");
      expect(held.note).toBe("Couldn't post it straight away: GitHub said no");
    }),
  ));

test("Delete it removes a posted comment once, and the draft ends dropped", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const { bot, removed } = yield* counting(false, [], true);

      yield* store.putAssistDraft("one", "desktop", draft("Hello"));
      yield* postOnArrival(store, bot, "one");
      yield* answerAssist(store, bot, "one", { answer: "delete" });
      yield* answerAssist(store, bot, "one", { answer: "delete" });

      const deleted = yield* store.assistDraft("one");

      expect(deleted.state).toBe("dropped");
      expect(deleted.note).toBe("You deleted it after it was posted");
      expect(yield* Ref.get(removed)).toEqual(["one"]);
    }),
  ));

test("an assist already queued or running for a URL is returned, and a finished one doesn't block", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const command = { kind: "assist", url, ask: "Why?" } as const;

      const first = yield* store.queueAssist(command);

      // The same URL, however it's cased
      const again = yield* store.queueAssist({
        ...command,
        url: "https://github.com/Timmo001/A/issues/1",
      });

      const other = yield* store.queueAssist({
        ...command,
        url: "https://github.com/timmo001/a/issues/2",
      });

      expect(again.id).toBe(first.id);
      expect(other.id).not.toBe(first.id);

      yield* store.claim(["assist"], "desktop");

      const running = yield* store.queueAssist(command);

      expect(running.id).toBe(first.id);

      yield* store.finish(first.id, "desktop", "succeeded", null);

      const next = yield* store.queueAssist(command);

      expect(next.id).not.toBe(first.id);
    }),
  ));

test("a pull request's draft keeps the commit it checked, for the re-check before posting", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.putAssistDraft(
        "pr",
        "desktop",
        draft("Hello", "https://github.com/timmo001/a/pull/3", "abc1234"),
      );
      yield* store.putAssistDraft("issue", "desktop", draft("Hello"));

      expect((yield* store.assistDraft("pr")).head).toBe("abc1234");
      expect((yield* store.assistDraft("issue")).head).toBeNull();
    }),
  ));

test("a newer draft for a URL drops the one still waiting there", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.putAssistDraft("old", "desktop", draft("First"));
      yield* store.putAssistDraft("new", "desktop", draft("Second"));

      expect((yield* store.assistDraft("old")).state).toBe("dropped");
      expect((yield* store.assistDraft("new")).state).toBe("waiting");
      expect(
        (yield* store.waitingAssistDrafts("desktop")).map(({ id }) => id),
      ).toEqual(["new"]);
    }),
  ));

test("approving posts a draft once, however often the answer is read", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const { bot, posted } = yield* counting();

      yield* store.putAssistDraft("one", "desktop", draft("Hello"));

      const answered = yield* answerAssist(store, bot, "one", {
        answer: "approve",
      });

      yield* answerAssist(store, bot, "one", { answer: "approve" });

      expect(answered.draft.state).toBe("posted");
      expect(answered.draft.comment).toBe(`${url}#issuecomment-1`);
      expect(yield* Ref.get(posted)).toEqual(["one"]);
    }),
  ));

test("an approved draft whose issue changed waits to ask again, until it's posted anyway", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const { bot, posted } = yield* counting(false, ["the issue was closed"]);

      yield* store.putAssistDraft("one", "desktop", draft("Hello"));

      const asked = yield* answerAssist(store, bot, "one", {
        answer: "approve",
      });

      expect(asked.changed).toEqual(["the issue was closed"]);
      expect((yield* store.assistDraft("one")).state).toBe("waiting");
      expect(yield* Ref.get(posted)).toEqual([]);

      const anyway = yield* answerAssist(store, bot, "one", {
        answer: "approve",
        anyway: true,
      });

      expect(anyway.draft.state).toBe("posted");
      expect(yield* Ref.get(posted)).toEqual(["one"]);
    }),
  ));

test("a dropped or revised draft is never posted", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const { bot, posted } = yield* counting();

      yield* store.putAssistDraft("dropped", "desktop", draft("Hello"));
      yield* answerAssist(store, bot, "dropped", { answer: "drop" });
      yield* answerAssist(store, bot, "dropped", { answer: "approve" });

      yield* store.putAssistDraft(
        "revised",
        "desktop",
        draft("Hello", "https://github.com/timmo001/a/pull/3"),
      );

      const revised = yield* answerAssist(store, bot, "revised", {
        answer: "revise",
        note: "Shorter",
      });

      yield* answerAssist(store, bot, "revised", { answer: "approve" });

      expect((yield* store.assistDraft("dropped")).state).toBe("dropped");
      expect(revised.draft.state).toBe("revised");
      expect(revised.run).not.toBeNull();
      expect(yield* Ref.get(posted)).toEqual([]);
    }),
  ));

test("a post that fails leaves the draft failed with why", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const { bot } = yield* counting(true);

      yield* store.putAssistDraft("one", "desktop", draft("Hello"));

      const failed = yield* answerAssist(store, bot, "one", {
        answer: "approve",
      }).pipe(Effect.flip);

      expect(failed._tag).toBe("AssistPostError");

      const held = yield* store.assistDraft("one");

      expect(held.state).toBe("failed");
      expect(held.note).toBe("GitHub said no");
    }),
  ));

test("without the bot's token, approving fails and says to set it", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const bot = yield* Effect.gen(function* () {
        return yield* Bot;
      }).pipe(Effect.provide(Bot.none));

      yield* store.putAssistDraft("one", "desktop", draft("Hello"));
      yield* answerAssist(store, bot, "one", { answer: "approve" }).pipe(
        Effect.ignore,
      );

      expect((yield* store.assistDraft("one")).note).toBe(
        "set UPKEEP_BOT_TOKEN to post drafts",
      );
    }),
  ));
