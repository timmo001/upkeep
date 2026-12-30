/**
 * The queue's rules: each group from its facts, which wins when several hold,
 * and what `work.update` keeps for it: the line, `doneAt` and the places.
 */
import { expect, test } from "bun:test";
import {
  CoordinatorId,
  HeldId,
  InboxThreadId,
  Instant,
  MachineId,
  RepoSlug,
  RunId,
  SessionId,
  WorkId,
  AutomationId,
} from "@upkeep/api/ids";
import { Waiting } from "@upkeep/api/inbox/Schema";
import type { Section } from "@upkeep/api/pull-requests";
import type { Role, SessionState } from "@upkeep/api/sessions/Schema";
import { StepCall } from "@upkeep/api/steps";
import { Link, Speaker, type Work } from "@upkeep/api/work/Schema";
import { type Editor, Service } from "@upkeep/api/work/Service";
import { DateTime, Effect, Schema, type Scope } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { type Facts, queueOf } from "./Queue.ts";
import { layer } from "./testing.ts";

const at = Schema.decodeSync(Instant);
const now = at("2026-12-30T12:00:00Z");
const before = at("2026-12-28T12:00:00Z");
const repo = RepoSlug.make("timmo001/upkeep");
const general = CoordinatorId.make("general");
const session = SessionId.make("ses_worker");
const thread = InboxThreadId.make("msg_thread");

const work = (id: string, extra: Partial<Work> = {}): Work => ({
  id: WorkId.make(id),
  kind: "task",
  title: id,
  body: "",
  stages: [],
  state: "todo",
  stale: false,
  coordinator: general,
  repos: [],
  flow: {
    research: "full",
    agents: "separate",
    review: true,
    push: "push",
  },
  links: [],
  createdAt: before,
  updatedAt: before,
  ...extra,
});

const worker = (
  state: SessionState,
  extra: Partial<Facts["sessions"][number]> = {},
  role: Role = "builder",
): Facts["sessions"][number] => ({
  id: session,
  title: "A builder",
  role,
  owner: { coordinator: general, work: WorkId.make("w") },
  state,
  machine: MachineId.make("station"),
  startedAt: before,
  ...extra,
});

const pull = (section: Section, hidden = false): Facts["pulls"][number] => ({
  kind: "pull",
  repo,
  number: 7,
  url: "https://github.com/timmo001/upkeep/pull/7",
  section,
  hidden,
  hiddenForever: false,
  changedAt: DateTime.toEpochMillis(before),
});

const pullLink = Link.cases.PullRequest.make({ repo, number: 7 });

const waitingOn = (extra: { readonly work?: WorkId } = {}) =>
  Waiting.cases.Known.make({
    door: MachineId.make("station"),
    at: now,
    threads: [
      {
        thread,
        computer: "station",
        project: "upkeep",
        title: "A question",
        questions: 1,
        stopped: false,
        since: before,
        count: 1,
        decisions: 0,
        ...extra,
      },
    ],
  });

const run = (
  state: "queued" | "deferred" | "leased" | "running",
): Facts["runs"][number] => ({
  id: RunId.make("run_1"),
  automation: AutomationId.make("shepherd"),
  state,
  steps: [StepCall.cases.noop.make({})],
  step: 0,
  machine: MachineId.make("desk"),
  queuedAt: before,
});

const facts = (extra: Partial<Facts>): Facts => ({
  work: [work("w")],
  held: [],
  sessions: [],
  runs: [],
  startedFor: new Map(),
  pulls: [],
  shepherd: [],
  waiting: Waiting.cases.Known.make({
    door: MachineId.make("station"),
    at: now,
    threads: [],
  }),
  finished: new Map(),
  threads: [],
  machines: [
    { id: MachineId.make("station"), connected: true },
    { id: MachineId.make("desk"), connected: false },
  ],
  speakers: new Map(),
  now,
  ...extra,
});

/** The group of `w` and the tags of why, `undefined` when it has no row. */
const placed = (extra: Partial<Facts>) => {
  const row = queueOf(facts(extra)).rows.find((each) => each.work.id === "w");

  return row === undefined
    ? undefined
    : [row.group, ...row.reasons.map((each) => each._tag)];
};

