/** The run lifecycle rules the server relies on, against an in-memory store. */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { BunServices } from "@effect/platform-bun";
import { Domain } from "@upkeep/api";
import { expect, test } from "bun:test";
import { Effect, Option } from "effect";
import * as RunStates from "./RunStates";
import { Store } from "./Store";

const run = <A, E>(effect: Effect.Effect<A, E, Store>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(Store.layerFile(":memory:")),
      Effect.provide(BunServices.layer),
    ),
  );

/** Queue a run of `job`, take it and end it as `outcome`. */
const finished = Effect.fnUntraced(function* (
  job: Domain.JobId,
  outcome: Domain.Outcome,
  repo: string | null = null,
) {
  const store = yield* Store;

  const queued = yield* store.queueRun({
    job,
    trigger: "manual",
    release: null,
    repo,
  });

  yield* store.claim([job], "desktop");

  return yield* store.finish(queued.id, "desktop", outcome, null);
});

const found = (
  number: number,
  signals: ReadonlyArray<Domain.Signal> = [],
  notification: Domain.AttentionNotification | null = null,
  issue?: { readonly labels: ReadonlyArray<string>; readonly at: number },
): Domain.AttentionFound => ({
  url: `https://github.com/timmo001/a/pull/${number}`,
  kind: issue === undefined ? "pull" : "issue",
  repo: "timmo001/a",
  number,
  title: `Pull ${number}`,
  author: "timmo001",
  yours: true,
  work: false,
  crossover: false,
  priority: null,
  workspace: null,
  github: null,
  youActedLast: true,
  // An issue nobody else joined, so only its labels keep it out of the backlog
  involved: issue === undefined,
  activityAt: issue?.at ?? 0,
  updatedAt: 0,
  signals,
  labels: issue?.labels ?? [],
  notification,
  fingerprint: JSON.stringify(signals),
});

test("status labels move your own items between sections, and fill in quietly", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const now = Date.now();

      const issue = (number: number, labels: ReadonlyArray<string>) =>
        found(number, [], null, { labels, at: now });

      // An older worker sent no labels; the next collection fills them in
      yield* store.recordAttention(
        snapshot([issue(1, []), issue(2, []), issue(3, []), issue(4, [])]),
      );

      yield* store.recordAttention(
        snapshot([
          issue(1, ["Needs Decision"]),
          issue(2, ["blocked"]),
          issue(3, ["In Progress", "Bug"]),
          issue(4, ["On Hold"]),
        ]),
      );

      const page = yield* store.attention();

      expect(page.items.map((item) => [item.number, item.section])).toEqual(
        expect.arrayContaining([
          [1, "needs-you"],
          // Waiting on something else, with nothing to fix
          [2, "backlog"],
          [3, "waiting"],
          [4, "backlog"],
        ]),
      );

      expect(page.changes).toHaveLength(0);
    }),
  ));

test("your own pull request that's ready to merge needs you to merge it", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const signal = (kind: Domain.SignalKind) => ({ kind, detail: null });

      yield* store.recordAttention(
        snapshot([
          found(1, [signal("ready"), signal("unread")]),
          found(2, [signal("approved"), signal("ready")]),
          // Failing checks block it whatever the review says
          found(3, [signal("approved"), signal("failing-checks")]),
          // Waiting on someone else's review
          found(4),
          // Approved, but a maintainer has to merge it
          found(5, [signal("approved")]),
        ]),
      );

      const page = yield* store.attention();

      expect(page.items.map((item) => [item.number, item.section])).toEqual(
        expect.arrayContaining([
          [1, "needs-you"],
          [2, "needs-you"],
          [3, "blocked"],
          [4, "stale"],
          [5, "stale"],
        ]),
      );
    }),
  ));

const snapshot = (
  items: ReadonlyArray<Domain.AttentionFound>,
  complete = true,
) => ({ items, complete, workTime: null, staleDays: 14 });

test("attention only logs what moved, and drops items only when complete", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const all = [found(1), found(2), found(3)];

      // Everything is new on the first collection, so none of it is logged
      yield* store.recordAttention(snapshot(all));
      expect((yield* store.attention()).changes).toHaveLength(0);

      const same = yield* store.recordAttention(snapshot(all));

      expect(same).toEqual({ added: 0, changed: 0, gone: 0 });

      // A partial collection keeps what it didn't find
      yield* store.recordAttention(snapshot([found(1)], false));
      expect((yield* store.attention()).items).toHaveLength(3);

      const moved = yield* store.recordAttention(
        snapshot([found(1, [{ kind: "failing-checks", detail: null }])]),
      );

      expect(moved).toEqual({ added: 0, changed: 1, gone: 2 });

      const page = yield* store.attention();

      expect(page.items.map((item) => [item.number, item.section])).toEqual([
        [1, "blocked"],
      ]);

      expect(
        page.changes.map((change) => [change.title, change.what, change.gone]),
      ).toEqual(
        expect.arrayContaining([
          ["Pull 1", ["New: failing checks"], false],
          ["Pull 2", ["Closed, or no longer involves you"], true],
          ["Pull 3", ["Closed, or no longer involves you"], true],
        ]),
      );
    }),
  ));

test("a hidden item stays hidden until it changes, and marking read settles its notification", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const hiddenOf = (number: number) =>
        store
          .attention()
          .pipe(
            Effect.map(
              (page) =>
                page.items.find((item) => item.number === number)?.hidden,
            ),
          );

      const mentioned = found(
        2,
        [
          { kind: "unread", detail: null },
          { kind: "mentioned", detail: null },
        ],
        { id: "42", reason: "mention", unread: true, updatedAt: 0 },
      );

      yield* store.recordAttention(snapshot([found(1), mentioned]));
      yield* store.hideAttention(found(1).url, "until-changed");
      yield* store.recordAttention(snapshot([found(1), mentioned]));
      expect(yield* hiddenOf(1)).toBe(true);

      yield* store.recordAttention(
        snapshot([found(1, [{ kind: "conflicts", detail: null }]), mentioned]),
      );
      expect(yield* hiddenOf(1)).toBe(false);

      yield* store.markAttentionRead("42");

      const item = (yield* store.attention()).items.find(
        (each) => each.number === 2,
      );

      expect(item?.signals).toEqual([]);
      expect(item?.notification?.unread).toBe(false);
      expect(item?.section).toBe("stale");
      expect(item?.hidden).toBe(false);
    }),
  ));

propTest(
  "an item hidden forever stays hidden through changes and coming back, until shown",
  // Each run opens a fresh store, so 40 of them outlast 5s on a busy runner
  { timeout: 30_000 },
  property(
    gen.array(
      gen.constantFrom(
        "forever",
        "until-changed",
        "shown",
        "change",
        "leave",
        "return",
      ),
      { minLength: 1, maxLength: 12 },
    ),
    (steps) =>
      run(
        Effect.gen(function* () {
          const store = yield* Store;
          const conflicts = [{ kind: "conflicts" as const, detail: null }];

          // What the page should say of item 1, followed step by step
          const model = {
            present: true,
            moved: false,
            until: false,
            forever: false,
          };

          const item = () => found(1, model.moved ? conflicts : []);

          yield* store.recordAttention(snapshot([item(), found(2)]));

          for (const step of steps) {
            if (
              step === "forever" ||
              step === "until-changed" ||
              step === "shown"
            ) {
              yield* store.hideAttention(item().url, step);
              model.forever = step === "forever";
              model.until = step === "until-changed" && model.present;
            } else if (step === "leave") {
              yield* store.recordAttention(snapshot([found(2)]));
              model.present = false;
              model.until = false;
            } else {
              // A change moves its fingerprint; a return finds it as it was
              if (step === "change") model.moved = !model.moved;

              if (step === "change" || !model.present) model.until = false;

              yield* store.recordAttention(snapshot([item(), found(2)]));
              model.present = true;
            }

            const page = yield* store.attention();
            const now = page.items.find((each) => each.number === 1);

            expect(
              now === undefined
                ? undefined
                : { hidden: now.hidden, forever: now.hiddenForever },
            ).toEqual(
              model.present
                ? {
                    hidden: model.forever || model.until,
                    forever: model.forever,
                  }
                : undefined,
            );
          }
        }),
      ),
  ).withOptions({ maxRuns: 40 }),
);

test("the context agent's notes and answers land, and an answer becomes a rule", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      // Quiet since the epoch, so going stale until a note says otherwise
      yield* store.recordAttention(snapshot([found(1), found(2), found(3)]));

      const comment = yield* store.commentAttention({
        url: found(1).url,
        text: "Never show me subscribed threads",
      });

      yield* store.recordContext({
        notes: [
          {
            url: found(1).url,
            text: "Waiting on the December release",
            recheckAt: Number.MAX_SAFE_INTEGER,
            fingerprint: found(1).fingerprint,
          },
        ],
        comments: [
          {
            id: comment.id,
            outcome: "Kept as a rule",
            rule: "Skip subscribed threads",
          },
          // Gone since, so skipped
          { id: "gone", outcome: "Skipped", rule: "Never kept" },
        ],
      });

      const page = yield* store.attention();

      const item = (number: number) =>
        page.items.find((each) => each.number === number);

      expect([item(1)?.section, item(1)?.note?.text]).toEqual([
        "waiting",
        "Waiting on the December release",
      ]);
      expect(item(2)?.section).toBe("stale");
      expect(page.comments[0]?.outcome).toBe("Kept as a rule");
      expect(page.rules.map((rule) => rule.text)).toEqual([
        "Skip subscribed threads",
      ]);
    }),
  ));

test("notes keep who wrote them, expire for agents and clear a stale flag on edit", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const yours = yield* store.addNote({
        scope: "timmo001/a",
        text: "Start the mock server first",
      });

      const agents = yield* store.addNote({
        scope: "timmo001/a",
        text: "Its tests need a database running",
        run: "run-1",
      });

      yield* store.addNote({
        scope: "attention",
        text: "Skip bots",
        expiresAt: 1,
      });

      expect([yours.run, agents.run]).toEqual([null, "run-1"]);
      expect((yield* store.notes()).length).toBe(3);
      expect((yield* store.notes(true)).map((note) => note.text)).toEqual([
        "Start the mock server first",
        "Its tests need a database running",
      ]);
      expect((yield* store.attention()).rules).toEqual([]);

      const stale = yield* store.staleNote(agents.id, {
        reason: "CI runs them without it now",
        run: "run-2",
      });

      expect(stale.stale?.reason).toBe("CI runs them without it now");

      const edited = yield* store.editNote(agents.id, {
        text: "Its tests need the mock server",
      });

      expect([edited.text, edited.stale]).toEqual([
        "Its tests need the mock server",
        null,
      ]);

      yield* store.removeNote(yours.id);

      expect(
        yield* store.removeNote(yours.id).pipe(
          Effect.flip,
          Effect.map((error) => error._tag),
        ),
      ).toBe("NoteNotFound");
    }),
  ));

