/**
 * The Work service's real `layerSql` over `:memory:`: the tree and its stage
 * rules, links, fan-out, the branch claims and their two hard stops, filters
 * and search, and the change stream, over S1's store and the real Log.
 */
import { expect, test } from "bun:test";
import {
  CoordinatorId,
  GoalId,
  InboxThreadId,
  MachineId,
  ProjectId,
  RepoSlug,
  RunId,
  SessionId,
  WorkId,
} from "@upkeep/api/ids";
import {
  Link,
  type NewWork,
  ShepherdFixRunning,
  StageNotAllowed,
  type Work,
} from "@upkeep/api/work/Schema";
import { Service } from "@upkeep/api/work/Service";
import * as Log from "@upkeep/api/log/Service";
import {
  DateTime,
  Effect,
  Fiber,
  Layer,
  Result,
  type Scope,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { layer, logged } from "./testing.ts";

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    Service | Log.Service | SqlClient.SqlClient | Scope.Scope
  >,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.scoped,
      Effect.provide(layer.pipe(Layer.provideMerge(TestClock.layer()))),
    ),
  );

const general = CoordinatorId.make("general");
const upkeep = CoordinatorId.make("upkeep");
const repo = RepoSlug.make("timmo001/upkeep");
const other = RepoSlug.make("timmo001/groundwork");
const machine = MachineId.make("desk");
const missingGoal = GoalId.make("goal_missing");
const missingProject = ProjectId.make("prj_missing");
const missingWork = WorkId.make("work_missing");

const task = (over: Partial<NewWork> = {}): NewWork => ({
  kind: "task",
  title: "Fix the thing",
  stages: ["build", "review"],
  coordinator: general,
  ...over,
});

const failure = <A, E extends { readonly _tag: string }, R>(
  effect: Effect.Effect<A, E, R>,
) => Effect.flip(effect);

const tick = TestClock.adjust("1 second");

test("work is created with its defaults and a notable row", async () => {
  const { created, entries } = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const created = yield* work.create(task());

      return { created, entries: yield* logged };
    }),
  );

  expect(created).toMatchObject({
    kind: "task",
    title: "Fix the thing",
    body: "",
    stages: ["build", "review"],
    stage: "build",
    state: "backlog",
    stale: false,
    coordinator: general,
    repos: [],
    links: [],
    flow: { research: "full", agents: "separate", review: true, push: "push" },
  });
  expect(created.createdAt).toEqual(created.updatedAt);
  expect(entries).toEqual([
    {
      kind: "work",
      text: "Created task Fix the thing for general",
      notable: true,
      level: "info",
      coordinator: general,
      work: created.id,
    },
  ]);
});

test("imported work keeps its time, state and thread, and writes no row", async () => {
  const at = DateTime.makeUnsafe("2026-11-20T09:30:00.000Z");
  const thread = InboxThreadId.make("thr_imported");

  const { created, entries } = await run(
    Effect.gen(function* () {
      const work = yield* Service;

      const created = yield* work.create(
        task({ at, state: "in-progress", thread }),
      );

      return { created, entries: yield* logged };
    }),
  );

  expect(created).toMatchObject({ state: "in-progress", thread });
  expect(created.createdAt).toEqual(at);
  expect(entries).toEqual([]);
});

test("work with no stages has no stage, and an unknown goal fails", async () => {
  const { bare, goal } = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const bare = yield* work.create(task({ stages: [] }));

      const goal = yield* failure(work.create(task({ goal: missingGoal })));

      return { bare, goal };
    }),
  );

  expect(bare.stage).toBeUndefined();
  expect(bare.stages).toEqual([]);
  expect(goal._tag).toBe("GoalNotFound");
});

test("stages must be unique, ordered and agree with the flow, naming the first offender", async () => {
  const flow = {
    research: "none",
    agents: "separate",
    review: false,
    push: "push",
  } as const;

  const [reordered, repeated, skippedResearch, skippedReview] = await run(
    Effect.gen(function* () {
      const work = yield* Service;

      return yield* Effect.all([
        failure(work.create(task({ stages: ["build", "spec"] }))),
        failure(work.create(task({ stages: ["spec", "spec"] }))),
        failure(work.create(task({ stages: ["research", "build"], flow }))),
        failure(work.create(task({ stages: ["build", "review"], flow }))),
      ]);
    }),
  );

  expect(reordered).toBeInstanceOf(StageNotAllowed);
  expect(reordered).toMatchObject({ stage: "spec", stages: ["build", "spec"] });
  expect(repeated).toBeInstanceOf(StageNotAllowed);
  expect(repeated).toMatchObject({ stage: "spec" });
  expect(skippedResearch).toBeInstanceOf(StageNotAllowed);
  expect(skippedResearch).toMatchObject({ stage: "research" });
  expect(skippedReview).toBeInstanceOf(StageNotAllowed);
  expect(skippedReview).toMatchObject({ stage: "review" });
});

