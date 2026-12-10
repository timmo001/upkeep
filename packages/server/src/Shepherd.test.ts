/** Shepherd's rules for joining pull requests and their settings, against an in-memory store. */
import { BunServices } from "@effect/platform-bun";
import type { Domain } from "@upkeep/api";
import { expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { Store } from "./Store";

const run = <A, E>(effect: Effect.Effect<A, E, Store>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(Store.layerFile(":memory:")),
      Effect.provide(BunServices.layer),
    ),
  );

test("a pushed branch joins its pull request once it opens, keeping the latest session", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;

      const pending = yield* shepherd.add({
        repo: "someone/app",
        branch: "fix-thing",
        session: "ses_one",
        export: "{}",
      });

      expect(pending.state).toBe("pending");
      expect(pending.number).toBeNull();

      const joined = yield* shepherd.add({
        repo: "someone/app",
        number: 12,
        branch: "fix-thing",
        session: "ses_two",
        export: '{"latest":true}',
      });

      expect(joined.id).toBe(pending.id);
      expect(joined.state).toBe("watching");
      expect(joined.number).toBe(12);
      expect(joined.session).toBe("ses_two");
      expect((yield* shepherd.page()).prs).toHaveLength(1);

      expect(yield* shepherd.session(joined.id)).toEqual(
        Option.some({ repo: "someone/app", export: '{"latest":true}' }),
      );

      yield* shepherd.remove(joined.id);

      expect((yield* shepherd.page()).prs).toHaveLength(0);
    }),
  ));

test("a pull request added by its number alone takes its branch from its first read", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;

      // A branch of the same repository with no pull request stays apart
      const waiting = yield* shepherd.add({ repo: "me/app", branch: "other" });

      const added = yield* shepherd.add({
        repo: "me/app",
        number: 7,
        title: "From the dashboard",
      });

      expect(added.id).not.toBe(waiting.id);
      expect(added.branch).toBe("");
      expect(added.state).toBe("watching");

      yield* shepherd.report([
        {
          id: added.id,
          state: "open",
          head: "abc",
          branch: "tidy-menu",
          events: [],
        },
      ]);

      expect((yield* shepherd.pr(added.id)).branch).toBe("tidy-menu");

      // Adding it again without a branch keeps the one it read
      yield* shepherd.add({ repo: "me/app", number: 7 });

      expect((yield* shepherd.pr(added.id)).branch).toBe("tidy-menu");
    }),
  ));

test("settings start by owner, a pick overrides that, and a pull request's own wins", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const { shepherd } = store;

      yield* store.recordTimeline("me", []);
      yield* store.track("org/tracked", []);

      const settingOf = (repo: string, number: number) =>
        shepherd
          .add({ repo, number, branch: `b${number}` })
          .pipe(Effect.map((pr) => pr.setting));

      expect(yield* settingOf("home-assistant/core", 1)).toBe("standard");
      expect(yield* settingOf("Me/project", 2)).toBe("light");
      expect(yield* settingOf("org/tracked", 3)).toBe("light");
      expect(yield* settingOf("else/where", 4)).toBe("strict");

      yield* shepherd.setRepo("me/project", "hands-off");

      expect(yield* settingOf("Me/project", 2)).toBe("hands-off");

      const pr = yield* shepherd.add({
        repo: "me/project",
        number: 2,
        branch: "b2",
      });

      expect((yield* shepherd.level(pr.id, "strict")).setting).toBe("strict");
      expect((yield* shepherd.level(pr.id, null)).setting).toBe("hands-off");

      const repo = yield* shepherd.setRepo("me/project", null);

      expect(repo).toEqual({
        repo: "me/project",
        setting: "light",
        chosen: false,
        hours: null,
      });
    }),
  ));

const event = (
  name: Domain.GitHubEventName,
  action: string,
  pullRequest: NonNullable<Domain.GitHubEvent["pullRequest"]>,
): Domain.GitHubEvent => ({
  delivery: `${name}-${action}`,
  event: name,
  action,
  repo: "me/app",
  defaultBranch: "main",
  sender: "someone",
  ref: null,
  paths: [],
  truncated: false,
  release: null,
  workflow: null,
  pullRequest,
  at: 1,
});