test("tasks keep their links, end and reopen, and hide once over", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const fix = yield* store.addTask({
        title: "Fix the flaky sync",
        summary: "Reading the logs",
        links: [
          { kind: "thread", ref: "thread-1" },
          { kind: "pane", ref: "w1:p2", machine: "other" },
          { kind: "thread", ref: "thread-1" },
        ],
      });

      const old = yield* store.addTask({ title: "Old work", state: "done" });

      expect([fix.state, fix.endedAt, old.endedAt === null]).toEqual([
        "working",
        null,
        false,
      ]);
      expect(
        fix.links.map((link) => [link.kind, link.ref, link.machine]),
      ).toEqual([
        ["thread", "thread-1", null],
        ["pane", "w1:p2", "other"],
      ]);
      expect((yield* store.tasks()).map((task) => task.id)).toEqual([fix.id]);
      expect((yield* store.tasks(true)).length).toBe(2);

      const done = yield* store.editTask(fix.id, {
        state: "done",
        summary: null,
      });

      expect([done.state, done.summary, done.endedAt === null]).toEqual([
        "done",
        null,
        false,
      ]);
      expect(yield* store.tasks()).toEqual([]);

      const reopened = yield* store.editTask(fix.id, { state: "needs-you" });

      expect([reopened.endedAt, reopened.title]).toEqual([
        null,
        "Fix the flaky sync",
      ]);

      const moved = yield* store.linkTask(fix.id, {
        kind: "pane",
        ref: "w1:p2",
        machine: null,
      });

      expect(moved.links.map((link) => link.machine)).toEqual([null, null]);

      const linked = yield* store.linkTask(fix.id, {
        kind: "pull",
        ref: "timmo001/a#1",
      });

      expect(linked.links.length).toBe(3);

      const unlinked = yield* store.unlinkTask(fix.id, {
        kind: "pane",
        ref: "w1:p2",
      });

      expect(unlinked.links.map((link) => link.kind)).toEqual([
        "thread",
        "pull",
      ]);

      yield* store.removeTask(fix.id);

      expect(
        yield* store.task(fix.id).pipe(
          Effect.flip,
          Effect.map((error) => error._tag),
        ),
      ).toBe("TaskNotFound");
      expect(
        yield* store.linkTask(fix.id, { kind: "run", ref: "run-1" }).pipe(
          Effect.flip,
          Effect.map((error) => error._tag),
        ),
      ).toBe("TaskNotFound");
    }),
  ));

test("taking a session on moves it off the tasks that followed it and makes the coordinator the newest link", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const first = yield* store.addTask({
        title: "First",
        links: [
          { kind: "session", ref: "ses_old" },
          { kind: "session", ref: "ses_worker" },
        ],
      });

      const second = yield* store.addTask({
        title: "Second",
        links: [{ kind: "session", ref: "ses_new" }],
      });

      const taken = yield* store.takeTask(second.id, {
        link: { kind: "session", ref: "ses_worker", machine: "desktop" },
        coordinator: "ses_new",
      });

      expect(taken.movedFrom).toEqual([{ task: first.id, title: "First" }]);
      expect(
        taken.task.links.map((link) => [link.kind, link.ref, link.machine]),
      ).toEqual([
        ["session", "ses_worker", "desktop"],
        ["session", "ses_new", null],
      ]);

      // The coordinator's own link is the newest on its task, so it owns the wakes
      const newest = taken.task.links
        .toReversed()
        .toSorted((a, b) => b.at - a.at)[0];

      expect(newest?.ref).toBe("ses_new");
      expect(
        (yield* store.task(first.id)).links.map((link) => link.ref),
      ).toEqual(["ses_old"]);
    }),
  ));

test("GitHub's links mark pull requests in a stack, not ones sharing an issue", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const issue = "https://github.com/timmo001/a/issues/99";

      const withRelations = (
        relations: ReadonlyArray<Domain.AttentionRelation>,
      ) => ({ ...snapshot([found(1), found(2), found(3)]), relations });

      const stacked = Effect.map(store.attention(), (page) =>
        page.items.flatMap((item) => (item.stack ? [item.number] : [])),
      );

      // Two pull requests closing the same issue, and one on another's branch
      yield* store.recordAttention(
        withRelations([
          { from: found(1).url, to: issue },
          { from: found(2).url, to: issue },
          { from: found(3).url, to: found(1).url },
        ]),
      );

      expect((yield* stacked).toSorted((a, b) => (a ?? 0) - (b ?? 0))).toEqual([
        1, 3,
      ]);

      // Once the stack's gone, so is the mark
      yield* store.recordAttention(
        withRelations([{ from: found(1).url, to: issue }]),
      );

      expect(yield* stacked).toEqual([]);
    }),
  ));

test("a waiting run of the same job and release isn't queued twice", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const release = { repo: "timmo001/a", tag: "v1", url: "" };

      const first = yield* store.queueRun({
        job: "bump",
        trigger: "release",
        release,
      });

      const again = yield* store.queueRun({
        job: "bump",
        trigger: "manual",
        release,
      });

      const other = yield* store.queueRun({
        job: "bump",
        trigger: "release",
        release: { ...release, tag: "v2" },
      });

      expect(again.id).toBe(first.id);
      expect(other.id).not.toBe(first.id);
    }),
  ));

test("a GitHub delivery is recorded once, and pruned once old", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const event = {
        delivery: "d-1",
        event: "push",
        action: null,
        repo: "timmo001/a",
        defaultBranch: "main",
        sender: "timmo001",
        ref: "refs/heads/main",
        paths: ["mise.toml"],
        truncated: false,
        release: null,
        workflow: null,
        at: 1,
      } as const;

      expect(yield* store.recordEvent(event)).toBe(true);
      expect(yield* store.recordEvent(event)).toBe(false);
      expect((yield* store.events(0)).map((found) => found.paths)).toEqual([
        ["mise.toml"],
      ]);
      expect(yield* store.pruneEvents(Number.MAX_SAFE_INTEGER)).toBe(1);
      expect(yield* store.events(0)).toEqual([]);
    }),
  ));

test("a regression decision counts for its model, and is pruned once old", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.queueRun({
        job: "bump",
        trigger: "manual",
        release: null,
      });

      const id = Option.getOrThrow(yield* store.claim(["bump"], "desktop")).id;

      const decision = {
        package: "timmo001/groundwork",
        from: "1.2.0",
        to: "1.3.0",
        model: "opencode/some-model",
        probability: 0.6,
        verdict: "check",
      } as const;

      const error = yield* store
        .recordRegressionDecision(id, "laptop", decision)
        .pipe(Effect.flip);

      expect(error._tag).toBe("RunNotClaimed");

      yield* store.recordRegressionDecision(id, "desktop", decision);
      yield* store.recordRegressionDecision(id, "desktop", {
        ...decision,
        model: "cloudflare/other-model",
      });

      expect(yield* store.regressionDecisions(0, decision.model)).toBe(1);
      expect(yield* store.regressionDecided({ ...decision, since: 0 })).toEqual(
        Option.some(0.6),
      );
      expect(
        yield* store.regressionDecided({ ...decision, to: "1.4.0", since: 0 }),
      ).toEqual(Option.none());
      expect(
        yield* store.regressionDecisions(
          Number.MAX_SAFE_INTEGER,
          decision.model,
        ),
      ).toBe(0);
      expect(
        yield* store.pruneRegressionDecisions(Number.MAX_SAFE_INTEGER),
      ).toBe(2);
      expect(yield* store.regressionDecisions(0, decision.model)).toBe(0);
    }),
  ));

test("a run for one repository reuses a waiting run for it or for every repository", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const queue = (repo: string | null = null) =>
        store.queueRun({
          job: "watch",
          trigger: "event",
          release: null,
          repo,
        });

      const first = yield* queue("timmo001/a");
      const again = yield* queue("Timmo001/A");
      const other = yield* queue("timmo001/b");
      const all = yield* queue();
      const later = yield* queue("timmo001/c");

      expect(first.repo).toBe("timmo001/a");
      expect(again.id).toBe(first.id);
      expect(other.id).not.toBe(first.id);
      expect(all.repo).toBeNull();
      expect(later.id).toBe(all.id);
    }),
  ));

test("a run for every repository takes over the waiting runs for one", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const queue = (
        repo: string | null,
        trigger: "event" | "manual" | "schedule",
      ) => store.queueRun({ job: "ci", trigger, release: null, repo });

      const first = yield* queue("timmo001/a", "event");
      const second = yield* queue("timmo001/b", "manual");
      const all = yield* queue(null, "schedule");

      // It takes the oldest's place, and stays manual for the one asked for
      expect(all.id).toBe(first.id);
      expect(all.repo).toBeNull();
      expect(all.trigger).toBe("manual");
      expect((yield* store.run(second.id).pipe(Effect.flip))._tag).toBe(
        "RunNotFound",
      );
      expect(
        (yield* store.runs({ job: "ci", state: "queued", limit: 10 })).map(
          (each) => each.id,
        ),
      ).toEqual([first.id]);
    }),
  ));

test("a batch queues a run for each repository, after the lane's other runs", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const waiting = yield* store.queueRun({
        job: "deps",
        trigger: "event",
        release: null,
        repo: "timmo001/a",
      });

      const batch = yield* store.queueBatch(
        { job: "deps", trigger: "schedule", release: null },
        ["timmo001/a", "timmo001/b"],
      );

      const sync = yield* store.queueRun({
        job: "sync",
        trigger: "schedule",
        release: null,
      });

      // The event's run joins the batch rather than queueing another
      expect(batch.map((each) => each.repo)).toEqual([
        "timmo001/a",
        "timmo001/b",
      ]);
      expect(batch[0]?.id).toBe(waiting.id);
      expect(batch[0]?.batch).not.toBeNull();
      expect(batch[1]?.batch).toBe(batch[0]?.batch);

      // A run for every repository leaves the batch's runs as they are
      const all = yield* store.queueRun({
        job: "deps",
        trigger: "schedule",
        release: null,
      });

      expect(all.repo).toBeNull();
      expect(all.batch).toBeNull();

      const order: Array<string> = [];

      for (;;) {
        const claimed = yield* store.claim(["deps", "sync"], "desktop");

        if (Option.isNone(claimed)) break;

        order.push(claimed.value.id);
      }

      expect(order).toEqual([sync.id, all.id, ...batch.map((each) => each.id)]);

      // The job's latest batch, as the Jobs page shows it
      yield* store.finish(batch[0]?.id ?? "", "desktop", "succeeded", null);

      expect((yield* store.latestBatches()).get("deps")).toEqual({
        id: batch[0]?.batch ?? "",
        queuedAt: batch[0]?.queuedAt ?? 0,
        total: 2,
        queued: 0,
        running: 1,
        passed: 1,
        failed: 0,
        finishedAt: null,
      });

      yield* store.finish(batch[1]?.id ?? "", "desktop", "failed", "broke");

      const ended = (yield* store.latestBatches()).get("deps");

      expect(ended?.failed).toBe(1);
      expect(ended?.finishedAt).not.toBeNull();
    }),
  ));