test("projects and goals round-trip, and unknown ones fail", async () => {
  const result = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const beta = yield* work.createProject({ title: "Beta" });
      const alpha = yield* work.createProject({ title: "Alpha" });

      const first = yield* work.createGoal({
        project: alpha.id,
        title: "Goal one",
      });

      yield* work.createGoal({ project: beta.id, title: "Goal two" });

      return {
        projects: yield* work.projects(),
        inAlpha: yield* work.goals({ project: alpha.id }),
        every: yield* work.goals({}),
        unknownGoals: yield* failure(work.goals({ project: missingProject })),
        unknownCreate: yield* failure(
          work.createGoal({ project: missingProject, title: "x" }),
        ),
        first,
        alpha,
        beta,
      };
    }),
  );

  expect(result.projects.map((project) => project.title)).toEqual([
    "Alpha",
    "Beta",
  ]);
  expect(result.inAlpha).toEqual([result.first]);
  expect(result.every).toHaveLength(2);
  expect(result.unknownGoals._tag).toBe("ProjectNotFound");
  expect(result.unknownCreate._tag).toBe("ProjectNotFound");
});

test("update, advance, link and unlink round-trip", async () => {
  const {
    updated,
    advanced,
    finished,
    linked,
    again,
    unlinked,
    read,
    entries,
  } = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const project = yield* work.createProject({ title: "P" });
      const goal = yield* work.createGoal({ project: project.id, title: "G" });

      const created = yield* work.create(
        task({ stages: ["spec", "build", "review"] }),
      );

      yield* tick;

      const updated = yield* work.update({
        work: created.id,
        patch: {
          title: "Renamed",
          body: "More words",
          goal: goal.id,
          repos: [repo],
          stale: true,
          state: "todo",
        },
      });

      const advanced = yield* work.advance({ work: created.id });
      const finished = yield* work.advance({ work: created.id, to: "review" });
      const pr = Link.cases.PullRequest.make({ repo, number: 7 });
      const linked = yield* work.link({ work: created.id, link: pr });
      const again = yield* work.link({ work: created.id, link: pr });
      const unlinked = yield* work.unlink({ work: created.id, link: pr });

      yield* work.unlink({ work: created.id, link: pr });

      return {
        updated,
        advanced,
        finished,
        linked,
        again,
        unlinked,
        read: yield* work.get({ work: created.id }),
        entries: yield* logged,
      };
    }),
  );

  expect(updated).toMatchObject({
    title: "Renamed",
    body: "More words",
    repos: [repo],
    stale: true,
    state: "todo",
    stage: "spec",
  });
  expect(DateTimeMillis(updated.updatedAt)).toBeGreaterThan(
    DateTimeMillis(updated.createdAt),
  );
  expect(advanced).toMatchObject({ stage: "build", state: "in-progress" });
  expect(finished).toMatchObject({ stage: "review", state: "in-progress" });
  expect(linked.links).toHaveLength(1);
  expect(again.links).toHaveLength(1);
  expect(unlinked.links).toEqual([]);
  expect(read).toEqual(unlinked);
  expect(
    entries.map((entry) => `${entry.text}|${entry.notable}`).toSorted(),
  ).toEqual(
    [
      "Created task Fix the thing for general|true",
      "Moved Renamed from backlog to todo|true",
      "Moved Renamed to build|false",
      "Moved Renamed to review|false",
    ].toSorted(),
  );
});

const DateTimeMillis = (at: Work["createdAt"]) => at.epochMilliseconds;

test("advancing past the last stage, or with none, moves to review with no stage", async () => {
  const { last, bare } = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const single = yield* work.create(task({ stages: ["build"] }));
      const none = yield* work.create(task({ stages: [] }));
      const last = yield* work.advance({ work: single.id });
      const bare = yield* work.advance({ work: none.id });

      return { last, bare };
    }),
  );

  expect(last.stage).toBeUndefined();
  expect(last.state).toBe("review");
  expect(bare.stage).toBeUndefined();
  expect(bare.state).toBe("review");
});