const held = (about: Facts["held"][number]["about"]) => ({
  id: HeldId.make("held_1"),
  title: "Merge it?",
  about,
  createdAt: before,
});

test("waiting on you: Decisions, the worker, the Inbox thread and the pull request each put a row there", () => {
  const linked = work("w", { links: [pullLink] });

  expect([
    placed({ held: [held({ work: WorkId.make("w") })] }),
    placed({ work: [linked], held: [held({ repo, number: 7 })] }),
    placed({ sessions: [worker("waiting")] }),
    placed({ work: [work("w", { thread })], waiting: waitingOn() }),
    placed({ waiting: waitingOn({ work: WorkId.make("w") }) }),
    placed({ work: [linked], pulls: [pull("needs-you")] }),
    placed({ work: [linked], pulls: [pull("review")] }),
    // One the user hid asks nothing
    placed({ work: [linked], pulls: [pull("needs-you", true)] }),
    // Neither does a coordinator, which talks to the user all the time
    placed({ sessions: [worker("waiting", {}, "coordinator")] }),
  ]).toEqual([
    ["waiting-on-you", "Held"],
    ["waiting-on-you", "Held"],
    ["waiting-on-you", "WorkerAsks"],
    ["waiting-on-you", "Thread"],
    ["waiting-on-you", "Thread"],
    ["waiting-on-you", "PullRequest"],
    ["waiting-on-you", "PullRequest"],
    ["queued"],
    ["queued"],
  ]);
});

test("working now: a worker on a turn or a run going, never a coordinator or an idle worker", () => {
  const linked = work("w", {
    links: [Link.cases.Run.make({ run: RunId.make("run_1") })],
  });

  expect([
    placed({ sessions: [worker("starting")] }),
    placed({ sessions: [worker("running")] }),
    placed({ sessions: [worker("compacting")] }),
    placed({ work: [linked], runs: [run("running")] }),
    placed({
      runs: [run("leased")],
      startedFor: new Map([[RunId.make("run_1"), WorkId.make("w")]]),
    }),
    placed({ sessions: [worker("idle")] }),
    placed({ sessions: [worker("running", {}, "coordinator")] }),
  ]).toEqual([
    ["working", "Worker"],
    ["working", "Worker"],
    ["working", "Worker"],
    ["working", "Run"],
    ["working", "Run"],
    ["queued"],
    ["queued"],
  ]);
});

test("waiting on something else: a machine, others, Shepherd, open work or a date ahead", () => {
  const linked = work("w", { links: [pullLink] });

  const blocking = (state: Work["state"]) =>
    work("blocker", {
      state,
      links: [
        Link.cases.Work.make({ work: WorkId.make("w"), relation: "blocks" }),
      ],
    });

  const lined = (until: string) =>
    work("w", {
      status: {
        text: "Waiting for the beta",
        until: at(until),
        by: Speaker.cases.User.make({}),
        at: before,
      },
    });

  expect([
    placed({ sessions: [worker("waiting", { queued: true })] }),
    placed({
      sessions: [worker("idle", { machine: MachineId.make("desk") })],
    }),
    placed({
      sessions: [worker("running", { machine: MachineId.make("desk") })],
    }),
    placed({
      work: [
        work("w", {
          links: [Link.cases.Run.make({ run: RunId.make("run_1") })],
        }),
      ],
      runs: [run("queued")],
    }),
    placed({ work: [linked], pulls: [pull("waiting")] }),
    placed({
      work: [linked],
      pulls: [pull("shepherd")],
      shepherd: [{ repo, number: 7, state: "watching", addedAt: before }],
    }),
    placed({
      work: [linked],
      shepherd: [{ repo, number: 7, state: "stopped", addedAt: before }],
    }),
    placed({ work: [work("w"), blocking("todo")] }),
    placed({ work: [work("w"), blocking("done")] }),
    placed({ work: [lined("2027-01-05T00:00:00Z")] }),
    placed({ work: [lined("2026-12-29T00:00:00Z")] }),
  ]).toEqual([
    ["waiting", "Machine"],
    ["queued"],
    ["working", "Worker", "Machine"],
    ["waiting", "Run"],
    ["waiting", "PullRequest"],
    ["waiting", "Shepherd"],
    ["queued"],
    ["waiting", "Blocked"],
    ["queued"],
    ["waiting", "Until"],
    ["queued"],
  ]);
});