test("runs page with a before cursor, skipping and repeating none", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      // Different jobs, so none is covered by another waiting run
      for (const job of ["ci", "drift", "deps", "bump", "watch"]) {
        yield* store.queueRun({ job, trigger: "schedule", release: null });
      }

      const all = (yield* store.runs({ limit: 10 })).map((each) => each.id);
      const paged: string[] = [];
      let before: string | undefined;

      for (;;) {
        const page = yield* store.runs({ limit: 2, before });

        if (page.length === 0) break;

        paged.push(...page.map((each) => each.id));
        before = page.at(-1)?.id;
      }

      expect(all).toHaveLength(5);
      expect(paged).toEqual(all);
    }),
  ));

const timelineItem = (
  id: string,
  at: number,
  subject: Domain.TimelineSubject | null,
  actor = "someone",
): Domain.TimelineItem => ({
  id,
  kind: subject === null ? "release" : "comment",
  action: "commented",
  repo: "owner/repo",
  actor,
  at,
  title: id,
  url: `https://github.com/owner/repo/${id}`,
  subject,
});

const timelineSubject = (
  number: number,
  state: Domain.TimelineSubject["state"] = "open",
): Domain.TimelineSubject => ({
  key: `owner/repo#${number}`,
  kind: "pull_request",
  number,
  title: `Pull request ${number}`,
  state,
  author: "you",
  url: `https://github.com/owner/repo/pull/${number}`,
  labels: [],
});

test("Activity groups page by their latest item, each once, newest first", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const added = yield* store.recordTimeline("you", [
        timelineItem("a", 1, timelineSubject(1)),
        timelineItem("b", 5, timelineSubject(1)),
        timelineItem("c", 4, timelineSubject(2)),
        timelineItem("d", 3, null),
        timelineItem("e", 2, timelineSubject(3), "you"),
      ]);

      // Seen again, with its pull request merged since
      const again = yield* store.recordTimeline("you", [
        timelineItem("a", 1, timelineSubject(1, "merged")),
      ]);

      const keys: string[] = [];
      let before: string | undefined;

      for (;;) {
        const page = yield* store.timeline({ limit: 2, before });

        keys.push(...page.groups.map((group) => group.key));

        if (page.next === null) break;

        before = page.next;
      }

      const [first] = (yield* store.timeline({ limit: 1 })).groups;
      const yours = yield* store.timeline({ limit: 10, who: "you" });
      const others = yield* store.timeline({ limit: 10, who: "others" });

      expect([added, again]).toEqual([5, 0]);
      expect(keys).toEqual([
        "owner/repo#1",
        "owner/repo#2",
        "d",
        "owner/repo#3",
      ]);
      expect(first?.items.map((item) => item.id)).toEqual(["b", "a"]);
      expect(first?.subject?.state).toBe("merged");
      expect(yours.groups.map((group) => group.key)).toEqual(["owner/repo#3"]);
      expect(others.groups).toHaveLength(3);
    }),
  ));

test("runs keep only the states asked for, before a cursor too", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      for (const job of ["ci", "drift", "deps"]) {
        yield* store.queueRun({ job, trigger: "schedule", release: null });
      }

      const claimed = Option.getOrThrow(
        yield* store.claim(["drift"], "desktop"),
      );

      const all = yield* store.runs({ limit: 10 });
      const queued = yield* store.runs({ limit: 10, states: ["queued"] });

      const older = yield* store.runs({
        limit: 10,
        states: ["queued"],
        before: all[0]?.id,
      });

      expect(all).toHaveLength(3);
      expect(queued.map((each) => each.id)).not.toContain(claimed.id);
      expect(queued).toHaveLength(2);
      expect(older.every((each) => each.state === "queued")).toBe(true);
      expect(older.map((each) => each.id)).not.toContain(all[0]?.id);
    }),
  ));

test("a run asked for by hand is taken before older ones", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.queueRun({
        job: "drift",
        trigger: "schedule",
        release: null,
      });

      const asked = yield* store.queueRun({
        job: "deps",
        trigger: "manual",
        release: null,
      });

      const claimed = yield* store.claim(["drift", "deps"], "desktop");

      expect(Option.getOrThrow(claimed).id).toBe(asked.id);
    }),
  ));

test("a run waits while the same job runs for the same repository, but not another's", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const survey = (repo: string) =>
        store.queueRun({
          job: "wiki-survey",
          trigger: "manual",
          release: null,
          repo,
          command: { kind: "wiki-survey", repo },
        });

      const first = yield* survey("timmo001/a");

      yield* store.claim(["wiki-survey"], "desktop");

      yield* survey("timmo001/b");

      // queueRun only folds into a waiting run, so this one, with its own
      // head start, still waits behind the first
      const again = yield* store.queueRun({
        job: "wiki-survey",
        trigger: "manual",
        release: null,
        repo: "timmo001/a",
        command: {
          kind: "wiki-survey",
          repo: "timmo001/a",
          instructions: "Start with the queue",
        },
      });

      expect(again.id).not.toBe(first.id);

      const next = Option.getOrThrow(
        yield* store.claim(["wiki-survey"], "desktop"),
      );

      expect(next.repo).toBe("timmo001/b");
      expect(Option.isNone(yield* store.claim(["wiki-survey"], "laptop"))).toBe(
        true,
      );

      yield* store.finish(first.id, "desktop", "succeeded", null);

      expect(
        Option.getOrThrow(yield* store.claim(["wiki-survey"], "laptop")).id,
      ).toBe(again.id);
    }),
  ));

test("a command for one worker waits for that one", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.queueRun({
        job: "command",
        trigger: "manual",
        release: null,
        command: {
          kind: "start-agent",
          worker: "desktop",
          url: "https://github.com/owner/repo/pull/1",
          prompt: null,
        },
      });

      expect(Option.isNone(yield* store.claim(["command"], "laptop"))).toBe(
        true,
      );
      expect(Option.isSome(yield* store.claim(["command"], "desktop"))).toBe(
        true,
      );
    }),
  ));

test("only the worker running a run can report on it", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.queueRun({
        job: "releases",
        trigger: "manual",
        release: null,
      });

      const claimed = yield* store.claim(["releases"], "desktop");

      expect(Option.isSome(claimed)).toBe(true);
      expect(Option.isNone(yield* store.claim(["releases"], "laptop"))).toBe(
        true,
      );

      const id = Option.getOrThrow(claimed).id;

      const error = yield* store
        .finish(id, "laptop", "failed", null)
        .pipe(Effect.flip);

      expect(error._tag).toBe("RunNotClaimed");

      yield* store.finish(id, "desktop", "succeeded", null);

      expect((yield* store.run(id)).state).toBe("succeeded");
    }),
  ));

test("the scheduled catch-up waits for its first worker, and anyone takes one asked for", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const setup = (catchUp: Domain.CatchUpRole | null) => ({
        decisions: null,
        agents: [],
        launch: false,
        resume: false,
        review: false,
        catchUp,
        inbox: null,
      });

      yield* store.setAgents("desktop", setup("first"));
      yield* store.setAgents("station", setup("fallback"));
      yield* store.setAgents("laptop", setup("manual"));

      const scheduled = yield* store.queueRun({
        job: "catch-up",
        trigger: "schedule",
        release: null,
      });

      // Only just queued, so the fallback leaves it for the first a while
      expect(Option.isNone(yield* store.claim(["catch-up"], "station"))).toBe(
        true,
      );
      expect(Option.isNone(yield* store.claim(["catch-up"], "laptop"))).toBe(
        true,
      );
      expect(
        Option.getOrThrow(yield* store.claim(["catch-up"], "desktop")).id,
      ).toBe(scheduled.id);

      const asked = yield* store.queueRun({
        job: "catch-up",
        trigger: "manual",
        release: null,
        command: { kind: "catch-up", worker: "laptop" },
      });

      expect(Option.isNone(yield* store.claim(["catch-up"], "station"))).toBe(
        true,
      );
      expect(
        Option.getOrThrow(yield* store.claim(["catch-up"], "laptop")).id,
      ).toBe(asked.id);
    }),
  ));

test("a worker asking for work again with the same setup changes nothing a reader shows", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const setup = (inbox: string | null) => ({
        decisions: null,
        agents: [],
        launch: false,
        resume: false,
        review: false,
        catchUp: null,
        inbox,
      });

      const machine = { stages: ["packages"], only: false };

      expect(
        (yield* store.setAgents("desktop", setup(null), machine)).changed,
      ).toBe(true);
      expect(
        (yield* store.setAgents("desktop", setup(null), machine)).changed,
      ).toBe(false);
      expect(
        (yield* store.setAgents("desktop", setup("https://inbox/"), machine))
          .changed,
      ).toBe(true);
      expect(
        (yield* store.setAgents("desktop", setup("https://inbox/"))).changed,
      ).toBe(true);
    }),
  ));

test("the Catch up page reads failures, Upkeep's changes and the rules it was sent", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* finished("ci", "failed", "timmo001/a");

      yield* store.recordCatchUpRules({
        areas: [],
        workSites: ["github.com/org"],
        priorityRepos: [],
        hubAt: 8,
      });

      const page = yield* store.catchUp(undefined);

      expect(page.unsorted).toBe(false);
      expect(page.marks).toEqual({ work: null, personal: null });
      expect(page.now.map((item) => [item.kind, item.repo])).toEqual([
        ["ci-red", "timmo001/a"],
      ]);

      yield* store.caughtUp({ contexts: "work", at: page.at });

      expect((yield* store.catchUp(undefined)).marks.work).toBe(page.at);
    }),
  ));

test("a run's period is kept through later reports", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.queueRun({
        job: "timeline",
        trigger: "manual",
        release: null,
      });

      const id = Option.getOrThrow(
        yield* store.claim(["timeline"], "desktop"),
      ).id;

      expect((yield* store.run(id)).period).toBeNull();

      const period = { from: 1000, to: 2000, unread: true };

      yield* store.report(id, "desktop", { period });
      yield* store.report(id, "desktop", { summary: "Between ..." });

      expect((yield* store.run(id)).period).toEqual(period);
    }),
  ));