test("a stage the work doesn't have, or one behind it, is refused", async () => {
  const errors = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const created = yield* work.create(task({ stages: ["spec", "build"] }));

      yield* work.advance({ work: created.id });

      return yield* Effect.all([
        failure(work.advance({ work: created.id, to: "review" })),
        failure(work.advance({ work: created.id, to: "spec" })),
        failure(work.advance({ work: created.id, to: "build" })),
        failure(work.update({ work: created.id, patch: { stage: "spec" } })),
        failure(work.update({ work: created.id, patch: { stage: "review" } })),
        failure(
          work.update({
            work: created.id,
            patch: { stages: ["build", "spec"] },
          }),
        ),
        failure(
          work.update({ work: created.id, patch: { goal: missingGoal } }),
        ),
        failure(work.get({ work: missingWork })),
        failure(work.ownerOf({ work: missingWork })),
        failure(
          work.link({
            work: missingWork,
            link: Link.cases.Url.make({ url: "x" }),
          }),
        ),
      ]);
    }),
  );

  expect(errors.map((error) => error._tag)).toEqual([
    "StageNotAllowed",
    "StageNotAllowed",
    "StageNotAllowed",
    "StageNotAllowed",
    "StageNotAllowed",
    "StageNotAllowed",
    "GoalNotFound",
    "WorkNotFound",
    "WorkNotFound",
    "WorkNotFound",
  ]);
});

test("a handover and finishing each write a notable row, and finishing releases the claims", async () => {
  const { claims, entries, owner } = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const created = yield* work.create(task());

      yield* work.workOn({ work: created.id, repo, branch: "one" });
      yield* work.workOn({ work: created.id, repo, branch: "two" });
      yield* work.update({ work: created.id, patch: { coordinator: upkeep } });
      yield* work.update({ work: created.id, patch: { state: "done" } });

      return {
        claims: yield* work.claims({}),
        owner: yield* work.ownerOf({ work: created.id }),
        entries: (yield* logged).map((entry) => entry.text),
      };
    }),
  );

  expect(claims).toEqual([]);
  expect(owner.coordinator).toBe(upkeep);
  expect(entries.toSorted()).toEqual(
    [
      "Created task Fix the thing for general",
      "Handed Fix the thing over from general to upkeep",
      "Finished Fix the thing",
    ].toSorted(),
  );
});

test("fan-out makes the children under the parent's coordinator, linked split-from", async () => {
  const { parent, children, listed } = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const project = yield* work.createProject({ title: "P" });
      const goal = yield* work.createGoal({ project: project.id, title: "G" });

      const parent = yield* work.create(
        task({ goal: goal.id, coordinator: upkeep }),
      );

      const children = yield* work.fanOut({
        work: parent.id,
        children: [
          task({ title: "One", coordinator: general }),
          task({ title: "Two", coordinator: general, stages: [] }),
        ],
      });

      return { parent, children, listed: yield* work.list({ goal: goal.id }) };
    }),
  );

  expect(children.map((child) => child.title)).toEqual(["One", "Two"]);

  for (const child of children) {
    expect(child.coordinator).toBe(upkeep);
    expect(child.goal).toBe(parent.goal);
    expect(child.links).toEqual([
      Link.cases.Work.make({ work: parent.id, relation: "split-from" }),
    ]);
  }

  expect(listed).toHaveLength(3);
});

test("fan-out rolls back every child when one is bad", async () => {
  const { error, listed, entries } = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const parent = yield* work.create(task());

      const error = yield* failure(
        work.fanOut({
          work: parent.id,
          children: [
            task({ title: "Good" }),
            task({ title: "Bad", stages: ["review", "build"] }),
          ],
        }),
      );

      return {
        error,
        listed: yield* work.list({}),
        entries: (yield* logged).length,
      };
    }),
  );

  expect(error._tag).toBe("StageNotAllowed");
  expect(listed).toHaveLength(1);
  expect(entries).toBe(1);
});

test("fan-out of unknown work fails", async () => {
  const error = await run(
    Effect.gen(function* () {
      const work = yield* Service;

      return yield* failure(work.fanOut({ work: missingWork, children: [] }));
    }),
  );

  expect(error._tag).toBe("WorkNotFound");
});

