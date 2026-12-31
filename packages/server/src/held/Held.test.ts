/**
 * Held over its real tables in an in-memory store: permission choices, the
 * answer rules and the first answer standing, supersede chains, keys,
 * ordering, withdrawing and sending, and the Inbox message. Log and Work are
 * the real layers over the same store; `entries` keeps the rows Held
 * appended, in order.
 */
import { expect, test } from "bun:test";
import {
  AlreadyAnswered,
  HeldClosed,
  HeldNotFound,
  InvalidAnswer,
  maxPatchBytes,
} from "@upkeep/api/held/Schema";
import type { NewHeld } from "@upkeep/api/held/Schema";
import { Service } from "@upkeep/api/held/Service";
import {
  CoordinatorId,
  HeldId,
  InboxMessageId,
  InboxThreadId,
  RepoSlug,
  WorkId,
} from "@upkeep/api/ids";
import type { NewEntry } from "@upkeep/api/log/Schema";
import { DateTime, Effect, type Scope, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { harness, Pieces, workThread } from "./testing.ts";

const coordinator = Schema.decodeUnknownSync(CoordinatorId);
const repoSlug = Schema.decodeUnknownSync(RepoSlug);
const heldId = Schema.decodeUnknownSync(HeldId);
const workId = Schema.decodeUnknownSync(WorkId);
const thread = Schema.decodeUnknownSync(InboxThreadId);
const message = Schema.decodeUnknownSync(InboxMessageId);

const run = <A, E>(
  body: (
    entries: Array<NewEntry>,
  ) => Effect.Effect<A, E, Service | Pieces | Scope.Scope>,
) => {
  const entries: Array<NewEntry> = [];

  return Effect.runPromise(
    Effect.scoped(body(entries)).pipe(
      Effect.provide(harness(entries)),
      Effect.provide(TestClock.layer()),
    ),
  );
};

const decision = (title: string, extra: Partial<NewHeld> = {}): NewHeld => ({
  kind: "decision",
  coordinator: coordinator("general"),
  title,
  summary: `Summary of ${title}`,
  recommendation: "yes",
  choices: [
    { id: "yes", label: "Yes", detail: "Do it" },
    { id: "no", label: "No" },
  ],
  about: {},
  ...extra,
});

test("a permission with no record of its request gets once and deny, recommending allow once", async () => {
  const held = await run(() =>
    Effect.gen(function* () {
      const service = yield* Service;

      return yield* service.hold({
        kind: "permission",
        coordinator: coordinator("general"),
        title: "Run bun",
        summary: "A worker wants to run bun",
        choices: [],
        about: {},
      });
    }),
  );

  expect(held.choices.map((choice) => choice.label)).toEqual([
    "Allow once",
    "Deny",
  ]);
  expect(held.recommendation).toBe("allow-once");
  expect(held.state).toBe("open");
  expect(held.urgent).toBe(false);
});

test("the area follows the coordinator unless given", async () => {
  const areas = await run(() =>
    Effect.gen(function* () {
      const service = yield* Service;

      const home = yield* service.hold(
        decision("Home", { coordinator: coordinator("home-assistant") }),
      );

      const other = yield* service.hold(decision("Other"));

      const given = yield* service.hold(
        decision("Given", {
          coordinator: coordinator("home-assistant"),
          area: "personal",
        }),
      );

      return [home.area, other.area, given.area];
    }),
  );

  expect(areas).toEqual(["work", "personal", "personal"]);
});

test("a decision without a recommendation is held as given, with a warning row", async () => {
  const { held, entries } = await run((entries) =>
    Effect.gen(function* () {
      const service = yield* Service;
      const { recommendation: _recommendation, ...bare } = decision("Bare");

      return { held: yield* service.hold(bare), entries };
    }),
  );

  expect(held.recommendation).toBeUndefined();
  expect(entries.filter((entry) => entry.level === "warn")).toHaveLength(1);
  expect(entries.find((entry) => entry.level === "warn")?.text).toContain(
    "Bare",
  );
  expect(entries.some((entry) => entry.text === "Held for you: Bare")).toBe(
    true,
  );
});

test("holding writes a notable row, of kind work when it is about work", async () => {
  const entries = await run((entries) =>
    Effect.gen(function* () {
      const service = yield* Service;
      const { threaded } = yield* Pieces;

      yield* service.hold(decision("Plain"));
      yield* service.hold(
        decision("About work", { about: { work: threaded } }),
      );

      return entries;
    }),
  );

  expect(
    entries.map((entry) => [entry.kind, entry.text, entry.notable]),
  ).toEqual([
    ["system", "Held for you: Plain", true],
    ["work", "Held for you: About work", true],
  ]);
});

test("an imported item, held with its own time, keeps it and writes no row", async () => {
  const at = DateTime.makeUnsafe("2026-11-20T09:30:00.000Z");

  const { held, entries } = await run((entries) =>
    Effect.gen(function* () {
      const service = yield* Service;

      return {
        held: yield* service.hold(decision("Imported", { at })),
        entries,
      };
    }),
  );

  expect(held.state).toBe("open");
  expect(held.createdAt).toEqual(at);
  expect(entries).toEqual([]);
});

test("a repeated key holds one item", async () => {
  const { first, second, all } = await run((entries) =>
    Effect.gen(function* () {
      const service = yield* Service;

      const first = yield* service.hold(decision("Once", { key: "run:1:ask" }));

      const second = yield* service.hold(
        decision("Once again", { key: "run:1:ask" }),
      );

      const all = yield* service.list({});

      return { first, second, all, entries };
    }),
  );

  expect(second).toEqual(first);
  expect(all).toHaveLength(1);
});

test("answer: shape rules, then the first answer stands", async () => {
  const result = await run(() =>
    Effect.gen(function* () {
      const service = yield* Service;

      const choiceItem = yield* service.hold(decision("Pick"));

      const textItem = yield* service.hold(
        decision("Say", { choices: [], recommendation: "go on" }),
      );

      const permission = yield* service.hold({
        kind: "permission",
        coordinator: coordinator("general"),
        title: "Allow it",
        summary: "",
        // A card made before lasting answers, still open
        choices: [
          { id: "allow-once", label: "Allow once" },
          { id: "allow-always", label: "Allow always" },
          { id: "allow-for", label: "Allow for…" },
          { id: "deny", label: "Deny" },
        ],
        about: {},
      });

      const unknown = yield* Effect.flip(
        service.answer({ held: heldId("missing"), choice: "yes", from: "cli" }),
      );

      const noChoice = yield* Effect.flip(
        service.answer({ held: choiceItem.id, from: "cli" }),
      );

      const wrongChoice = yield* Effect.flip(
        service.answer({ held: choiceItem.id, choice: "maybe", from: "cli" }),
      );

      const blank = yield* Effect.flip(
        service.answer({ held: textItem.id, text: "  ", from: "cli" }),
      );

      const noScope = yield* Effect.flip(
        service.answer({
          held: permission.id,
          choice: "allow-for",
          from: "cli",
        }),
      );

      const unchanged = yield* service.get({ held: choiceItem.id });

      const scoped = yield* service.answer({
        held: permission.id,
        choice: "allow-for",
        scope: "these-repos",
        from: "dashboard",
      });

      const texted = yield* service.answer({
        held: textItem.id,
        text: "Go on",
        from: "session",
      });

      const first = yield* service.answer({
        held: choiceItem.id,
        choice: "yes",
        from: "dashboard",
      });

      const second = yield* Effect.flip(
        service.answer({ held: choiceItem.id, choice: "no", from: "inbox" }),
      );

      return {
        unknown,
        noChoice,
        wrongChoice,
        blank,
        noScope,
        unchanged,
        scoped,
        texted,
        first,
        second,
      };
    }),
  );

  expect(result.unknown).toBeInstanceOf(HeldNotFound);
  expect(result.noChoice).toBeInstanceOf(InvalidAnswer);
  expect(result.wrongChoice).toBeInstanceOf(InvalidAnswer);
  expect(result.blank).toBeInstanceOf(InvalidAnswer);
  expect(result.noScope).toBeInstanceOf(InvalidAnswer);
  expect(result.unchanged.state).toBe("open");
  expect(result.scoped.answer?.scope).toBe("these-repos");
  expect(result.texted.answer?.text).toBe("Go on");
  expect(result.first.state).toBe("answered");
  expect(result.first.answer?.choice).toBe("yes");
  expect(result.first.answer?.from).toBe("dashboard");

  if (!(result.second instanceof AlreadyAnswered))
    throw new Error("Expected AlreadyAnswered");

  expect(result.second.answer.choice).toBe("yes");
  expect(result.second.answer.from).toBe("dashboard");
});

test("an answer writes a notable row with the choice's label", async () => {
  const entries = await run((entries) =>
    Effect.gen(function* () {
      const service = yield* Service;
      const item = yield* service.hold(decision("Pick"));

      yield* service.answer({ held: item.id, choice: "yes", from: "inbox" });

      return entries;
    }),
  );

  expect(entries.at(-1)).toMatchObject({
    text: "inbox answered Pick: Yes",
    notable: true,
  });
});

test("supersede chain: open ones are replaced, unknown and closed ones skipped with a warning", async () => {
  const { a, b, c, states, entries } = await run((entries) =>
    Effect.gen(function* () {
      const service = yield* Service;

      const a = yield* service.hold(decision("A"));
      const b = yield* service.hold(decision("B", { supersedes: [a.id] }));

      const c = yield* service.hold(
        decision("C", { supersedes: [b.id, heldId("missing"), a.id] }),
      );

      const closed = yield* Effect.flip(
        service.answer({ held: a.id, choice: "yes", from: "cli" }),
      );

      const states = yield* Effect.forEach([a, b, c], (item) =>
        service.get({ held: item.id }),
      );

      return { a, b, c, states: [closed, ...states], entries };
    }),
  );

  const [closed, afterA, afterB, afterC] = states;

  expect(closed).toBeInstanceOf(HeldClosed);
  expect(closed).toMatchObject({ state: "superseded" });
  expect(afterA).toMatchObject({ state: "superseded", supersededBy: b.id });
  expect(afterB).toMatchObject({ state: "superseded", supersededBy: c.id });
  expect(afterC).toMatchObject({ state: "open" });
  expect(c.id).not.toBe(a.id);
  expect(entries.filter((entry) => entry.level === "warn")).toHaveLength(2);
});

test("a new item with the same kind and subject supersedes the older open one, and nothing else", async () => {
  const { first, second, third, other, otherKind, answered, after } = await run(
    () =>
      Effect.gen(function* () {
        const service = yield* Service;

        const output = (title: string, subject: string): NewHeld => ({
          kind: "output",
          coordinator: coordinator("general"),
          title,
          summary: "",
          choices: [],
          about: { subject },
        });

        const first = yield* service.hold(output("Skills 1", "skills:land"));
        const other = yield* service.hold(output("CI", "ci:timmo001/upkeep"));

        const otherKind = yield* service.hold(
          decision("Same subject, another kind", {
            about: { subject: "skills:land" },
          }),
        );

        const answered = yield* service.hold(output("Answered", "skills:done"));

        yield* service
          .answer({ held: answered.id, text: "ok", from: "cli" })
          .pipe(Effect.orDie);

        const second = yield* service.hold(output("Skills 2", "skills:land"));
        const third = yield* service.hold(output("Skills 3", "skills:land"));
        const again = yield* service.hold(output("Skills 4", "skills:done"));

        const after = yield* Effect.forEach(
          [first, second, third, other, otherKind, answered, again],
          (item) => service.get({ held: item.id }),
        );

        return { first, second, third, other, otherKind, answered, after };
      }),
  );

  const [
    afterFirst,
    afterSecond,
    afterThird,
    afterOther,
    afterKind,
    afterAnswered,
  ] = after;

  expect(afterFirst).toMatchObject({
    state: "superseded",
    supersededBy: second.id,
  });
  expect(afterSecond).toMatchObject({
    state: "superseded",
    supersededBy: third.id,
  });
  expect(afterThird).toMatchObject({ state: "open" });
  expect(afterOther).toMatchObject({ state: "open" });
  expect(afterKind).toMatchObject({ state: "open" });
  expect(afterAnswered).toMatchObject({ state: "answered" });
  expect([first.id, other.id, otherKind.id, answered.id]).not.toContain(
    third.id,
  );
});

test("a subject only supersedes within the same coordinator and repository", async () => {
  const states = await run(() =>
    Effect.gen(function* () {
      const service = yield* Service;

      const output = (owner: string, repo: string | undefined): NewHeld => ({
        kind: "output",
        coordinator: coordinator(owner),
        title: `${owner} ${repo ?? "none"}`,
        summary: "",
        choices: [],
        about: {
          subject: "wiki-check",
          ...(repo !== undefined && { repo: repoSlug(repo) }),
        },
      });

      const upkeep = yield* service.hold(output("upkeep", undefined));
      const kestrel = yield* service.hold(output("kestrel", undefined));
      const here = yield* service.hold(output("upkeep", "timmo001/upkeep"));
      const there = yield* service.hold(output("upkeep", "timmo001/skills"));

      const afterOthers = yield* Effect.forEach(
        [upkeep, kestrel, here, there],
        (item) => service.get({ held: item.id }),
      );

      const again = yield* service.hold(output("upkeep", "timmo001/upkeep"));
      const same = yield* service.get({ held: here.id });

      const untouched = yield* Effect.forEach(
        [upkeep, kestrel, there],
        (item) => service.get({ held: item.id }),
      );

      return {
        afterOthers: afterOthers.map((item) => item.state),
        same: { state: same.state, by: same.supersededBy, again: again.id },
        untouched: untouched.map((item) => item.state),
      };
    }),
  );

  expect(states.afterOthers).toEqual(["open", "open", "open", "open"]);
  expect(states.same.state).toBe("superseded");
  expect(states.same.by).toBe(states.same.again);
  expect(states.untouched).toEqual(["open", "open", "open"]);
});

test("list: open by default, in held order, with closed ones after when asked for", async () => {
  const listed = await run(() =>
    Effect.gen(function* () {
      const service = yield* Service;

      const old = yield* service.hold(decision("Old ask"));

      yield* TestClock.adjust("1 second");

      const failure = yield* service.hold(
        decision("A failure", { kind: "failure", choices: [] }),
      );

      const urgent = yield* service.hold(
        decision("Urgent landing", {
          kind: "landing",
          choices: [],
          urgent: true,
        }),
      );

      yield* TestClock.adjust("1 second");

      const newer = yield* service.hold(decision("Newer ask"));
      const gone = yield* service.hold(decision("Gone"));

      yield* service.withdraw({ held: gone.id });
      yield* service.answer({ held: newer.id, choice: "yes", from: "cli" });

      const openOnes = yield* service.list({});

      const everything = yield* service.list({
        states: ["open", "answered", "withdrawn"],
      });

      const personal = yield* service.list({ area: "work" });

      return {
        old,
        failure,
        urgent,
        newer,
        gone,
        openOnes,
        everything,
        personal,
      };
    }),
  );

  expect(listed.openOnes.map((item) => item.title)).toEqual([
    "Urgent landing",
    "Old ask",
    "A failure",
  ]);
  expect(listed.everything.map((item) => item.title)).toEqual([
    "Urgent landing",
    "Old ask",
    "Newer ask",
    "A failure",
    "Gone",
  ]);
  expect(listed.personal).toEqual([]);
});

test("withdraw closes an open item, and repeating it, or on a closed one, changes nothing", async () => {
  const { first, again, answered, missing, entries } = await run((entries) =>
    Effect.gen(function* () {
      const service = yield* Service;

      const open = yield* service.hold(decision("Open"));
      const done = yield* service.hold(decision("Done"));

      yield* service.answer({ held: done.id, choice: "no", from: "cli" });

      const first = yield* service.withdraw({ held: open.id });
      const again = yield* service.withdraw({ held: open.id });
      const answered = yield* service.withdraw({ held: done.id });

      const missing = yield* Effect.flip(
        service.withdraw({ held: heldId("missing") }),
      );

      return { first, again, answered, missing, entries };
    }),
  );

  expect(first.state).toBe("withdrawn");
  expect(again).toEqual(first);
  expect(answered.state).toBe("answered");
  expect(missing).toBeInstanceOf(HeldNotFound);
  expect(entries.filter((entry) => entry.text === "Withdrew Open")).toEqual([
    expect.objectContaining({ notable: false }),
  ]);
});

test("his Dismiss withdraws the item and the Log says he dismissed it", async () => {
  const { dismissed, entries } = await run((entries) =>
    Effect.gen(function* () {
      const service = yield* Service;

      const open = yield* service.hold(decision("Open"));
      const dismissed = yield* service.withdraw({ held: open.id, by: "him" });

      return { dismissed, entries };
    }),
  );

  expect(dismissed.state).toBe("withdrawn");
  expect(
    entries.filter((entry) => entry.text === "Open dismissed by you"),
  ).toEqual([expect.objectContaining({ notable: true })]);
});

test("markSent sets the thread once, and a later call returns the item unchanged", async () => {
  const { first, second } = await run(() =>
    Effect.gen(function* () {
      const service = yield* Service;
      const item = yield* service.hold(decision("Send me"));

      const first = yield* service.markSent({
        held: item.id,
        thread: thread("thr_1"),
        message: message("msg_1"),
      });

      const second = yield* service.markSent({
        held: item.id,
        thread: thread("thr_2"),
        message: message("msg_2"),
      });

      return { first, second };
    }),
  );

  expect(first.sent).toEqual({
    thread: thread("thr_1"),
    message: message("msg_1"),
  });
  expect(second).toEqual(first);
});

test("inboxPayload: a question with choices, one without, and one on work with a thread", async () => {
  const payloads = await run(() =>
    Effect.gen(function* () {
      const service = yield* Service;
      const { threaded, unthreaded } = yield* Pieces;

      const choices = yield* service.hold(decision("Ship it?"));

      const free = yield* service.hold(
        decision("What next?", { choices: [], recommendation: "Carry on" }),
      );

      const { recommendation: _recommendation, ...base } =
        decision("No recommendation");

      const plain = yield* service.hold({
        ...base,
        choices: [{ id: "a", label: "A" }],
        about: { work: unthreaded },
      });

      const onWork = yield* service.hold(
        decision("On work", { about: { work: threaded } }),
      );

      const gone = yield* service.hold(
        decision("Work gone", { about: { work: workId("work_gone") } }),
      );

      const first = yield* service.inboxPayload({ held: choices.id });

      return {
        choices: first,
        again: yield* service.inboxPayload({ held: choices.id }),
        free: yield* service.inboxPayload({ held: free.id }),
        plain: yield* service.inboxPayload({ held: plain.id }),
        onWork: yield* service.inboxPayload({ held: onWork.id }),
        gone: yield* service.inboxPayload({ held: gone.id }),
        id: choices.id,
      };
    }),
  );

  expect(payloads.choices).toEqual({
    held: payloads.id,
    subject: "Ship it?",
    body: [
      "Summary of Ship it?",
      "",
      ":::question",
      "Ship it?",
      "",
      "- [ ] Yes \u2014 Do it",
      "- [ ] No",
      "",
      "Recommended: Yes",
      ":::",
    ].join("\n"),
  });
  expect(payloads.again).toEqual(payloads.choices);
  expect(payloads.free.body).toBe(
    [
      "Summary of What next?",
      "",
      ":::question-text",
      "What next?",
      "",
      "Recommended: Carry on",
      ":::",
    ].join("\n"),
  );
  expect(payloads.plain.body).not.toContain("Recommended");
  expect(payloads.plain.thread).toBeUndefined();
  expect(payloads.onWork.thread).toBe(workThread);
  expect(payloads.gone.thread).toBeUndefined();
});

test("changes delivers every state change in order", async () => {
  const seen = await run(() =>
    Effect.gen(function* () {
      const service = yield* Service;

      const received: Array<string> = [];

      yield* service.changes().pipe(
        Stream.tap((item) =>
          Effect.sync(() => received.push(`${item.title}:${item.state}`)),
        ),
        Stream.take(6),
        Stream.runDrain,
        Effect.forkScoped,
      );

      for (let turn = 0; turn < 5; turn++) yield* Effect.yieldNow;

      const a = yield* service.hold(decision("A"));
      const b = yield* service.hold(decision("B", { supersedes: [a.id] }));

      yield* service.markSent({
        held: b.id,
        thread: thread("t"),
        message: message("m"),
      });
      yield* service.answer({ held: b.id, choice: "yes", from: "cli" });
      yield* service.withdraw({ held: a.id });
      yield* service.hold(decision("C"));

      while (received.length < 6) yield* Effect.yieldNow;

      return received;
    }),
  );

  expect(seen).toEqual([
    "A:open",
    "B:open",
    "A:superseded",
    "B:open",
    "B:answered",
    "C:open",
  ]);
});

test("inboxPayload: a review's notes, or its clean line, are on the card", async () => {
  const bodies = await run(() =>
    Effect.gen(function* () {
      const service = yield* Service;

      const review = (title: string, reviewNotes?: string): NewHeld => ({
        kind: "review",
        coordinator: coordinator("general"),
        title,
        summary: `Summary of ${title}`,
        choices: [{ id: "approve", label: "Approve & push" }],
        about: {},
        detail: {
          repo: repoSlug("acme/thing"),
          branch: "main",
          base: "a".repeat(40),
          commits: [{ sha: "b".repeat(40), subject: "Change" }],
          patch: "",
          ...(reviewNotes !== undefined && { reviewNotes }),
        },
      });

      const noted = yield* service.hold(review("Noted", "- A point"));
      const unnoted = yield* service.hold(review("Unreviewed"));

      return {
        noted: (yield* service.inboxPayload({ held: noted.id })).body,
        unnoted: (yield* service.inboxPayload({ held: unnoted.id })).body,
      };
    }),
  );

  expect(bodies.noted).toContain(
    "Summary of Noted\n\nReview:\n- A point\n\n:::question",
  );
  expect(bodies.unnoted).not.toContain("Review:");
});

test("a review's change is kept apart from the item, read back with held.detail, and capped to the patch limit", async () => {
  const bigFile = `diff --git a/big.txt b/big.txt\n@@ -0,0 +1 @@\n+${"x".repeat(maxPatchBytes)}\n`;

  const patch = [
    "From 1111111111111111111111111111111111111111 Mon Sep 17 00:00:00 2001",
    "Subject: [PATCH] Change",
    "",
    "---",
    "diff --git a/a.txt b/a.txt",
    "@@ -0,0 +1 @@",
    "+small",
    bigFile,
  ].join("\n");

  const seen = await run(() =>
    Effect.gen(function* () {
      const service = yield* Service;

      const item = yield* service.hold({
        kind: "review",
        coordinator: coordinator("general"),
        title: "Review a change",
        summary: "A change",
        choices: [{ id: "approve", label: "Approve & push" }],
        about: {},
        detail: {
          repo: repoSlug("acme/thing"),
          branch: "main",
          base: "a".repeat(40),
          commits: [{ sha: "b".repeat(40), subject: "Change" }],
          patch,
        },
      });

      const plain = yield* service.hold(decision("Plain"));

      return {
        item,
        listed: yield* service.list({ states: ["open"] }),
        detail: yield* service.detail({ held: item.id }),
        plain: yield* service.detail({ held: plain.id }),
        gone: yield* Effect.flip(service.detail({ held: heldId("nope") })),
      };
    }),
  );

  expect(JSON.stringify(seen.listed)).not.toContain("diff --git");
  expect(seen.plain).toBeNull();
  expect(seen.gone).toBeInstanceOf(HeldNotFound);
  expect(seen.detail?.partial).toBe(true);
  expect(seen.detail?.patch).toContain("+small");
  expect(seen.detail?.patch).not.toContain("xxxx");
  expect(seen.detail?.patch).toContain("# Upkeep kept none of this file");
  expect(seen.detail?.commits).toEqual([
    { sha: "b".repeat(40), subject: "Change" },
  ]);
});

test("a settled item's change is pruned after 30 days, and an open item's never is", async () => {
  const withDetail = (title: string): NewHeld => ({
    kind: "review",
    coordinator: coordinator("general"),
    title,
    summary: title,
    choices: [{ id: "approve", label: "Approve & push" }],
    about: {},
    detail: {
      repo: repoSlug("acme/thing"),
      branch: "main",
      base: "a".repeat(40),
      commits: [{ sha: "b".repeat(40), subject: title }],
      patch: "diff --git a/a.txt b/a.txt\n",
    },
  });

  const seen = await run(() =>
    Effect.gen(function* () {
      const service = yield* Service;

      const settled = yield* service.hold(withDetail("Settled"));
      const open = yield* service.hold(withDetail("Open"));

      yield* service.answer({
        held: settled.id,
        choice: "approve",
        from: "dashboard",
      });

      yield* TestClock.adjust("29 days");

      const early = yield* service.detail({ held: settled.id });

      yield* TestClock.adjust("2 days");
      yield* Effect.yieldNow;

      return {
        early,
        late: yield* service.detail({ held: settled.id }),
        open: yield* service.detail({ held: open.id }),
      };
    }),
  );

  expect(seen.early).not.toBeNull();
  expect(seen.late).toBeNull();
  expect(seen.open).not.toBeNull();
});