test("a lost or interrupted run is requeued once, then fails", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const queued = yield* store.queueRun({
        job: "releases",
        trigger: "manual",
        release: null,
      });

      yield* store.claim(["releases"], "desktop");

      const lost = yield* store.failLost(Date.now() + 1);

      expect(lost.requeued.map((run) => run.state)).toEqual(["queued"]);
      expect(lost.failed).toEqual([]);

      yield* store.claim(["releases"], "laptop");

      expect(Option.isNone(yield* store.requeue(queued.id, "laptop"))).toBe(
        true,
      );

      const again = yield* store.failLost(Date.now() + 1);

      expect(again.requeued).toEqual([]);
      expect(again.failed.map((run) => run.state)).toEqual(["failed"]);
    }),
  ));

test("an interrupted run goes back to the front of the queue", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const first = yield* store.queueRun({
        job: "releases",
        trigger: "manual",
        release: null,
      });

      yield* store.claim(["releases"], "desktop");

      yield* store.queueRun({
        job: "labels",
        trigger: "manual",
        release: null,
      });

      const requeued = yield* store.requeue(first.id, "desktop");

      expect(Option.getOrThrow(requeued).worker).toBeNull();

      const next = yield* store.claim(["releases", "labels"], "laptop");

      expect(Option.getOrThrow(next).id).toBe(first.id);
    }),
  ));

test("cancelling drops a queued run and stops a running one", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const queued = yield* store.queueRun({
        job: "labels",
        trigger: "manual",
        release: null,
      });

      expect((yield* store.cancel(queued.id, "aidan")).dropped).toBe(true);
      expect((yield* store.run(queued.id).pipe(Effect.flip))._tag).toBe(
        "RunNotFound",
      );

      yield* store.queueRun({
        job: "releases",
        trigger: "manual",
        release: null,
      });

      const id = Option.getOrThrow(
        yield* store.claim(["releases"], "desktop"),
      ).id;

      const cancelled = yield* store.cancel(id, "aidan");

      expect(cancelled.dropped).toBe(false);
      expect(cancelled.run.state).toBe("cancelled");
      expect(cancelled.run.error).toBe("Cancelled by aidan");
      expect(
        (yield* store.heartbeat(id, "desktop").pipe(Effect.flip))._tag,
      ).toBe("RunNotClaimed");
      expect((yield* store.cancel(id, "aidan").pipe(Effect.flip))._tag).toBe(
        "RunFinished",
      );
    }),
  ));

test("dropping a queued retry leaves its failure failed, with no retry", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const failed = yield* finished("labels", "failed");

      const retry = yield* store.queueRun({
        job: "labels",
        trigger: "manual",
        release: null,
        repo: null,
      });

      yield* store.retried(failed.id, retry.id);
      yield* store.cancel(retry.id, "aidan");

      expect(yield* store.run(failed.id)).toMatchObject({
        state: "failed",
        retry: null,
      });
    }),
  ));

test("a removed job's failures are settled and its queued runs dropped", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const gone = yield* finished("renovate", "failed");
      const kept = yield* finished("labels", "failed");

      const retry = yield* store.queueRun({
        job: "renovate",
        trigger: "manual",
        release: null,
        repo: null,
      });

      yield* store.retried(gone.id, retry.id);

      expect(yield* store.settleRemovedJobs()).toEqual(["renovate"]);
      expect((yield* store.run(retry.id).pipe(Effect.flip))._tag).toBe(
        "RunNotFound",
      );
      expect(yield* store.run(gone.id)).toMatchObject({
        state: "cancelled",
        attention: false,
      });
      expect((yield* store.run(kept.id)).state).toBe("failed");
      expect(yield* store.settleRemovedJobs()).toEqual([]);
    }),
  ));

test("a heal's record fills in as its worker reports", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.queueRun({
        job: "heal",
        trigger: "heal",
        release: null,
        heal: {
          of: "failed-run",
          job: "bump",
          target: { kind: "consumer", repo: "timmo001/a" },
        },
      });

      const id = Option.getOrThrow(yield* store.claim(["heal"], "desktop")).id;

      yield* store.updateHeal(id, "desktop", {
        decision: "retry",
        reason: "A flaky network call",
        decidedBy: "cloudflare/clef",
        action: "Queued bump again",
      });
      yield* store.updateHeal(id, "desktop", { action: "Watched it pass" });

      const healed = yield* store.run(id);

      expect(healed.heal).toEqual({
        of: "failed-run",
        job: "bump",
        target: { kind: "consumer", repo: "timmo001/a" },
        decision: "retry",
        reason: "A flaky network call",
        decidedBy: "cloudflare/clef",
        model: null,
        variant: null,
        actions: ["Queued bump again", "Watched it pass"],
        commit: null,
        session: null,
        directory: null,
        shared: false,
        issue: null,
      });
      expect(
        yield* store.healsSince(
          "bump",
          { kind: "consumer", repo: "timmo001/a" },
          0,
        ),
      ).toBe(1);
      expect(
        yield* store.healsSince(
          "bump",
          { kind: "consumer", repo: "timmo001/b" },
          0,
        ),
      ).toBe(0);
      expect(yield* store.healsSince("labels", { kind: "upkeep" }, 0)).toBe(0);
    }),
  ));

test("a heal of several consumers reads back and counts for each of them", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const target = {
        kind: "consumers" as const,
        repos: ["timmo001/a", "timmo001/b"],
      };

      const queued = yield* store.queueRun({
        job: "heal",
        trigger: "heal",
        release: null,
        heal: { of: "failed-run", job: "bump", target },
      });

      expect((yield* store.run(queued.id)).heal?.target).toEqual(target);

      for (const repo of ["timmo001/a", "timmo001/b"])
        expect(
          yield* store.healsSince("bump", { kind: "consumer", repo }, 0),
        ).toBe(1);

      expect(
        yield* store.healsSince(
          "bump",
          { kind: "consumer", repo: "timmo001/c" },
          0,
        ),
      ).toBe(0);
    }),
  ));

test("a heal reads the finished heals of its job and target before it", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const healed = Effect.fnUntraced(function* (of: string, repo: string) {
        yield* store.queueRun({
          job: "heal",
          trigger: "heal",
          release: null,
          heal: { of, job: "bump", target: { kind: "consumer", repo } },
        });

        const id = Option.getOrThrow(
          yield* store.claim(["heal"], "desktop"),
        ).id;

        yield* store.report(id, "desktop", { summary: `Healed ${of}` });
        yield* store.finish(id, "desktop", "succeeded", null);

        return id;
      });

      const first = yield* healed("run-1", "timmo001/a");

      yield* healed("run-2", "timmo001/b");

      const current = yield* store.queueRun({
        job: "heal",
        trigger: "heal",
        release: null,
        heal: {
          of: "run-3",
          job: "bump",
          target: { kind: "consumer", repo: "timmo001/a" },
        },
      });

      const a = { kind: "consumer" as const, repo: "timmo001/a" };

      const earlier = yield* store.earlierHeals(current.id, "bump", a, 5);

      expect(earlier.map(({ id, summary }) => [id, summary])).toEqual([
        [first, "Healed run-1"],
      ]);
      expect(yield* store.earlierHeals(first, "bump", a, 5)).toEqual([]);
      expect(yield* store.earlierHeals(current.id, "deps", a, 5)).toEqual([]);
    }),
  ));

test("a heal's shared session can be read back by its ID", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.queueRun({
        job: "heal",
        trigger: "heal",
        release: null,
        heal: {
          of: "failed-run",
          job: "bump",
          target: { kind: "consumer", repo: "timmo001/a" },
        },
      });

      const id = Option.getOrThrow(yield* store.claim(["heal"], "desktop")).id;

      expect((yield* store.session("ses_a").pipe(Effect.flip))._tag).toBe(
        "SessionNotFound",
      );

      yield* store.updateHeal(id, "desktop", { session: "ses_a" });
      yield* store.shareSession(id, "desktop", {
        repo: "timmo001/a",
        export: '{"old":true}',
      });
      yield* store.shareSession(id, "desktop", {
        repo: "timmo001/a",
        export: '{"info":{}}',
      });

      expect((yield* store.run(id)).heal?.shared).toBe(true);
      expect(yield* store.session("ses_a")).toEqual({
        repo: "timmo001/a",
        export: '{"info":{}}',
      });
      expect(
        (yield* store
          .shareSession(id, "laptop", { repo: "timmo001/a", export: "{}" })
          .pipe(Effect.flip))._tag,
      ).toBe("RunNotClaimed");
    }),
  ));

test("dismissing a heal's entry or run clears what it needs", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      /** A finished heal of bump for `repo` that chose a fix and needs a person. */
      const needing = Effect.fnUntraced(function* (repo: string) {
        yield* store.queueRun({
          job: "heal",
          trigger: "heal",
          release: null,
          heal: {
            of: `failed-${repo}`,
            job: "bump",
            target: { kind: "consumer", repo },
          },
        });

        const id = Option.getOrThrow(
          yield* store.claim(["heal"], "desktop"),
        ).id;

        yield* store.updateHeal(id, "desktop", { decision: "fix" });
        yield* store.report(id, "desktop", { attention: true });
        yield* store.finish(id, "desktop", "succeeded", null);

        return id;
      });

      const first = yield* needing("timmo001/a");
      const second = yield* needing("timmo001/b");

      const needs = () => store.needsYou();

      const [entry] = yield* needs();

      expect(entry?.run).toBe(second);

      yield* store.dismiss(entry?.id ?? "");

      expect((yield* store.run(first)).attention).toBe(false);
      expect((yield* store.run(second)).attention).toBe(false);

      const third = yield* needing("timmo001/c");

      expect((yield* needs()).length).toBe(1);

      const dismissed = yield* store.dismissRun(third);

      expect(dismissed.attention).toBe(false);
      expect(yield* needs()).toEqual([]);
    }),
  ));

test("dismissing the latest of a job's heals keeps the entry for the ones still waiting", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const needing = Effect.fnUntraced(function* (repo: string) {
        yield* store.queueRun({
          job: "heal",
          trigger: "heal",
          release: null,
          heal: {
            of: `failed-${repo}`,
            job: "drift",
            target: { kind: "consumer", repo },
          },
        });

        const id = Option.getOrThrow(
          yield* store.claim(["heal"], "desktop"),
        ).id;

        yield* store.updateHeal(id, "desktop", { decision: "fix" });
        yield* store.report(id, "desktop", {
          summary: `Left ${repo} for you`,
          attention: true,
        });
        yield* store.finish(id, "desktop", "succeeded", null);

        return id;
      });

      const first = yield* needing("timmo001/a");
      const second = yield* needing("timmo001/b");

      const needs = () => store.needsYou();

      yield* store.dismissRun(second);

      const [entry] = yield* needs();

      expect(entry?.run).toBe(first);
      expect(entry?.detail).toBe("Left timmo001/a for you");

      yield* store.dismissRun(first);

      expect(yield* needs()).toEqual([]);
    }),
  ));