test("a pass's events are kept once each, and a merged pull request is let go", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;

      const pr = yield* shepherd.add({
        repo: "me/app",
        number: 3,
        branch: "b",
      });

      const failed = {
        key: "check:abc:Lint",
        kind: "check",
        title: "Lint failed",
        url: null,
        author: null,
        trusted: true,
        at: 1,
      } as const;

      const first = yield* shepherd.report([
        {
          id: pr.id,
          state: "open",
          head: "abc",
          readMark: "abc:FAILURE",
          events: [failed],
        },
      ]);

      const again = yield* shepherd.report([
        { id: pr.id, state: "open", head: "abc", events: [failed] },
      ]);

      expect(first.added).toBe(1);
      expect(again.added).toBe(0);

      const read = yield* shepherd.pr(pr.id);

      expect(read.readMark).toBe("abc:FAILURE");
      expect(read.waiting).toBe(1);
      expect(read.lastEvent?.title).toBe("Lint failed");

      const ended = yield* shepherd.report([
        { id: pr.id, state: "merged", head: "abc", events: [] },
      ]);

      expect(ended.ended).toBe(1);
      expect((yield* shepherd.page()).prs).toHaveLength(0);

      // It waits to be told in the Inbox, by the one worker that takes it
      const [told] = yield* shepherd.ended();

      expect(told).toMatchObject({ repo: "me/app", number: 3, merged: true });
      expect(yield* shepherd.takeEnded(pr.id)).toBe(true);
      expect(yield* shepherd.takeEnded(pr.id)).toBe(false);
      expect(yield* shepherd.ended()).toHaveLength(0);
    }),
  ));

test("App events join a waiting branch, mark what to read, and let closed ones go", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;
      const waiting = yield* shepherd.add({ repo: "me/app", branch: "fix" });

      const opened = yield* shepherd.onEvent(
        event("pull_request", "opened", {
          numbers: [9],
          branch: "fix",
          title: "Fix",
          merged: false,
        }),
      );

      expect(opened.joined).toBe(1);

      const joined = yield* shepherd.pr(waiting.id);

      expect(joined.number).toBe(9);
      expect(joined.state).toBe("watching");
      expect(joined.stale).toBe(true);

      const elsewhere = yield* shepherd.onEvent(
        event("check_run", "completed", {
          numbers: [10],
          branch: "other",
          title: null,
          merged: false,
        }),
      );

      expect(elsewhere.stale).toBe(0);

      const closed = yield* shepherd.onEvent(
        event("pull_request", "closed", {
          numbers: [9],
          branch: "fix",
          title: null,
          merged: true,
        }),
      );

      expect(closed.ended).toBe(1);
      expect((yield* shepherd.page()).prs).toHaveLength(0);
    }),
  ));

/** A run of the fix job, taken by `desktop`, as a fix's claim needs. */
const fixRun = Effect.gen(function* () {
  const store = yield* Store;

  const queued = yield* store.queueRun({
    job: "shepherd-fix",
    trigger: "event",
    release: null,
  });

  yield* store.claim(["shepherd-fix"], "desktop");

  return queued.id;
});

const failed = (key: string) => ({
  key,
  kind: "check" as const,
  title: `${key} failed`,
  url: null,
  author: null,
  trusted: true,
  at: 1,
});

const nothing = {
  failed: false,
  row: null,
  outcome: null,
  summary: null,
  commit: null,
  pushed: false,
  evidence: null,
};

test("one fix per pull request at a time, and what comes in meanwhile waits for the next", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;

      const pr = yield* shepherd.add({
        repo: "me/app",
        number: 1,
        branch: "a",
      });

      yield* shepherd.report([
        { id: pr.id, state: "open", head: "x", events: [failed("one")] },
      ]);

      expect(yield* shepherd.needsFix()).toBe(true);

      const first = yield* fixRun;
      const claimed = yield* shepherd.claim(first, "desktop");

      expect(
        Option.map(claimed, ({ events }) => events.map((e) => e.key)),
      ).toEqual(Option.some(["one"]));
      expect((yield* shepherd.pr(pr.id)).state).toBe("fixing");

      yield* shepherd.report([
        { id: pr.id, state: "open", head: "x", events: [failed("two")] },
      ]);

      // Fixing, so the new event waits rather than starting a second fix
      expect(yield* shepherd.needsFix()).toBe(false);
      expect(
        Option.isNone(yield* shepherd.claim(yield* fixRun, "desktop")),
      ).toBe(true);

      yield* shepherd.finish(first, {
        ...nothing,
        row: "Check fixed in tests or fixtures only",
        outcome: "ship",
        commit: "abc",
        pushed: true,
      });

      const after = yield* shepherd.pr(pr.id);

      expect(after.state).toBe("watching");
      expect(after.waiting).toBe(1);

      const second = yield* shepherd.claim(yield* fixRun, "desktop");

      expect(
        Option.map(second, ({ events }) => events.map((e) => e.key)),
      ).toEqual(Option.some(["two"]));
    }),
  ));