test("with nothing else, the state places a row, and done work stays for a day", () => {
  const done = (doneAt: string) =>
    work("w", { state: "done", doneAt: at(doneAt), links: [pullLink] });

  expect([
    placed({}),
    placed({ work: [work("w", { state: "in-progress" })] }),
    placed({ work: [work("w", { state: "review" })] }),
    placed({ work: [work("w", { state: "backlog" })] }),
    placed({ work: [done("2026-12-29T13:00:00Z")] }),
    placed({ work: [done("2026-12-29T11:00:00Z")] }),
    // Done work waits on nothing, though its pull request is open
    placed({
      work: [done("2026-12-29T11:00:00Z")],
      pulls: [pull("waiting")],
    }),
    // What still asks the user brings it back
    placed({
      work: [done("2026-12-20T00:00:00Z")],
      held: [held({ work: WorkId.make("w") })],
    }),
  ]).toEqual([
    ["queued"],
    ["nobody"],
    ["nobody"],
    ["backlog"],
    ["done"],
    undefined,
    undefined,
    ["waiting-on-you", "Held"],
  ]);
});

test("the first group that fits wins, and the row keeps the other reasons", () => {
  const all = facts({
    work: [
      work("w", {
        state: "backlog",
        links: [pullLink],
        status: {
          text: "All is well",
          until: at("2027-01-05T00:00:00Z"),
          by: Speaker.cases.Agent.make({ session }),
          at: before,
        },
      }),
    ],
    held: [held({ session })],
    sessions: [worker("running")],
    pulls: [pull("waiting")],
    speakers: new Map([[session, general]]),
  });

  const [row] = queueOf(all).rows;

  expect(row?.group).toBe("waiting-on-you");
  expect(row?.reasons.map((each) => [each.group, each._tag])).toEqual([
    ["waiting-on-you", "Held"],
    ["working", "Worker"],
    ["waiting", "PullRequest"],
    ["waiting", "Until"],
  ]);
  // The line's date can't lift it past a fact
  expect(row?.saidBy).toBe(general);
  expect(row?.session).toBe(session);
  expect(row?.pull).toEqual({ repo, number: 7 });
  expect(queueOf(all).counts["waiting-on-you"]).toBe(1);
});

test("a finished thread is said on its row, and no Inbox list is said too", () => {
  const all = facts({
    work: [work("w", { thread })],
    finished: new Map([[thread, before]]),
  });

  expect(queueOf(all).rows[0]?.threadDone).toEqual(before);
  expect(queueOf(all).inbox).toBe("seen");

  // Waiting again, it isn't finished
  expect(
    queueOf({ ...all, waiting: waitingOn() }).rows[0]?.threadDone,
  ).toBeUndefined();
  expect(
    queueOf({ ...all, waiting: Waiting.cases.Unknown.make({}) }).inbox,
  ).toBe("unknown");
});

test("a thread the Inbox holds for the work is its thread, an open one before a done one, then the newest", () => {
  const named = (id: string) => ({
    id: InboxThreadId.make(id),
    work: WorkId.make("w"),
  });

  const only = queueOf(
    facts({
      threads: [named("msg_1")],
      finished: new Map([[InboxThreadId.make("msg_1"), before]]),
    }),
  ).rows[0];

  expect([only?.thread, only?.threadDone]).toEqual([
    InboxThreadId.make("msg_1"),
    before,
  ]);

  const several = queueOf(
    facts({
      work: [work("w", { thread: InboxThreadId.make("msg_1") })],
      threads: [named("msg_2"), named("msg_3")],
      finished: new Map([[InboxThreadId.make("msg_3"), before]]),
    }),
  ).rows[0];

  expect([several?.thread, several?.threadDone]).toEqual([
    InboxThreadId.make("msg_2"),
    undefined,
  ]);
});

const stored = <A, E>(
  effect: Effect.Effect<A, E, Service | SqlClient.SqlClient | Scope.Scope>,
) =>
  Effect.runPromise(
    Effect.scoped(
      effect.pipe(Effect.provide(layer), Effect.provide(TestClock.layer())),
    ),
  );