test("a run that isn't a heal needs you when it leaves something for you", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.queueRun({ job: "bump", trigger: "manual", release: null });

      const id = Option.getOrThrow(yield* store.claim(["bump"], "desktop")).id;

      yield* store.report(id, "desktop", { attention: true });
      yield* store.report(id, "desktop", { summary: "Held an update back" });

      const needs = () => store.needsYou();

      const [entry] = yield* needs();

      expect(entry?.run).toBe(id);
      expect(entry?.detail).toBe("Held an update back");
      expect(entry?.count).toBe(1);

      yield* store.dismissRun(id);

      expect(yield* needs()).toEqual([]);
    }),
  ));

const needsEntries = Effect.gen(function* () {
  return yield* (yield* Store).needsYou();
});

test("a failure that needs you stops needing you once a later run passes", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.queueRun({
        job: "labels",
        trigger: "manual",
        release: null,
      });

      const id = Option.getOrThrow(
        yield* store.claim(["labels"], "desktop"),
      ).id;

      yield* store.report(id, "desktop", { attention: true });
      yield* store.finish(id, "desktop", "failed", "Red");

      expect((yield* needsEntries).map((entry) => entry.run)).toEqual([id]);

      const passed = yield* finished("labels", "succeeded");

      expect(yield* store.run(id)).toMatchObject({
        settledBy: passed.id,
        attention: false,
      });
      expect(yield* needsEntries).toEqual([]);
    }),
  ));

test("a run that held a skill change stops needing you once it lands", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.queueRun({
        job: "skill-change",
        trigger: "manual",
        release: null,
        command: {
          kind: "skill-start",
          repo: "timmo001/skills",
          title: "gh-stack v2",
          skills: ["gh-stack"],
          work: "release",
          reason: "Upstream moved",
        },
      });

      const id = Option.getOrThrow(
        yield* store.claim(["skill-change"], "desktop"),
      ).id;

      yield* store.putSkillChange("held", "desktop", {
        repo: "timmo001/skills",
        title: "gh-stack v2",
        skills: ["gh-stack"],
        work: "release",
        reason: "Upstream moved",
        base: "abc",
        patch: "patch",
        subject: "Update skill: gh-stack",
        summary: null,
        session: null,
        directory: "/tmp/gh-stack",
        state: "waiting",
        commit: null,
        note: null,
      });
      yield* store.report(id, "desktop", { attention: true });
      yield* store.finish(id, "desktop", "succeeded", null);

      expect((yield* needsEntries).map((entry) => entry.run)).toEqual([id]);

      yield* store.setSkillChangeState("held", {
        state: "landed",
        commit: "def",
      });

      expect((yield* store.run(id)).attention).toBe(false);
      expect(yield* needsEntries).toEqual([]);
    }),
  ));

test("a wiki run claims the oldest entries that fit one prompt, leaving the rest waiting", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.queueRun({
        job: "wiki",
        trigger: "manual",
        release: null,
        command: null,
      });

      const id = Option.getOrThrow(yield* store.claim(["wiki"], "desktop")).id;

      // Ten entries of about 7,500 characters: three fit the 30,000 budget
      for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
        yield* store.addWikiEntry({
          about: `Source ${n}`,
          text: "x".repeat(7500),
        });

      const claimed = yield* store.claimWikiEntries(id);

      expect(claimed.map((entry) => entry.about)).toEqual(
        [1, 2, 3].map((n) => `Source ${n}`),
      );
      expect(yield* store.wikiEntriesWaiting()).toBe(7);
    }),
  ));

test("a wiki run files a group sent together as one, apart from entries sent alone", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const claimed = Effect.fnUntraced(function* () {
        yield* store.queueRun({
          job: "wiki",
          trigger: "manual",
          release: null,
          command: null,
        });

        const id = Option.getOrThrow(
          yield* store.claim(["wiki"], "desktop"),
        ).id;

        const entries = yield* store.claimWikiEntries(id);

        yield* store.settleWikiEntries(id, {
          ids: entries.map((entry) => entry.id),
          state: "filed",
          commit: null,
          note: null,
        });
        yield* store.finish(id, "desktop", "succeeded", null);

        return entries.map((entry) => entry.about);
      });

      yield* store.addWikiEntry({ about: "Alone 1", text: "First" });

      // Twelve together, more than ten entries sent alone would make
      yield* store.addWikiEntries(
        Array.from({ length: 12 }, (_, n) => ({
          about: `Group ${n + 1}`,
          text: "Part of one piece of work",
        })),
        null,
      );

      yield* store.addWikiEntry({ about: "Alone 2", text: "Second" });

      // Which goes first rests on the clock, but neither run mixes them
      const runs = [yield* claimed(), yield* claimed()].toSorted(
        (a, b) => a.length - b.length,
      );

      expect(runs[0]?.toSorted()).toEqual(["Alone 1", "Alone 2"]);
      // In the order they were sent
      expect(runs[1]).toEqual(
        Array.from({ length: 12 }, (_, n) => `Group ${n + 1}`),
      );
      expect(yield* store.wikiEntriesWaiting()).toBe(0);
    }),
  ));

test("a wiki entry is filed by one run, and one a lost run held comes back", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const claimed = Effect.fnUntraced(function* () {
        yield* store.queueRun({
          job: "wiki",
          trigger: "manual",
          release: null,
          command: null,
        });

        return Option.getOrThrow(yield* store.claim(["wiki"], "desktop")).id;
      });

      const states = Effect.map(store.wikiEntries(), (entries) =>
        entries.map((entry) => [entry.about, entry.state, entry.commit]),
      );

      yield* store.addWikiEntry({
        about: "WCAG 2.2",
        text: "Target size",
        instructions: "Start with the dashboard's buttons",
      });

      const first = yield* claimed();

      // The filing run gets the entry's head start with it
      expect(
        (yield* store.claimWikiEntries(first)).map((entry) => [
          entry.about,
          entry.instructions,
        ]),
      ).toEqual([["WCAG 2.2", "Start with the dashboard's buttons"]]);

      // Another run waits for the first rather than filing beside it
      yield* store.queueRun({
        job: "wiki",
        trigger: "manual",
        release: null,
        command: null,
      });

      expect(Option.isNone(yield* store.claim(["wiki"], "laptop"))).toBe(true);

      yield* store.settleWikiEntries(first, {
        ids: (yield* store.wikiEntries()).map((entry) => entry.id),
        state: "filed",
        commit: "abc",
        note: null,
      });
      yield* store.finish(first, "desktop", "succeeded", null);

      expect(yield* states).toEqual([["WCAG 2.2", "filed", "abc"]]);

      const second = yield* claimed();

      yield* store.addWikiEntry({ about: "Material 3", text: "Motion" });
      yield* store.claimWikiEntries(second);
      yield* store.finish(second, "desktop", "failed", "lost");

      const third = yield* claimed();

      expect(
        (yield* store.claimWikiEntries(third)).map((entry) => entry.about),
      ).toEqual(["Material 3"]);
    }),
  ));

test("a wiki entry queued again by a failed run is filed by the next", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const claimed = Effect.fnUntraced(function* () {
        yield* store.queueRun({
          job: "wiki",
          trigger: "manual",
          release: null,
          command: null,
        });

        return Option.getOrThrow(yield* store.claim(["wiki"], "desktop")).id;
      });

      yield* store.addWikiEntry({ about: "WCAG 2.2", text: "Target size" });

      const first = yield* claimed();
      const entries = yield* store.claimWikiEntries(first);

      // Git failed around the agent, so the entry waits again, the run's
      // failure not carried on it
      yield* store.settleWikiEntries(first, {
        ids: entries.map((entry) => entry.id),
        state: "queued",
        commit: null,
        note: "git fetch failed",
      });
      yield* store.finish(first, "desktop", "failed", "git fetch failed");

      expect(
        (yield* store.wikiEntries()).map((entry) => [entry.state, entry.note]),
      ).toEqual([["queued", null]]);

      const second = yield* claimed();

      expect(
        (yield* store.claimWikiEntries(second)).map((entry) => entry.about),
      ).toEqual(["WCAG 2.2"]);
    }),
  ));

/** How each run in a row ends: filing its batch, the agent failing it, or a failure around the agent putting it back. */
const wikiOutcomes = gen.array(gen.constantFrom("filed", "failed", "queued"), {
  minLength: 1,
  maxLength: 8,
});

propTest(
  "a wiki run that puts its entries back never starts another, so a lasting failure can't loop",
  // Each case builds a store, so fewer of them, with room on a busy machine
  { maxRuns: 25, timeout: 30_000 },
  property(gen.int({ min: 1, max: 12 }), wikiOutcomes, (count, outcomes, cx) =>
    run(
      Effect.gen(function* () {
        const store = yield* Store;

        for (let index = 0; index < count; index += 1)
          yield* store.addWikiEntry({ about: `Entry ${index}`, text: "x" });

        // As the server does: a run when the entries were sent, then one
        // more each time the store says one should follow
        let runs = 0;
        let follows = true;

        while (follows) {
          // A row of runs ends within the entries and outcomes there are,
          // or it's looping
          expect(runs).toBeLessThanOrEqual(count + outcomes.length);

          const state = outcomes[runs % outcomes.length] ?? "queued";

          yield* store.queueRun({
            job: "wiki",
            trigger: "manual",
            release: null,
            command: null,
          });

          const id = Option.getOrThrow(
            yield* store.claim(["wiki"], "desktop"),
          ).id;

          const entries = yield* store.claimWikiEntries(id);

          follows = yield* store.settleWikiEntries(id, {
            ids: entries.map((entry) => entry.id),
            state,
            commit: state === "filed" ? "abc1234" : null,
            note: state === "filed" ? null : "Couldn't get a GitHub token",
          });

          yield* store.finish(
            id,
            "desktop",
            state === "filed" ? "succeeded" : "failed",
            null,
          );

          runs += 1;

          if (state === "queued") {
            cx.collect("put back");
            expect(follows).toBe(false);
          } else expect(follows).toBe((yield* store.wikiEntriesWaiting()) > 0);
        }
      }),
    ),
  ),
);