test("a conflict waits while a fix that may settle it is held for you", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;

      const pr = yield* shepherd.add({
        repo: "me/app",
        number: 5,
        branch: "b",
      });

      yield* shepherd.report([
        { id: pr.id, state: "open", head: "x", events: [failed("base")] },
      ]);

      const first = yield* fixRun;

      yield* shepherd.claim(first, "station");
      yield* shepherd.finish(first, {
        ...nothing,
        row: "Conflict that needed choices in real code",
        outcome: "ask",
        from: "x",
        commit: "merged",
      });

      const conflict = {
        ...failed("conflict:x"),
        kind: "conflict" as const,
      };

      const held = yield* shepherd.report([
        { id: pr.id, state: "open", head: "x", events: [conflict] },
      ]);

      expect(held.added).toBe(0);

      yield* shepherd.answer(first, { answer: "drop" });

      // Dropped, the conflict is still there, so the next read brings it
      const after = yield* shepherd.report([
        { id: pr.id, state: "open", head: "x", events: [conflict] },
      ]);

      expect(after.added).toBe(1);
    }),
  ));

test("a held fix waits for one answer: sent back, the next fix starts from it with your note", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;

      const pr = yield* shepherd.add({
        repo: "me/app",
        number: 4,
        branch: "b",
      });

      yield* shepherd.report([
        { id: pr.id, state: "open", head: "x", events: [failed("lint")] },
      ]);

      const first = yield* fixRun;

      yield* shepherd.claim(first, "station");
      yield* shepherd.finish(first, {
        ...nothing,
        row: "Check fix that changes behaviour",
        outcome: "ask",
        from: "base1",
        commit: "held1",
      });

      // Reported once, then held for your answer
      const [toReport] = yield* shepherd.reports("station");

      expect(toReport?.fix.from).toBe("base1");
      expect(yield* shepherd.reports("desktop")).toHaveLength(0);

      yield* shepherd.reported(first, "msg_a/q-1", "thr_shepherd");

      expect((yield* shepherd.pr(pr.id)).reportThread).toBe("thr_shepherd");
      expect((yield* shepherd.page()).held.map((fix) => fix.run)).toEqual([
        first,
      ]);

      const sent = yield* shepherd.answer(first, {
        answer: "revise",
        note: "Keep the old name",
      });

      // The first answer stands
      const again = yield* shepherd.answer(first, { answer: "approve" });

      expect(sent.answer).toBe("revise");
      expect(again.answer).toBe("revise");

      const next = yield* shepherd.claim(yield* fixRun, "station");

      expect(Option.map(next, (claim) => claim.carry)).toEqual(
        Option.some("held1"),
      );
      // What the held fix took up comes back with your note
      expect(
        Option.map(next, (claim) => claim.events.map((event) => event.key)),
      ).toEqual(Option.some(["lint", `feedback:${first}`]));
      expect(Option.map(next, (claim) => claim.events.at(-1)?.title)).toEqual(
        Option.some("Keep the old name"),
      );

      // Its worker says so in the Inbox, then it's settled
      expect(
        (yield* shepherd.reports("station")).map((r) => r.fix.run),
      ).toEqual([first]);

      yield* shepherd.settle(first, { settled: "revised" });

      expect(yield* shepherd.reports("station")).toHaveLength(0);
      expect((yield* shepherd.page()).held).toHaveLength(0);
    }),
  ));