const create = (
  title: string,
  state: Work["state"] = "todo",
  coordinator = general,
) =>
  Effect.gen(function* () {
    const service = yield* Service;

    // Each a second after the last, so newest first is the reverse of making
    yield* TestClock.adjust("1 second");

    return yield* service.create({
      kind: "task",
      title,
      stages: [],
      coordinator,
      state,
    });
  });

const update = (
  id: WorkId,
  patch: Parameters<(typeof Service)["Service"]["update"]>[0]["patch"],
  editor: Editor = "user",
) =>
  Effect.flatMap(Service, (service) =>
    service.update({ work: id, patch }, editor),
  );

const queued = Effect.gen(function* () {
  const service = yield* Service;

  return queueOf(facts({ work: yield* service.list({}) })).rows.map((row) => [
    row.work.title,
    row.work.place?.by,
  ]);
});

test("done_at is set when work is done, outlives an edit and goes when it's opened again", async () => {
  const result = await stored(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const made = yield* create("a");

      yield* TestClock.adjust("1 hour");

      const done = yield* update(made.id, {
        state: "done",
        status: { text: "Ignored once done" },
      });

      yield* TestClock.adjust("1 hour");

      const edited = yield* update(made.id, { title: "b" });
      const reopened = yield* update(made.id, { state: "todo" });

      // Done before `done_at` was kept
      yield* update(made.id, { state: "done" });
      yield* sql`UPDATE work SET done_at = NULL`;
      yield* TestClock.adjust("1 hour");

      const old = yield* update(made.id, { title: "c" });

      return { done, edited, reopened, old };
    }),
  );

  expect(result.done.doneAt).toEqual(result.done.updatedAt);
  expect(result.done.status).toBeUndefined();
  expect(result.edited.doneAt).toEqual(result.done.doneAt);
  expect(result.reopened.doneAt).toBeUndefined();
  expect(result.old.doneAt).toEqual(result.reopened.updatedAt);
});

test("a line says who wrote it and when, and is cleared by null or by done", async () => {
  const result = await stored(
    Effect.gen(function* () {
      const service = yield* Service;
      const made = yield* create("a");

      const agents = yield* service.update({
        work: made.id,
        patch: { status: { text: "Waiting for CI", next: "Merge" } },
        session,
      });

      const users = yield* update(made.id, { status: { text: "Parked" } });
      const cleared = yield* update(made.id, { status: null });

      return { agents, users, cleared };
    }),
  );

  expect(result.agents.status?.by).toEqual(
    Speaker.cases.Agent.make({ session }),
  );
  expect(result.agents.status?.next).toBe("Merge");
  expect(result.agents.status?.at).toEqual(result.agents.updatedAt);
  expect(result.users.status?.by).toEqual(Speaker.cases.User.make({}));
  expect(result.cleared.status).toBeUndefined();
});

test("rows with no place come newest first, the user's moves hold and a coordinator stays under them", async () => {
  const own: Editor = { coordinator: general };

  const result = await stored(
    Effect.gen(function* () {
      const [a, b, c, d] = [
        yield* create("a"),
        yield* create("b"),
        yield* create("c"),
        yield* create("d"),
      ];

      const unplaced = yield* queued;

      // Up one: before the row above it
      const moved = yield* update(a.id, { place: { before: b.id } });
      const up = yield* queued;

      yield* update(a.id, { place: { to: "top" } });
      yield* update(b.id, { place: { to: "top" } }, own);

      const under = yield* queued;

      // None of these is the agent's to move
      yield* update(a.id, { place: { after: d.id } }, own);
      yield* update(
        c.id,
        { place: { to: "top" } },
        { coordinator: CoordinatorId.make("other") },
      );
      yield* update(c.id, { place: { to: "top" } }, { coordinator: undefined });

      const kept = yield* queued;
      const parked = yield* update(a.id, { state: "backlog" });

      return { unplaced, moved, up, under, kept, parked, made: a };
    }),
  );

  expect(result.unplaced.map(([title]) => title)).toEqual(["d", "c", "b", "a"]);
  expect(result.up).toEqual([
    ["d", undefined],
    ["c", undefined],
    ["a", "user"],
    ["b", undefined],
  ]);
  // A move isn't an edit
  expect(result.moved.updatedAt).toEqual(result.made.updatedAt);
  expect(result.under).toEqual([
    ["a", "user"],
    ["b", "coordinator"],
    ["d", "coordinator"],
    ["c", "coordinator"],
  ]);
  expect(result.kept).toEqual(result.under);
  expect(result.parked.place).toBeUndefined();
});