test("a source is pending on first sight and when it moves, until reviewed", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const repo = "timmo001/groundwork";

      const check = (seen: string | null, error: string | null = null) =>
        store.recordSourceChecks(repo, [
          { source: "WCAG 2.2", link: "https://w3.org/wcag", seen, error },
        ]);

      const state = Effect.map(store.sourceStates([repo]), (states) =>
        states.map((each) => [each.seen, each.previous, each.pending]),
      );

      yield* check("aaa");
      expect(yield* state).toEqual([["aaa", null, true]]);

      yield* store.settleSourceReview(repo, ["WCAG 2.2"]);
      yield* check("aaa");
      expect(yield* state).toEqual([["aaa", null, false]]);

      // A failed read keeps what was seen
      yield* check(null, "timed out");
      expect(yield* state).toEqual([["aaa", null, false]]);

      // Two moves before a review keep where it moved from
      yield* check("bbb");
      yield* check("ccc");
      expect(yield* state).toEqual([["ccc", "aaa", true]]);

      // A link the file no longer lists is forgotten
      yield* store.recordSourceChecks(repo, []);
      expect(yield* state).toEqual([]);
    }),
  ));

test("a dropped proposal isn't raised again, and one put off comes back when due", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const repo = "timmo001/groundwork";

      const propose = (title: string) =>
        store.putProposals(repo, "held", [
          { title, why: "WCAG 2.2 added it", how: "Raise the minimum" },
        ]);

      const states = Effect.map(store.proposals(), (all) =>
        all
          .map((each) => [each.title, each.state])
          .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
      );

      const [target] = yield* propose("Larger targets");
      const [motion] = yield* propose("Shorter motion");

      // The same title again updates the waiting one rather than adding one
      yield* propose("Larger targets");
      expect(yield* states).toEqual([
        ["Larger targets", "waiting"],
        ["Shorter motion", "waiting"],
      ]);

      yield* store.updateProposal(target?.id ?? "", { state: "dropped" });
      expect(yield* propose("Larger targets")).toEqual([]);

      yield* store.updateProposal(motion?.id ?? "", {
        state: "later",
        until: 1,
      });
      expect(yield* states).toEqual([
        ["Larger targets", "dropped"],
        ["Shorter motion", "waiting"],
      ]);
    }),
  ));

test("one worker asks about each proposal, again after a rewrite, until its outcome is said", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const [proposal] = yield* store.putProposals(
        "timmo001/groundwork",
        "held",
        [
          {
            title: "Larger targets",
            why: "WCAG 2.2 added it",
            how: "Raise it",
          },
        ],
      );

      const id = proposal?.id ?? "";

      const asking = (worker: string) =>
        Effect.map(store.proposalsAsking(worker), (all) =>
          all.map((each) => each.id),
        );

      // Waiting and unasked, any worker may take it, and only one does
      expect(yield* asking("desktop")).toEqual([id]);
      expect(yield* store.takeProposal(id, "station")).toBe(true);
      expect(yield* store.takeProposal(id, "desktop")).toBe(false);
      expect(yield* asking("desktop")).toEqual([]);

      yield* store.proposalAsked(id, "msg_1/q-1", "thr_1");
      expect((yield* store.proposal(id)).asked).toBe("msg_1/q-1");

      // While an agent rewrites it, it's left alone once its outcome is said
      yield* store.queueRun({
        job: "proposal",
        trigger: "manual",
        release: null,
        command: { kind: "proposal-revise", proposal: id, comment: "Shorter" },
      });
      expect(yield* asking("station")).toEqual([id]);
      yield* store.proposalAsked(id, null, null);
      expect(yield* asking("station")).toEqual([]);
      expect((yield* store.proposal(id)).thread).toBe("thr_1");

      // Answered elsewhere while asked, the asker still says what came of it
      yield* store.proposalAsked(id, "msg_2/q-1", null);
      yield* store.updateProposal(id, { state: "dropped" });
      expect(yield* asking("station")).toEqual([id]);
      yield* store.proposalAsked(id, null, null);
      expect(yield* asking("station")).toEqual([]);
    }),
  ));

test("the wiki's search finds pages by every word, and replacing the pages replaces it", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const page = (path: string, title: string, body: string) => ({
        path,
        title,
        kind: "spec",
        repos: ["timmo001/groundwork"],
        links: ["https://example.com/spec"],
        tags: [],
        checked: "2026-12-07",
        body,
      });

      yield* store.putWikiPages([
        page(
          "sources/wcag-2-2",
          "WCAG 2.2",
          "Targets are at least 24 by 24 pixels.",
        ),
        page(
          "sources/material-3",
          "Material 3",
          "Motion durations and easing.",
        ),
      ]);

      const paths = (text: string) =>
        Effect.map(store.searchWiki(text), (hits) =>
          hits.map((hit) => hit.path),
        );

      expect(yield* paths("target pixels")).toEqual(["sources/wcag-2-2"]);
      // A part-typed last word still matches, and FTS5 syntax is just words
      expect(yield* paths("easi")).toEqual(["sources/material-3"]);
      expect(yield* paths('motion OR "')).toEqual([]);

      yield* store.putWikiPages([page("sources/qmd", "QMD", "Local search.")]);
      expect(yield* paths("target")).toEqual([]);
      expect(yield* store.wikiPages()).toMatchObject([
        { path: "sources/qmd", links: ["https://example.com/spec"], tags: [] },
      ]);
    }),
  ));

test("source reviews are queued up to the day's allowance, oldest first", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const first = yield* store.queueSourceReviews(
        ["timmo001/a", "timmo001/b", "timmo001/c"],
        2,
      );

      expect(first).toEqual({
        queued: ["timmo001/a", "timmo001/b"],
        waiting: ["timmo001/c"],
      });

      expect(yield* store.queueSourceReviews(["timmo001/c"], 2)).toEqual({
        queued: [],
        waiting: ["timmo001/c"],
      });
    }),
  ));

test("settling a job's heals clears its entry once none still needs a person", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const needing = Effect.fnUntraced(function* (repo: string) {
        yield* store.queueRun({
          job: "heal",
          trigger: "heal",
          release: null,
          heal: {
            of: `failed-${repo}`,
            job: "sync",
            target: { kind: "consumer", repo },
          },
        });

        const id = Option.getOrThrow(
          yield* store.claim(["heal"], "desktop"),
        ).id;

        yield* store.updateHeal(id, "desktop", { decision: "fix" });
        yield* store.report(id, "desktop", { attention: true });
        yield* store.finish(id, "desktop", "succeeded", null);

        return id;
      });

      const first = yield* needing("timmo001/a");
      const second = yield* needing("timmo001/b");

      const needs = () => store.needsYou();

      expect((yield* store.healsNeeding("sync")).map(({ id }) => id)).toEqual([
        first,
        second,
      ]);

      yield* store.settleHeals("sync", [first]);

      expect((yield* store.run(first)).attention).toBe(false);
      expect((yield* needs()).length).toBe(1);

      yield* store.settleHeals("sync", [second]);

      expect(yield* store.healsNeeding("sync")).toEqual([]);
      expect(yield* needs()).toEqual([]);
    }),
  ));

test("a failed run follows its heal's retry, and the retry passing heals it", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const failed = yield* finished("labels", "failed");

      expect(failed.state).toBe("failed");

      const heal = yield* store.queueRun({
        job: "heal",
        trigger: "heal",
        release: null,
        heal: { of: failed.id, job: "labels", target: { kind: "upkeep" } },
      });

      expect(yield* store.run(failed.id)).toMatchObject({
        state: "healing",
        heals: [heal.id],
      });

      yield* store.claim(["heal"], "desktop");
      yield* store.updateHeal(heal.id, "desktop", { decision: "retry" });

      const retry = yield* store.queueRun({
        job: "labels",
        trigger: "heal",
        release: null,
      });

      yield* store.retried(heal.id, retry.id);
      yield* store.finish(heal.id, "desktop", "succeeded", null);

      expect((yield* store.run(heal.id)).state).toBe("retried");
      expect(yield* store.run(failed.id)).toMatchObject({
        state: "retrying",
        retry: retry.id,
      });
      expect((yield* store.run(retry.id)).retryOf).toBe(failed.id);

      yield* store.claim(["labels"], "desktop");
      yield* store.finish(retry.id, "desktop", "succeeded", null);

      expect(yield* store.run(failed.id)).toMatchObject({
        state: "healed",
        settledBy: retry.id,
      });
    }),
  ));

test("a handoff's heals settle themselves, and then the failures it retried", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const first = yield* finished("drift-review", "failed");
      const second = yield* finished("drift-review", "failed");

      const handoff = yield* store.queueRun({
        job: "drift-review",
        trigger: "manual",
        release: null,
      });

      yield* store.retried(first.id, handoff.id);
      yield* store.retried(second.id, handoff.id);
      yield* store.claim(["drift-review"], "desktop");
      yield* store.finish(handoff.id, "desktop", "handed-off", null);

      // Both go back to failed, not only the one the retry points back to
      for (const { id } of [first, second])
        expect((yield* store.run(id)).state).toBe("failed");

      const heals = [];

      for (const repo of ["timmo001/a", "timmo001/b"])
        heals.push(
          yield* store.queueRun({
            job: "heal",
            trigger: "heal",
            release: null,
            heal: {
              of: handoff.id,
              job: "drift-review",
              target: { kind: "consumer", repo },
            },
          }),
        );

      const [fixed, asking] = heals;

      if (fixed === undefined || asking === undefined)
        throw new Error("Both heals should be queued");

      yield* store.claim(["heal"], "desktop");
      yield* store.updateHeal(fixed.id, "desktop", { commit: "abc123" });
      yield* store.finish(fixed.id, "desktop", "succeeded", null);

      yield* store.claim(["heal"], "desktop");
      yield* store.report(asking.id, "desktop", { attention: true });
      yield* store.finish(asking.id, "desktop", "succeeded", null);

      expect(yield* store.run(fixed.id)).toMatchObject({
        state: "fix-pushed",
        settledBy: fixed.id,
      });
      expect(yield* store.run(asking.id)).toMatchObject({
        state: "needs-you",
        settledBy: null,
      });

      for (const { id } of [first, second])
        expect((yield* store.run(id)).state).toBe("failed");

      yield* store.dismissRun(asking.id);

      expect((yield* store.run(asking.id)).settledBy).toBe(asking.id);

      for (const { id } of [first, second])
        expect(yield* store.run(id)).toMatchObject({
          state: "recovered",
          settledBy: handoff.id,
        });
    }),
  ));

test("a later heal of a repository settles an earlier handoff's that broke", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const healOf = Effect.fnUntraced(function* (outcome: Domain.Outcome) {
        const handoff = yield* finished("drift", "handed-off");

        const heal = yield* store.queueRun({
          job: "heal",
          trigger: "heal",
          release: null,
          heal: {
            of: handoff.id,
            job: "drift",
            target: { kind: "consumer", repo: "timmo001/a" },
          },
        });

        yield* store.claim(["heal"], "desktop");

        return yield* store.finish(heal.id, "desktop", outcome, null);
      });

      const broke = yield* healOf("failed");

      expect(yield* store.run(broke.id)).toMatchObject({
        state: "failed",
        settledBy: null,
      });

      const later = yield* healOf("succeeded");

      expect(yield* store.run(later.id)).toMatchObject({
        state: "nothing-to-fix",
        settledBy: later.id,
      });
      expect((yield* store.run(broke.id)).settledBy).toBe(later.id);
    }),
  ));