test("work outside working time waits unfixed, and watches again once it's back", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;

      const pr = yield* shepherd.add({ repo: "org/work", number: 8 });

      yield* shepherd.report([
        { id: pr.id, state: "open", head: "x", events: [failed("lint")] },
      ]);
      yield* shepherd.report([
        { id: pr.id, state: "open", head: null, offHours: true, events: [] },
      ]);

      expect((yield* shepherd.pr(pr.id)).state).toBe("off-hours");
      expect(yield* shepherd.needsFix()).toBe(false);
      expect(
        Option.isNone(yield* shepherd.claim(yield* fixRun, "station")),
      ).toBe(true);

      yield* shepherd.report([
        { id: pr.id, state: "open", head: "x", events: [] },
      ]);

      expect((yield* shepherd.pr(pr.id)).state).toBe("watching");
      expect(yield* shepherd.needsFix()).toBe(true);

      // Paused, nothing is fixed, and carrying on picks it up again
      yield* shepherd.pause(true);

      expect((yield* shepherd.page()).paused).toBe(true);
      expect(yield* shepherd.needsFix()).toBe(false);
      expect(
        Option.isNone(yield* shepherd.claim(yield* fixRun, "station")),
      ).toBe(true);

      yield* shepherd.pause(false);

      expect(yield* shepherd.needsFix()).toBe(true);

      // Its own hours over its repository's, kept for the worker to read
      yield* shepherd.setRepoHours("org/work", "any");

      expect((yield* shepherd.pr(pr.id)).hours).toBeNull();
      expect((yield* shepherd.hours(pr.id, "work")).hours).toBe("work");
      expect(
        (yield* shepherd.page()).repos.find((repo) => repo.repo === "org/work")
          ?.hours,
      ).toBe("any");
    }),
  ));

test("an approved held fix is settled as pushed, and nothing held can't be answered", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;

      const lower = yield* shepherd.add({
        repo: "me/app",
        number: 5,
        branch: "lower",
      });

      const upper = yield* shepherd.add({
        repo: "me/app",
        number: 6,
        branch: "upper",
      });

      yield* shepherd.report([
        { id: lower.id, state: "open", head: "x", events: [failed("lint")] },
        { id: upper.id, state: "open", head: "y", base: "lower", events: [] },
      ]);

      const fix = yield* fixRun;

      // The stack is one fix, held and answered once for both
      const claimed = yield* shepherd.claim(fix, "station");

      expect(
        Option.getOrThrow(claimed).stack.map((layer) => layer.pr.id),
      ).toEqual([lower.id, upper.id]);

      yield* shepherd.finish(fix, {
        ...nothing,
        outcome: "ask",
        commit: "held2",
        layers: [
          { pr: lower.id, from: "x", commit: "held2", pushed: false },
          { pr: upper.id, from: "y", commit: "held3", pushed: false },
        ],
      });

      expect(yield* shepherd.reports("station")).toHaveLength(1);

      yield* shepherd.answer(fix, { answer: "approve" });
      yield* shepherd.settle(fix, {
        settled: "pushed",
        commit: "merged2",
        layers: [
          { pr: lower.id, commit: "merged2" },
          { pr: upper.id, commit: "merged3" },
        ],
      });

      const [settled] = yield* shepherd.fixes(lower.id);
      const [above] = yield* shepherd.fixes(upper.id);

      expect(settled?.pushed).toBe(true);
      expect(settled?.commit).toBe("merged2");
      expect(above?.pushed).toBe(true);
      expect(above?.commit).toBe("merged3");

      // It went up with the stack, so there's nothing to bring up to date
      expect(yield* shepherd.events(upper.id)).toHaveLength(0);

      const refused = yield* shepherd
        .answer(fix, { answer: "drop" })
        .pipe(Effect.flip);

      expect(refused._tag).toBe("ShepherdFixNotFound");
    }),
  ));

test("three failed fixes in a row stop the pull request, and a push brings those stacked on it up to date", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;

      const lower = yield* shepherd.add({
        repo: "me/app",
        number: 1,
        branch: "lower",
      });

      // Two on one branch aren't a line, so neither is in its fix
      const upper = yield* shepherd.add({
        repo: "me/app",
        number: 2,
        branch: "upper",
      });

      const beside = yield* shepherd.add({
        repo: "me/app",
        number: 3,
        branch: "beside",
      });

      yield* shepherd.report([
        { id: lower.id, state: "open", head: "x", events: [failed("lint")] },
        { id: upper.id, state: "open", head: "y", base: "lower", events: [] },
        { id: beside.id, state: "open", head: "z", base: "lower", events: [] },
      ]);

      for (const attempt of [1, 2, 3]) {
        const fix = yield* fixRun;

        expect(Option.isSome(yield* shepherd.claim(fix, "desktop"))).toBe(true);

        yield* shepherd.finish(fix, { ...nothing, failed: true });

        expect((yield* shepherd.pr(lower.id)).attempts).toBe(attempt);
      }

      const stopped = yield* shepherd.pr(lower.id);

      expect(stopped.state).toBe("stopped");
      expect(stopped.stopped).toBe("3 fixes in a row failed");
      expect(stopped.waiting).toBe(1);

      yield* shepherd.resume(lower.id);

      const fix = yield* fixRun;

      yield* shepherd.claim(fix, "desktop");
      yield* shepherd.finish(fix, {
        ...nothing,
        outcome: "ship",
        commit: "def",
        pushed: true,
      });

      expect((yield* shepherd.pr(lower.id)).attempts).toBe(0);

      const [moved] = yield* shepherd.events(upper.id);

      expect(moved?.kind).toBe("base");
      expect(moved?.key).toBe("base:def");
      expect((yield* shepherd.events(beside.id))[0]?.key).toBe("base:def");
    }),
  ));