test("workOn claims the branch and links it, and repeating it is safe", async () => {
  const { first, repeated, withSession, claims, read } = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const created = yield* work.create(task());
      const session = SessionId.make("ses_one");

      const first = yield* work.workOn({
        work: created.id,
        repo,
        branch: "feat",
      });

      const repeated = yield* work.workOn({
        work: created.id,
        repo,
        branch: "feat",
      });

      const withSession = yield* work.workOn({
        work: created.id,
        repo,
        branch: "feat",
        session,
      });

      return {
        first,
        repeated,
        withSession,
        claims: yield* work.claims({ repo }),
        read: yield* work.get({ work: created.id }),
      };
    }),
  );

  expect(first).toMatchObject({ repo, branch: "feat" });
  expect(repeated).toEqual(first);
  expect(first.session).toBeUndefined();
  expect(withSession.session).toBe(SessionId.make("ses_one"));
  expect(withSession.since).toEqual(first.since);
  expect(claims).toEqual([withSession]);
  expect(read.links).toEqual([
    Link.cases.Branch.make({ repo, branch: "feat" }),
  ]);
});

test("a branch another piece of work holds fails with BranchClaimed", async () => {
  const { error, claims } = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const one = yield* work.create(task({ title: "One" }));
      const two = yield* work.create(task({ title: "Two" }));
      const held = yield* work.workOn({ work: one.id, repo, branch: "feat" });

      const error = yield* failure(
        work.workOn({ work: two.id, repo, branch: "feat" }),
      );

      yield* work.workOn({ work: two.id, repo: other, branch: "feat" });

      return { error, held, claims: yield* work.claims({}) };
    }),
  );

  expect(error._tag).toBe("BranchClaimed");
  expect(error).toMatchObject({ claim: { repo, branch: "feat" } });
  expect(claims).toHaveLength(2);
});

test("a branch a run holds fails workOn with ShepherdFixRunning, and release frees it", async () => {
  const { claim, refused, again, freed, final } = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const created = yield* work.create(task());

      const claim = yield* work.claimForRun({
        repo,
        branch: "fix",
        run: RunId.make("run_1"),
        machine,
      });

      const refused = yield* failure(
        work.workOn({ work: created.id, repo, branch: "fix" }),
      );

      const again = yield* work.claimForRun({
        repo,
        branch: "fix",
        run: RunId.make("run_1"),
        machine,
      });

      yield* work.release({ repo, branch: "fix" });
      yield* work.release({ repo, branch: "fix" });

      const freed = yield* work.claims({});

      const final = yield* work.workOn({
        work: created.id,
        repo,
        branch: "fix",
      });

      return { claim, refused, again, freed, final };
    }),
  );

  expect(claim).toMatchObject({ repo, branch: "fix", run: "run_1" });
  expect(claim.work).toBeUndefined();
  expect(refused).toBeInstanceOf(ShepherdFixRunning);
  expect(refused).toMatchObject({ repo, branch: "fix", run: "run_1" });
  expect(again).toEqual(claim);
  expect(freed).toEqual([]);
  expect(final.work).toBeDefined();
});

test("claimForRun fails against work's claim or another run's", async () => {
  const { byWork, byRun } = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const created = yield* work.create(task());

      yield* work.workOn({ work: created.id, repo, branch: "a" });
      yield* work.claimForRun({
        repo,
        branch: "b",
        run: RunId.make("run_1"),
        machine,
      });

      return {
        byWork: yield* failure(
          work.claimForRun({
            repo,
            branch: "a",
            run: RunId.make("run_2"),
            machine,
          }),
        ),
        byRun: yield* failure(
          work.claimForRun({
            repo,
            branch: "b",
            run: RunId.make("run_2"),
            machine,
          }),
        ),
      };
    }),
  );

  expect(byWork._tag).toBe("BranchClaimed");
  expect(byWork.claim.work).toBeDefined();
  expect(byRun._tag).toBe("BranchClaimed");
  expect(byRun.claim.run).toBe(RunId.make("run_1"));
});