test("a failure joining a heal under way follows it, and stays open until a run passes", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const first = yield* finished("labels", "failed");

      const heal = yield* store.queueRun({
        job: "heal",
        trigger: "heal",
        release: null,
        heal: { of: first.id, job: "labels", target: { kind: "upkeep" } },
      });

      const second = yield* finished("labels", "failed");

      expect((yield* store.activeHeals("labels")).map(({ id }) => id)).toEqual([
        heal.id,
      ]);

      yield* store.joinHeal(second.id, heal.id);

      yield* store.claim(["heal"], "desktop");
      yield* store.updateHeal(heal.id, "desktop", {
        decision: "fix",
        session: "ses_a",
      });

      for (const { id } of [first, second])
        expect((yield* store.run(id)).state).toBe("with-agent");

      yield* store.report(heal.id, "desktop", { attention: true });
      yield* store.finish(heal.id, "desktop", "succeeded", null);

      expect((yield* store.run(heal.id)).state).toBe("needs-you");
      expect(
        (yield* store.runs({ open: true, limit: 10 })).map(({ id, state }) => [
          id,
          state,
        ]),
      ).toEqual([
        [second.id, "needs-you"],
        [first.id, "needs-you"],
      ]);

      const passed = yield* finished("labels", "succeeded");

      for (const { id } of [first, second])
        expect(yield* store.run(id)).toMatchObject({
          state: "healed",
          settledBy: passed.id,
        });

      expect(yield* store.runs({ open: true, limit: 10 })).toEqual([]);
    }),
  ));

test("a skill change settles on a later review of its skills, and a command is never open", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const review = (skills: ReadonlyArray<string>, reason: string) =>
        Effect.gen(function* () {
          const queued = yield* store.queueRun({
            job: "skill-change",
            trigger: "manual",
            release: null,
            command: {
              kind: "skill-start",
              repo: "timmo001/skills",
              title: skills.join(", "),
              skills,
              work: "review",
              reason,
            },
          });

          yield* store.claim(["skill-change"], "desktop");

          return queued;
        });

      const failed = yield* review(["testing"], "Upstream moved");

      yield* store.finish(failed.id, "desktop", "failed", "No opencode2");

      const command = yield* store.queueRun({
        job: "command",
        trigger: "manual",
        release: null,
        command: {
          kind: "start-agent",
          worker: "desktop",
          url: "https://github.com/owner/repo/pull/1",
          prompt: null,
        },
      });

      yield* store.claim(["command"], "desktop");
      yield* store.finish(command.id, "desktop", "failed", "No herdr");

      expect(
        (yield* store.runs({ open: true, limit: 10 })).map(({ id }) => id),
      ).toEqual([failed.id]);
      expect((yield* store.run(command.id)).state).toBe("failed");

      const other = yield* review(["plan"], "Upstream moved");

      yield* store.finish(other.id, "desktop", "succeeded", null);

      expect((yield* store.run(failed.id)).state).toBe("failed");

      const passed = yield* review(["plan", "testing"], "A weekly review");

      yield* store.finish(passed.id, "desktop", "succeeded", null);

      expect(yield* store.run(failed.id)).toMatchObject({
        state: "recovered",
        settledBy: passed.id,
      });
      expect(yield* store.runs({ open: true, limit: 10 })).toEqual([]);
    }),
  ));

test("a failure with no heal recovers once a run covering its repository passes", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const failed = yield* finished("labels", "failed", "timmo001/a");

      yield* finished("labels", "succeeded", "timmo001/b");

      expect((yield* store.run(failed.id)).state).toBe("failed");

      const passed = yield* finished("labels", "succeeded");

      expect(yield* store.run(failed.id)).toMatchObject({
        state: "recovered",
        settledBy: passed.id,
      });

      // A run that found nothing to do got through too
      const again = yield* finished("labels", "failed");
      const quiet = yield* finished("labels", "skipped");

      expect(yield* store.run(again.id)).toMatchObject({
        state: "recovered",
        settledBy: quiet.id,
      });
    }),
  ));

test("a run GitHub stopped stays open through retries GitHub stops too, until one passes", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const down = yield* finished("labels", "github-down");

      expect(down.state).toBe("github-down");

      const retry = yield* store.queueRun({
        job: "labels",
        trigger: "manual",
        release: null,
        repo: null,
      });

      yield* store.retried(down.id, retry.id);

      expect((yield* store.run(down.id)).state).toBe("retrying");

      yield* store.claim(["labels"], "desktop");
      yield* store.finish(retry.id, "desktop", "github-down", null);

      expect((yield* store.run(down.id)).state).toBe("github-down");

      const passed = yield* finished("labels", "succeeded");

      for (const id of [down.id, retry.id])
        expect(yield* store.run(id)).toMatchObject({
          state: "recovered",
          settledBy: passed.id,
        });
    }),
  ));

test("a failure's heal waiting on the limit, or its job parked, shows on its run", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const held = yield* finished("bump", "failed");

      yield* store.wait("bump", "timmo001/a", held.id, null);

      expect((yield* store.run(held.id)).state).toBe("heal-waiting");

      const parked = yield* finished("labels", "failed");

      yield* store.moveFailed(parked.id, "parked");

      expect((yield* store.run(parked.id)).state).toBe("parked");
    }),
  ));

test("runs from before run states are filled in from their heals and later runs", () => {
  const row = (
    id: string,
    queuedAt: number,
    fields: Partial<RunStates.Row> = {},
  ): RunStates.Row => ({
    id,
    job: "labels",
    state: "failed",
    scopeRepo: null,
    releaseRepo: null,
    command: null,
    queuedAt,
    attention: false,
    changed: false,
    healOf: null,
    healDecision: null,
    healActions: [],
    healCommit: null,
    healSession: null,
    ...fields,
  });

  const heal = (id: string, queuedAt: number, of: string, fields = {}) =>
    row(id, queuedAt, {
      job: "heal",
      state: "succeeded",
      healOf: of,
      ...fields,
    });

  const filled = RunStates.backfill(
    [
      row("f1", 1),
      heal("h1", 2, "f1", {
        healDecision: "retry",
        healActions: ["Queued labels again as r1"],
      }),
      row("r1", 3, { state: "succeeded" }),
      row("f2", 4, { job: "bump" }),
      row("f3", 5, { job: "deps" }),
      heal("h3", 6, "f3", { healDecision: "fix", attention: true }),
      row("f4", 7, { job: "drift" }),
      heal("h4", 8, "f4", { healDecision: "fix", healCommit: "abc1234" }),
      row("f5", 9, { job: "ci", scopeRepo: "timmo001/a" }),
      row("p5", 10, { job: "ci", state: "succeeded", scopeRepo: "timmo001/b" }),
    ],
    new Set(["f2"]),
  );

  const of = (id: string) => filled.find((fill) => fill.id === id);

  expect(of("f1")).toEqual({
    id: "f1",
    state: "healed",
    heals: ["h1"],
    retry: "r1",
    retryOf: null,
    settledBy: "r1",
  });
  expect(of("h1")).toMatchObject({ state: "retried", retry: "r1" });
  expect(of("r1")).toMatchObject({ state: "succeeded", retryOf: "f1" });
  expect(of("f2")?.state).toBe("heal-waiting");
  expect(of("h3")?.state).toBe("needs-you");
  expect(of("f3")?.state).toBe("needs-you");
  expect(of("h4")?.state).toBe("fix-pushed");
  expect(of("f4")?.state).toBe("fix-pushed");
  // Another repository passing says nothing about this one
  expect(of("f5")).toBeUndefined();
});

test("a newer waiting heal replaces the older one for the same consumer", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.wait("bump", "timmo001/a", "run-1", null);
      yield* store.wait("bump", "timmo001/A", "run-2", "issue-2");
      yield* store.wait("bump", "timmo001/b", "run-3", null);

      expect(
        (yield* store.waiting()).map(({ repo, run, issue }) => [
          repo,
          run,
          issue,
        ]),
      ).toEqual([
        ["timmo001/a", "run-2", "issue-2"],
        ["timmo001/b", "run-3", null],
      ]);
      expect(yield* store.stopWaiting("bump", "timmo001/a")).toBe(true);
      expect(yield* store.stopWaiting("bump", "timmo001/a")).toBe(false);
      expect((yield* store.waiting()).length).toBe(1);
    }),
  ));

test("a parked job stays parked until it's unparked", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.park("bump", "Failed past its heals", null);

      expect((yield* store.parked()).get("bump")?.reason).toBe(
        "Failed past its heals",
      );
      expect(yield* store.unpark("bump")).toBe(true);
      expect(yield* store.unpark("bump")).toBe(false);
      expect((yield* store.parked()).size).toBe(0);
    }),
  ));

test("pruning keeps each job's latest runs and anything unfinished", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const finished: Array<string> = [];

      for (let index = 0; index < 3; index++) {
        yield* store.queueRun({
          job: "releases",
          trigger: "manual",
          release: null,
        });

        const id = Option.getOrThrow(
          yield* store.claim(["releases"], "desktop"),
        ).id;

        yield* store.appendLog(id, "desktop", [
          { at: 0, level: "info", message: "ran" },
        ]);
        yield* store.finish(id, "desktop", "succeeded", null);
        finished.push(id);
      }

      const waiting = yield* store.queueRun({
        job: "releases",
        trigger: "manual",
        release: null,
      });

      expect(yield* store.prune(Number.MAX_SAFE_INTEGER, 1)).toBe(2);
      expect((yield* store.run(waiting.id)).state).toBe("queued");
      expect((yield* store.log(finished[2] ?? "", 0, 10)).length).toBe(1);

      for (const id of finished.slice(0, 2)) {
        expect((yield* store.run(id).pipe(Effect.flip))._tag).toBe(
          "RunNotFound",
        );
      }

      expect(yield* store.prune(0, 0)).toBe(0);
    }),
  ));

test("a repository's first release is only recorded", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const v1 = { repo: "timmo001/a", tag: "v1", url: "" };

      expect(yield* store.recordReleases([v1])).toEqual([]);
      expect(yield* store.recordReleases([v1])).toEqual([]);

      const v2 = { ...v1, tag: "v2" };

      expect(yield* store.recordReleases([v2])).toEqual([v2]);
    }),
  ));