test("a stop of Shepherd's own waits to be asked about, and resuming from its answer takes your note", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;

      const pr = yield* shepherd.add({
        repo: "me/app",
        number: 1,
        branch: "fix",
      });

      yield* shepherd.report([
        { id: pr.id, state: "open", head: "x", events: [failed("lint")] },
      ]);

      const fix = yield* fixRun;

      yield* shepherd.claim(fix, "desktop");
      yield* shepherd.finish(fix, {
        ...nothing,
        stop: "Copilot contradicts itself",
      });

      // Only the worker whose fix stopped it asks
      expect(yield* shepherd.stops("station")).toEqual([]);

      const [stop] = yield* shepherd.stops("desktop");

      expect(stop?.pr.stopped).toBe("Copilot contradicts itself");
      expect(stop?.asked).toBeNull();

      yield* shepherd.stopAsked(pr.id, "msg/q-1", null);

      expect((yield* shepherd.stops("desktop"))[0]?.asked).toBe("msg/q-1");

      expect(
        yield* shepherd.stopAnswer(pr.id, { resume: true, note: "Try again" }),
      ).toBe(true);

      const resumed = yield* shepherd.pr(pr.id);

      expect(resumed.state).toBe("watching");
      expect(resumed.stopped).toBeNull();
      expect(yield* shepherd.stops("desktop")).toEqual([]);
      expect((yield* shepherd.events(pr.id))[0]?.title).toBe(
        "On resuming: Try again",
      );

      // Stopped by you, there's nothing to ask
      yield* shepherd.stop(pr.id, "Stopped by you");

      expect(yield* shepherd.stops("desktop")).toEqual([]);
    }),
  ));

test("a GitHub stack is taken in GitHub's order, with its place kept", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;

      const first = yield* shepherd.add({
        repo: "me/docs",
        number: 21,
        branch: "first",
      });

      const second = yield* shepherd.add({
        repo: "me/docs",
        number: 22,
        branch: "second",
      });

      // Two merged below them, so they're 3 and 4 of 4
      yield* shepherd.report([
        {
          id: second.id,
          state: "open",
          head: "b",
          base: "first",
          stack: { number: 7, size: 4, position: 4 },
          events: [failed("lint")],
        },
        {
          id: first.id,
          state: "open",
          head: "a",
          base: "main",
          stack: { number: 7, size: 4, position: 3 },
          events: [],
        },
      ]);

      expect((yield* shepherd.pr(second.id)).stack).toEqual({
        number: 7,
        size: 4,
        position: 4,
      });

      const claimed = Option.getOrThrow(
        yield* shepherd.claim(yield* fixRun, "station"),
      );

      expect(claimed.stack.map((layer) => layer.pr.id)).toEqual([
        first.id,
        second.id,
      ]);
    }),
  ));

test("a hold stops a whole stack for its session, and letting go frees only that session's holds", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;

      const layer = (number: number, branch: string) =>
        shepherd.add({ repo: "me/held", number, branch });

      const bottom = yield* layer(31, "bottom");
      const middle = yield* layer(32, "middle");
      const top = yield* layer(33, "top");

      yield* shepherd.report(
        [bottom, middle, top].map((pr, index) => ({
          id: pr.id,
          state: "open" as const,
          head: pr.branch,
          base: index === 0 ? "main" : "below",
          stack: { number: 9, size: 3, position: index + 1 },
          events: [],
        })),
      );

      const stack = [bottom.id, middle.id, top.id].toSorted();

      // Holding the middle layer holds all three
      const held = yield* shepherd.hold(middle.id, "ses_mine");

      expect(held.layers.map(({ id }) => id).toSorted()).toEqual(stack);
      expect(
        held.layers.every(
          (pr) => pr.state === "stopped" && pr.heldBy === "ses_mine",
        ),
      ).toBe(true);

      // A stop you made, and another session's hold, aren't this session's
      const yours = yield* shepherd.add({
        repo: "me/other",
        number: 5,
        branch: "yours",
      });

      const theirs = yield* shepherd.add({
        repo: "me/other",
        number: 6,
        branch: "theirs",
      });

      yield* shepherd.stop(yours.id, "Stopped by you");
      yield* shepherd.hold(theirs.id, "ses_theirs");

      const released = yield* shepherd.release("ses_mine");

      expect(released.map(({ id }) => id).toSorted()).toEqual(stack);
      expect((yield* shepherd.pr(top.id)).state).toBe("watching");
      expect((yield* shepherd.pr(top.id)).heldBy).toBeNull();
      expect((yield* shepherd.pr(yours.id)).state).toBe("stopped");
      expect((yield* shepherd.pr(theirs.id)).heldBy).toBe("ses_theirs");
    }),
  ));