test("two workOn calls at once on one branch have one winner", async () => {
  const outcomes = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const one = yield* work.create(task({ title: "One" }));
      const two = yield* work.create(task({ title: "Two" }));

      return yield* Effect.all(
        [
          Effect.result(work.workOn({ work: one.id, repo, branch: "feat" })),
          Effect.result(work.workOn({ work: two.id, repo, branch: "feat" })),
        ],
        { concurrency: "unbounded" },
      );
    }),
  );

  expect(outcomes.filter((outcome) => Result.isSuccess(outcome))).toHaveLength(
    1,
  );
  expect(outcomes.filter((outcome) => Result.isFailure(outcome))).toHaveLength(
    1,
  );
});

test("a run's claim older than six hours is swept hourly with a warn row", async () => {
  const { before, after, entries, kept } = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const created = yield* work.create(task());

      yield* work.claimForRun({
        repo,
        branch: "old",
        run: RunId.make("run_1"),
        machine,
      });
      yield* work.workOn({ work: created.id, repo, branch: "mine" });

      const before = yield* work.claims({});

      yield* TestClock.adjust("5 hours");

      const kept = yield* work.claims({});

      yield* TestClock.adjust("2 hours");
      yield* Effect.yieldNow;

      return {
        before,
        kept,
        after: yield* work.claims({}),
        entries: (yield* logged).filter((entry) => entry.level === "warn"),
      };
    }),
  );

  expect(before).toHaveLength(2);
  expect(kept).toHaveLength(2);
  expect(after.map((claim) => claim.branch)).toEqual(["mine"]);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ kind: "work", notable: true });
});

test("list matches every filter and returns the newest first", async () => {
  const { all, byCoordinator, byRepo, byStates, byStale, byGoal, empty } =
    await run(
      Effect.gen(function* () {
        const work = yield* Service;
        const project = yield* work.createProject({ title: "P" });

        const goal = yield* work.createGoal({
          project: project.id,
          title: "G",
        });

        const one = yield* work.create(
          task({ title: "One", repos: [repo], goal: goal.id }),
        );

        yield* tick;

        const two = yield* work.create(
          task({ title: "Two", coordinator: upkeep, repos: [other] }),
        );

        yield* tick;
        yield* work.update({
          work: one.id,
          patch: { stale: true, state: "todo" },
        });
        yield* tick;

        const three = yield* work.create(
          task({ title: "Three", repos: [repo, other] }),
        );

        return {
          all: yield* work.list({}),
          byCoordinator: yield* work.list({ coordinator: upkeep }),
          byRepo: yield* work.list({ repo }),
          byStates: yield* work.list({ states: ["todo", "done"] }),
          byStale: yield* work.list({ stale: true, repo }),
          byGoal: yield* work.list({ goal: goal.id }),
          empty: yield* work.list({ states: [] }),
          ids: [one.id, two.id, three.id],
        };
      }),
    );

  expect(all.map((item) => item.title)).toEqual(["Three", "One", "Two"]);
  expect(byCoordinator.map((item) => item.title)).toEqual(["Two"]);
  expect(byRepo.map((item) => item.title)).toEqual(["Three", "One"]);
  expect(byStates.map((item) => item.title)).toEqual(["One"]);
  expect(byStale.map((item) => item.title)).toEqual(["One"]);
  expect(byGoal.map((item) => item.title)).toEqual(["One"]);
  expect(empty).toEqual([]);
});

test("search finds work by title and body, respects the coordinator and follows edits", async () => {
  const {
    byTitle,
    byBody,
    mine,
    theirs,
    edited,
    afterEdit,
    odd,
    blank,
    clamped,
  } = await run(
    Effect.gen(function* () {
      const work = yield* Service;

      const one = yield* work.create(
        task({ title: "Migrate the baseline", body: "Tables first" }),
      );

      yield* work.create(
        task({
          title: "Dashboard polish",
          body: "baseline spacing",
          coordinator: upkeep,
        }),
      );

      const byTitle = yield* work.search({ text: "migrate", limit: 10 });
      const byBody = yield* work.search({ text: "spacing", limit: 10 });

      const mine = yield* work.search({
        text: "baseline",
        coordinator: upkeep,
        limit: 10,
      });

      const theirs = yield* work.search({
        text: "baseline",
        coordinator: general,
        limit: 10,
      });

      yield* work.update({
        work: one.id,
        patch: { title: "Rewrite the store" },
      });

      return {
        byTitle,
        byBody,
        mine,
        theirs,
        edited: yield* work.search({ text: "migrate", limit: 10 }),
        afterEdit: yield* work.search({ text: "rewrite", limit: 10 }),
        odd: yield* work.search({ text: `"quote" AND (OR) -x*`, limit: 10 }),
        blank: yield* work.search({ text: "   ", limit: 10 }),
        clamped: yield* work.search({ text: "baseline", limit: 0 }),
      };
    }),
  );

  expect(byTitle.map((item) => item.title)).toEqual(["Migrate the baseline"]);
  expect(byBody.map((item) => item.title)).toEqual(["Dashboard polish"]);
  expect(mine.map((item) => item.title)).toEqual(["Dashboard polish"]);
  expect(theirs.map((item) => item.title)).toEqual(["Migrate the baseline"]);
  expect(edited).toEqual([]);
  expect(afterEdit).toHaveLength(1);
  expect(odd).toEqual([]);
  expect(blank).toEqual([]);
  expect(clamped).toHaveLength(1);
});