test("a tag with or without its leading v is the same release", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const v1 = { repo: "timmo001/a", tag: "v1.2.0", url: "" };
      const v2 = { ...v1, tag: "v1.3.0" };

      yield* store.recordReleases([v1]);

      expect(yield* store.recordReleases([v2])).toEqual([v2]);
      expect(yield* store.recordReleases([{ ...v2, tag: "1.3.0" }])).toEqual(
        [],
      );
      expect(yield* store.recordReleases([v2])).toEqual([]);
    }),
  ));

test("a held release keeps the latest per repository until it's taken", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const v1 = { repo: "timmo001/lib", tag: "v1", url: "" };
      const other = { repo: "timmo001/app", tag: "v3", url: "" };

      yield* store.hold("bump", v1);
      yield* store.hold("bump", other);
      yield* store.hold("bump", { ...v1, repo: "Timmo001/Lib", tag: "v2" });
      yield* store.hold("drift", v1);

      expect(
        (yield* store.takeHeld("bump"))
          .map((release) => `${release.repo}@${release.tag}`)
          .toSorted(),
      ).toEqual(["timmo001/app@v3", "timmo001/lib@v2"]);
      expect(yield* store.takeHeld("bump")).toEqual([]);
      expect((yield* store.takeHeld("drift")).map((r) => r.tag)).toEqual([
        "v1",
      ]);
    }),
  ));

test("parking needs a person until the job is unparked", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.park("bump", "It keeps failing", null);
      yield* store.park("bump", "It keeps failing", null);

      const [parked] = yield* store.needsYou();

      expect(parked?.kind).toBe("needs");
      expect(parked?.count).toBe(2);
      expect(parked?.job).toBe("bump");

      yield* store.unpark("bump");

      expect(yield* store.needsYou()).toEqual([]);
    }),
  ));

test("a permission prompt needs you once, until it's answered", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const prompt = (id: string): Domain.PermissionPrompt => ({
        id,
        session: "ses_1",
        title: "Fix the build",
        directory: "/work/a",
        action: "bash",
        resources: ["rm -rf dist"],
        reason: null,
        command: null,
        where: null,
        exposure: null,
        reach: null,
        savesAlways: true,
      });

      const titles = Effect.map(store.needsYou(), (entries) =>
        entries.map((entry) => `${entry.title}: ${entry.detail}`),
      );

      yield* store.putPrompts("desk", [prompt("per_1"), prompt("per_2")]);
      yield* store.putPrompts("desk", [prompt("per_1"), prompt("per_2")]);
      yield* store.putPrompts("laptop", [prompt("per_3")]);

      const entries = yield* store.needsYou();

      expect(entries.map((entry) => entry.count)).toEqual([1, 1, 1]);
      expect(yield* titles).toContain(
        "Fix the build is waiting on permission: Wants bash: rm -rf dist, in /work/a on desk",
      );

      const desk = entries.find((entry) => entry.detail?.endsWith("on desk"));

      expect(desk?.session).toEqual({
        worker: "desk",
        session: "ses_1",
        directory: "/work/a",
        title: "Fix the build",
        prompt: prompt("per_2"),
      });

      yield* store.dismiss(desk?.id ?? "");
      yield* store.putPrompts("desk", [prompt("per_1"), prompt("per_2")]);

      expect((yield* store.needsYou()).length).toBe(2);

      yield* store.putPrompts("desk", []);

      expect(yield* titles).toEqual([
        "Fix the build is waiting on permission: Wants bash: rm -rf dist, in /work/a on laptop",
      ]);
    }),
  ));

test("a permission prompt's entry says what it runs, where, how far it reaches and why, without repeating its action", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.putPrompts("desk", [
        {
          id: "per_9",
          session: "ses_9",
          title: "Coordinator: General",
          directory: "/home/user",
          action: "gh.write repo_clone octo/demo",
          resources: ["gh_repo_clone octo/demo"],
          reason: "Let me clone it to look closely.",
          command: "gh repo clone octo/demo /tmp/demo",
          where: "/tmp/demo (outside /home/user)",
          exposure:
            "Local only: clones public GitHub repo octo/demo (1.2 MB) to disk; nothing pushed or published",
          reach: "local",
          savesAlways: true,
        },
      ]);

      const [entry] = yield* store.needsYou();

      expect(entry?.detail).toBe(
        "Wants gh.write repo_clone octo/demo, runs gh repo clone octo/demo /tmp/demo, at /tmp/demo (outside /home/user), on desk. Local only: clones public GitHub repo octo/demo (1.2 MB) to disk; nothing pushed or published. Let me clone it to look closely.",
      );
      expect(entry?.session?.prompt?.reach).toBe("local");
    }),
  ));

test("check-ins move an open task's summary, and a stuck turn with no coordinator needs you once", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const task = yield* store.addTask({ title: "Fix the build" });
      const ended = yield* store.addTask({ title: "Old work", state: "done" });

      const checkIn = (
        session: string,
        over: Partial<Domain.CheckIn> = {},
      ): Domain.CheckIn => ({
        session,
        title: "Fix the build",
        directory: "/work/a",
        task: null,
        status: "Running the tests",
        stuck: false,
        needsYou: false,
        at: 1,
        ...over,
      });

      yield* store.putCheckIns("desk", [
        checkIn("ses_task", { task: task.id }),
        checkIn("ses_ended", { task: ended.id }),
        checkIn("ses_free", {
          stuck: true,
          needsYou: true,
          status: "Looping on the same test",
        }),
      ]);

      expect((yield* store.task(task.id)).summary).toBe("Running the tests");
      expect((yield* store.task(ended.id)).summary).toBeNull();
      expect([...(yield* store.checkIns()).keys()].toSorted()).toEqual([
        "ses_ended",
        "ses_free",
        "ses_task",
      ]);

      const stuck = (yield* store.needsYou()).filter((entry) =>
        entry.title.endsWith("looks stuck"),
      );

      expect(stuck.map((entry) => entry.detail)).toEqual([
        "Looping on the same test, in /work/a on desk",
      ]);

      // Dismissed while it stays stuck, it stays dismissed
      yield* store.dismiss(stuck[0]?.id ?? "");
      yield* store.putCheckIns("desk", [
        checkIn("ses_free", { stuck: true, needsYou: true, at: 2 }),
      ]);

      expect(
        (yield* store.needsYou()).filter((entry) =>
          entry.title.endsWith("looks stuck"),
        ),
      ).toEqual([]);

      // Fine again, then stuck again, it needs you again; its turn ending settles it
      yield* store.putCheckIns("desk", [checkIn("ses_free", { at: 3 })]);
      yield* store.putCheckIns("desk", [
        checkIn("ses_free", { stuck: true, needsYou: true, at: 4 }),
      ]);

      expect(
        (yield* store.needsYou()).filter((entry) =>
          entry.title.endsWith("looks stuck"),
        ).length,
      ).toBe(1);

      yield* store.putCheckIns("desk", []);

      expect(
        (yield* store.needsYou()).filter((entry) =>
          entry.title.endsWith("looks stuck"),
        ),
      ).toEqual([]);
      expect((yield* store.checkIns()).size).toBe(0);
    }),
  ));

test("tracking a repository again replaces its jobs, ignoring case", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      yield* store.track("timmo001/a", ["bump", "labels"]);

      const again = yield* store.track("Timmo001/A", ["drift"]);

      expect(again.repo).toBe("Timmo001/A");
      expect(again.jobs).toEqual(["drift"]);
      expect((yield* store.repos()).map((repo) => repo.repo)).toEqual([
        "Timmo001/A",
      ]);
      expect(yield* store.untrack("timmo001/a")).toBe(true);
      expect(yield* store.untrack("timmo001/a")).toBe(false);
      expect(yield* store.repos()).toEqual([]);
    }),
  ));

test("a worker's name never replaces one set by hand", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;
      const nameOf = Effect.map(store.repos(), ([repo]) => repo?.name);

      yield* store.track("timmo001/a", ["bump"]);
      yield* store.setNames([{ repo: "timmo001/a", name: "From dot" }]);
      expect(yield* nameOf).toBe("From dot");

      yield* store.rename("Timmo001/A", "By hand");
      yield* store.setNames([{ repo: "timmo001/a", name: "From dot again" }]);
      expect(yield* nameOf).toBe("By hand");

      yield* store.rename("timmo001/a", null);
      yield* store.setNames([{ repo: "timmo001/a", name: "From dot again" }]);
      expect(yield* nameOf).toBe("From dot again");
      expect(Option.isNone(yield* store.rename("timmo001/b", "Nope"))).toBe(
        true,
      );
    }),
  ));

test("a skill holds one change waiting for you", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const change = (reason: string) => ({
        repo: "timmo001/skills",
        title: "gh-stack",
        skills: ["gh-stack"],
        work: "merge" as const,
        reason,
        base: "abc",
        patch: "patch",
        subject: "Update skill: gh-stack",
        summary: null,
        session: null,
        directory: "/tmp/gh-stack",
        state: "waiting" as const,
        commit: null,
        note: null,
      });

      yield* store.putSkillChange("one", "desktop", change("upstream one"));
      yield* store.putSkillChange("two", "laptop", change("upstream two"));

      const states = (yield* store.skillChanges()).map((each) => [
        each.id,
        each.state,
        each.worker,
      ]);

      expect(states).toEqual(
        expect.arrayContaining([
          ["one", "dropped", "desktop"],
          ["two", "waiting", "laptop"],
        ]),
      );
    }),
  ));

test("a failure that needs you waits while a heal works on it", () =>
  run(
    Effect.gen(function* () {
      const store = yield* Store;

      const failed = yield* store.queueRun({
        job: "ci",
        trigger: "manual",
        release: null,
      });

      yield* store.claim(["ci"], "desktop");
      yield* store.report(failed.id, "desktop", { attention: true });
      yield* store.finish(failed.id, "desktop", "failed", null);

      const needing = Effect.map(store.needsYou(), (entries) =>
        entries.map((entry) => entry.run),
      );

      expect(yield* needing).toEqual([failed.id]);

      const heal = yield* store.queueRun({
        job: "heal",
        trigger: "heal",
        release: null,
        heal: { of: failed.id, job: "ci", target: { kind: "upkeep" } },
      });

      const healing = yield* store.run(failed.id);

      expect(healing.state).toBe("healing");
      expect(Domain.waitsOnYou(healing)).toBe(false);
      expect(yield* needing).toEqual([]);

      // A heal that broke leaves it needing you again
      yield* store.claim(["heal"], "desktop");
      yield* store.finish(heal.id, "desktop", "failed", null);

      const left = yield* store.run(failed.id);

      expect(left.state).toBe("failed");
      expect(Domain.waitsOnYou(left)).toBe(true);
      expect(yield* needing).toEqual([failed.id]);
    }),
  ));