/** Every row in order, with its place as `user`, `coordinator` or bare. */
const places = Effect.gen(function* () {
  const service = yield* Service;

  return queueOf(facts({ work: yield* service.list({}) })).rows.map(
    ({ work }) =>
      work.place === undefined
        ? work.title
        : `${work.title} ${work.place.by ?? "kept"} ${work.place.rank}`,
  );
});

test("the user's move orders only queued rows, and in-progress rows between get no place", async () => {
  const result = await stored(
    Effect.gen(function* () {
      const a = yield* create("a");
      const b = yield* create("b");
      const c = yield* create("c", "in-progress");

      yield* create("d", "review");
      yield* create("e");
      yield* update(a.id, { place: { before: b.id } });

      // Not a queued row, to move or to move against
      yield* update(c.id, { place: { to: "top" } });
      yield* update(b.id, { place: { before: c.id } });

      const service = yield* Service;

      return (yield* service.list({}))
        .toSorted((left, right) => left.title.localeCompare(right.title))
        .map((each) => [each.title, each.place]);
    }),
  );

  expect(result).toEqual([
    ["a", { rank: 2, by: "user" }],
    ["b", undefined],
    ["c", undefined],
    ["d", undefined],
    ["e", { rank: 1 }],
  ]);
});

test("once the row the user placed is done, the rows kept above it sort as unplaced", async () => {
  const result = await stored(
    Effect.gen(function* () {
      const a = yield* create("a");

      yield* create("b");

      const c = yield* create("c");

      yield* update(a.id, { place: { after: c.id } });
      yield* create("x");

      const held = yield* places;

      yield* update(a.id, { state: "done" });
      yield* create("y");

      return { held, done: yield* places };
    }),
  );

  expect(result.held).toEqual(["c kept 1", "a user 2", "x", "b"]);
  expect(result.done.slice(0, 4)).toEqual(["y", "x", "c kept 1", "b"]);
});

test("a coordinator's move orders its own rows and leaves every other where it was", async () => {
  const own: Editor = { coordinator: general };
  const other = CoordinatorId.make("other");

  const result = await stored(
    Effect.gen(function* () {
      const a = yield* create("a");
      const b = yield* create("b", "todo", other);

      yield* create("c");

      const d = yield* create("d", "todo", other);

      yield* create("e");
      yield* update(d.id, { place: { to: "top" } });

      const before = yield* places;

      // Another coordinator's row is no target
      yield* update(a.id, { place: { before: b.id } }, own);
      yield* update(a.id, { place: { after: d.id } }, own);

      const untouched = yield* places;

      yield* update(a.id, { place: { to: "top" } }, own);

      const moved = yield* places;

      yield* create("f");

      return { before, untouched, moved, made: yield* places };
    }),
  );

  expect(result.before).toEqual(["d user 1", "e", "c", "b", "a"]);
  expect(result.untouched).toEqual(result.before);
  expect(result.moved).toEqual([
    "d user 1",
    "a coordinator 1",
    "e coordinator 2",
    "b",
    "c coordinator 3",
  ]);
  expect(result.made).toEqual(["d user 1", "f", ...result.moved.slice(1)]);
});

test("a coordinator's top is above its own rows kept over a user's row, which stays put", async () => {
  const own: Editor = { coordinator: general };

  const result = await stored(
    Effect.gen(function* () {
      const a = yield* create("a");
      const x = yield* create("x", "todo", CoordinatorId.make("other"));

      yield* create("b");
      yield* update(x.id, { place: { after: a.id } });

      const before = yield* places;

      yield* update(a.id, { place: { to: "top" } }, own);
      yield* update(a.id, { place: null }, own);

      return { before, moved: yield* places };
    }),
  );

  expect(result.before).toEqual(["b kept 1", "a kept 2", "x user 3"]);
  expect(result.moved).toEqual(["a kept 1", "b kept 2", "x user 3"]);
});