test("changes streams each write after it commits, and nothing before it's subscribed", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const work = yield* Service;

      yield* work.create(task({ title: "Before" }));

      const fiber = yield* work
        .changes()
        .pipe(Stream.take(3), Stream.runCollect, Effect.forkScoped);

      yield* Effect.yieldNow;

      const created = yield* work.create(task({ title: "After" }));

      yield* work.advance({ work: created.id });
      yield* work.workOn({ work: created.id, repo, branch: "feat" });

      return yield* Fiber.join(fiber);
    }),
  );

  expect(
    seen.map(
      (item) => `${item.title}:${item.stage ?? "-"}:${item.links.length}`,
    ),
  ).toEqual(["After:build:0", "After:review:0", "After:review:1"]);
});

test("once every stage is finished, advance and update can't move back to one", async () => {
  const result = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const created = yield* work.create(task({ stages: ["spec", "build"] }));

      yield* work.advance({ work: created.id });
      yield* work.advance({ work: created.id });

      const finished = yield* work.get({ work: created.id });

      return {
        finished,
        errors: yield* Effect.all([
          failure(work.advance({ work: created.id, to: "spec" })),
          failure(work.advance({ work: created.id, to: "build" })),
          failure(work.update({ work: created.id, patch: { stage: "spec" } })),
          failure(work.update({ work: created.id, patch: { stage: "build" } })),
        ]),
        after: yield* work.get({ work: created.id }),
      };
    }),
  );

  expect(result.finished.stage).toBeUndefined();
  expect(result.finished.state).toBe("review");
  expect(result.errors.map((error) => error._tag)).toEqual([
    "StageNotAllowed",
    "StageNotAllowed",
    "StageNotAllowed",
    "StageNotAllowed",
  ]);
  expect(result.after).toEqual(result.finished);
});

test("linking what's linked, or unlinking what isn't, publishes no change", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const created = yield* work.create(task({ title: "Linked" }));
      const pr = Link.cases.PullRequest.make({ repo, number: 7 });
      const absent = Link.cases.PullRequest.make({ repo, number: 8 });

      const fiber = yield* work
        .changes()
        .pipe(Stream.take(3), Stream.runCollect, Effect.forkScoped);

      yield* Effect.yieldNow;
      yield* work.link({ work: created.id, link: pr });
      yield* work.link({ work: created.id, link: pr });
      yield* work.unlink({ work: created.id, link: absent });
      yield* work.unlink({ work: created.id, link: pr });
      yield* work.create(task({ title: "Marker" }));

      return yield* Fiber.join(fiber);
    }),
  );

  expect(seen.map((item) => `${item.title}:${item.links.length}`)).toEqual([
    "Linked:1",
    "Linked:0",
    "Marker:0",
  ]);
});

test("the same work claiming a branch at once succeeds for both", async () => {
  const { outcomes, claims } = await run(
    Effect.gen(function* () {
      const work = yield* Service;
      const created = yield* work.create(task());
      const session = SessionId.make("ses_two");

      return {
        outcomes: yield* Effect.all(
          [
            Effect.result(
              work.workOn({ work: created.id, repo, branch: "feat" }),
            ),
            Effect.result(
              work.workOn({ work: created.id, repo, branch: "feat", session }),
            ),
          ],
          { concurrency: "unbounded" },
        ),
        claims: yield* work.claims({ repo }),
      };
    }),
  );

  expect(outcomes.every((outcome) => Result.isSuccess(outcome))).toBe(true);
  expect(claims).toHaveLength(1);
  expect(claims[0]?.session).toBe(SessionId.make("ses_two"));
});