test("a stack is fixed in one run, one at a time, with each pull request's own result", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;

      const bottom = yield* shepherd.add({
        repo: "me/stack",
        number: 10,
        branch: "bottom",
      });

      const middle = yield* shepherd.add({
        repo: "me/stack",
        number: 11,
        branch: "middle",
      });

      const top = yield* shepherd.add({
        repo: "me/stack",
        number: 12,
        branch: "top",
      });

      yield* shepherd.report([
        { id: bottom.id, state: "open", head: "a", base: "main", events: [] },
        {
          id: middle.id,
          state: "open",
          head: "b",
          base: "bottom",
          events: [failed("lint")],
        },
        {
          id: top.id,
          state: "open",
          head: "c",
          base: "middle",
          events: [failed("test")],
        },
      ]);

      const fix = yield* fixRun;
      const claimed = Option.getOrThrow(yield* shepherd.claim(fix, "station"));

      // Bottom first, each with its own events, whichever was claimed
      expect(claimed.stack.map((layer) => layer.pr.id)).toEqual([
        bottom.id,
        middle.id,
        top.id,
      ]);
      expect(claimed.stack.map((layer) => layer.events.length)).toEqual([
        0, 1, 1,
      ]);

      // Nothing else in the stack is fixed while it runs
      yield* shepherd.report([
        {
          id: bottom.id,
          state: "open",
          head: "a",
          base: "main",
          events: [failed("build")],
        },
      ]);

      expect(
        Option.isNone(yield* shepherd.claim(yield* fixRun, "station")),
      ).toBe(true);

      const [middleEvent] = claimed.stack[1]?.events ?? [];

      yield* shepherd.finish(fix, {
        ...nothing,
        outcome: "ship",
        commit: "c2",
        pushed: true,
        talk: [{ event: middleEvent?.id ?? "", action: "resolve", text: null }],
        layers: [
          { pr: bottom.id, from: "a", commit: null, pushed: false },
          { pr: middle.id, from: "b", commit: "b2", pushed: true },
          { pr: top.id, from: "c", commit: "c2", pushed: true },
        ],
      });

      const [middleFix] = yield* shepherd.fixes(middle.id);
      const [topFix] = yield* shepherd.fixes(top.id);

      expect(middleFix?.commit).toBe("b2");
      expect(middleFix?.talk).toHaveLength(1);
      expect(topFix?.commit).toBe("c2");
      expect(topFix?.talk).toHaveLength(0);

      // Each is watched again, and the bottom's new event is next
      expect((yield* shepherd.pr(top.id)).state).toBe("watching");
      expect(
        Option.isSome(yield* shepherd.claim(yield* fixRun, "station")),
      ).toBe(true);
    }),
  ));

test("someone else's pull request starts at Strict and waits until you pick", () =>
  run(
    Effect.gen(function* () {
      const { shepherd } = yield* Store;

      yield* shepherd.setRepo("home-assistant/frontend", "light");

      const theirs = yield* shepherd.add({
        repo: "home-assistant/frontend",
        number: 7,
        branch: "their-branch",
        theirs: true,
      });

      expect(theirs.setting).toBe("strict");
      expect(theirs.confirm).toBe(true);

      // A later push doesn't ask again
      const again = yield* shepherd.add({
        repo: "home-assistant/frontend",
        number: 7,
        branch: "their-branch",
        theirs: true,
      });

      expect(again.confirm).toBe(true);

      const picked = yield* shepherd.level(theirs.id, "standard");

      expect(picked.confirm).toBe(false);
      expect(picked.setting).toBe("standard");

      const pushedAgain = yield* shepherd.add({
        repo: "home-assistant/frontend",
        number: 7,
        branch: "their-branch",
        theirs: true,
      });

      expect(pushedAgain.confirm).toBe(false);
    }),
  ));
