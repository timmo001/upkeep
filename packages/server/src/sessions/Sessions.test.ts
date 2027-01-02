/**
 * Sessions on its real `layerSql` over S1's `:memory:` store, with the real
 * Log, Work, Held, Coordinators, Infra, Runs and Checks, and a stand-in
 * worker (in-process `WorkerRpcs` clients that record each call) on a test
 * clock: every owner path, a start retried under one key, wakes stored and
 * delivered once, fresh sessions, ends that keep his replies, the
 * transcript, `say`, workers waking their coordinator, compaction and the
 * answers of Held.
 */
/* oxlint-disable anti-slop-effect/no-manual-tagged-construction, anti-slop-effect/no-manual-tag-comparison -- the tests spell firings and callers as plain data and read replies by tag */
import { expect, test } from "bun:test";
import { CurrentCaller } from "@upkeep/api/auth";
import { machinesCoordinator } from "@upkeep/api/coordinators/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as Held from "@upkeep/api/held/Service";
import type { NewHeld } from "@upkeep/api/held/Schema";
import {
  AutomationId,
  CoordinatorId,
  InboxMessageId,
  InboxThreadId,
  MachineId,
  RepoSlug,
  RunId,
  SessionId,
  WorkId,
} from "@upkeep/api/ids";
import { RequestFileId } from "@upkeep/api/files";
import * as Infra from "@upkeep/api/infra/Service";
import { Profiles } from "@upkeep/api/infra/Schema";
import { Rpcs as SessionsRpcs } from "@upkeep/api/sessions/Rpc";
import { RpcTest } from "effect/rpc";
import { layer as sessionsHandlers } from "./Handlers.ts";
import * as Log from "@upkeep/api/log/Service";
import * as Machines from "@upkeep/api/machines/Service";
import { Fired } from "@upkeep/api/runs/Schema";
import * as Runs from "@upkeep/api/runs/Service";
import { pushNowSubject } from "@upkeep/api/runs/heal";
import { Profile, type StartSpec } from "@upkeep/api/sessions/Schema";
import { Service } from "@upkeep/api/sessions/Service";
import * as Work from "@upkeep/api/work/Service";
import {
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Ref,
  Schema,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { Fixture as RunsFixture, definitionOf } from "../runs/testing.ts";
import { CoordinatorHooks } from "../coordinators/Hooks.ts";
import { Files } from "../requests/Files.ts";
import { Asking } from "../held/Asking.ts";
import { coordinatorOf as speaksFor } from "../held/first.ts";
import { onRecord } from "../held/testing.ts";
import { Fixture, layer, withoutSessions, type Options } from "./testing.ts";
import { layerSql } from "./Sql.ts";
import { ListChanges } from "./ListChanges.ts";
import { Relocation } from "./Relocation.ts";
import { workerNotes } from "./workerNotes.ts";

type Services = Layer.Success<ReturnType<typeof layer>>;

const run = <A, E>(body: Effect.Effect<A, E, Services>, options?: Options) =>
  Effect.runPromise(body.pipe(Effect.provide(layer(options))));

const alpha = MachineId.make("alpha");
const beta = MachineId.make("beta");
const gamma = MachineId.make("gamma");
const delta = MachineId.make("delta");
const upkeep = CoordinatorId.make("upkeep");
const kestrel = CoordinatorId.make("kestrel");
const general = CoordinatorId.make("general");

const settle = Effect.gen(function* () {
  yield* TestClock.adjust("4 seconds");

  for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
});

const ready = Effect.gen(function* () {
  const fixture = yield* Fixture;

  yield* fixture.connect("alpha");

  return fixture;
});

const spec = (fields: Partial<StartSpec> = {}): StartSpec => ({
  title: "Worker",
  role: "builder",
  why: "To fix the flaky tests",
  prompt: "go",
  ...fields,
});

const begin = (fields: Partial<StartSpec> = {}) =>
  Service.use((sessions) => sessions.start(spec(fields)));

/** A coordinator's own session, made its current one. */
const coordinatorOf = (coordinator: CoordinatorId) =>
  Effect.gen(function* () {
    const sessions = yield* Service;
    const coordinators = yield* Coordinators.Service;

    const session = yield* sessions.start(
      spec({
        title: `Coordinator: ${coordinator}`,
        role: "coordinator",
        why: "Its own session",
        coordinator,
      }),
    );

    yield* coordinators.attachSession({ coordinator, session: session.id });

    return session;
  });

const newWork = (coordinator: CoordinatorId) =>
  Work.Service.use((work) =>
    work.create({
      kind: "task",
      title: "A task",
      stages: ["build"],
      coordinator,
    }),
  );

const queuedRun = Effect.gen(function* () {
  const fixture = yield* RunsFixture;
  const runs = yield* Runs.Service;

  yield* fixture.put(definitionOf());

  const queued = yield* runs.queue({
    automation: AutomationId.make("noop"),
    fired: Fired.cases.ByHand.make({ by: "cli" }),
  });

  if (queued.run === undefined)
    return yield* Effect.die("the run wasn't queued");

  return queued.run;
});

const wakeRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql<{
    readonly id: string;
    readonly session: string;
    readonly reason: string;
  }>`SELECT id, session, reason FROM session_wakes ORDER BY at, rowid`;
});

const toSession = <D extends { readonly session: string }>(
  messages: ReadonlyArray<D>,
  id: string,
) => messages.filter((delivery) => delivery.session === id);

test("a session starts under each owner path, and nothing unowned goes anywhere but General, flagged", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const held = yield* Held.Service;
      const infra = yield* Infra.Service;
      const log = yield* Log.Service;
      const coordinators = yield* Coordinators.Service;
      const work = yield* newWork(kestrel);
      const queued = yield* queuedRun;

      const own = yield* coordinatorOf(upkeep);
      const byWork = yield* begin({ work: work.id });
      const byParent = yield* begin({ parent: byWork.id, title: "Child" });
      const byRun = yield* begin({ run: queued.id, title: "For a run" });
      const nobody = yield* begin({ title: "Nobody's" });

      const profiles = yield* infra.profiles();

      const failures = {
        parent: yield* Effect.flip(
          begin({ parent: SessionId.make("ses_nope") }),
        ),
        work: yield* Effect.flip(begin({ work: WorkId.make("work_nope") })),
        run: yield* Effect.flip(begin({ run: RunId.make("run_nope") })),
        coordinator: yield* Effect.flip(
          begin({
            role: "coordinator",
            coordinator: CoordinatorId.make("nobody"),
          }),
        ),
        clash: yield* Effect.flip(
          begin({ parent: byWork.id, work: (yield* newWork(upkeep)).id }),
        ),
      };

      const unowned = yield* held.list({
        kinds: ["unowned-session"],
        states: ["open"],
        area: "all",
      });

      const active = (yield* coordinators.list()).filter(
        (found) => found.state === "active",
      );

      const rows = (yield* log.read({ kinds: ["session"], limit: 50 })).entries;

      return {
        fixture,
        own,
        byWork,
        byParent,
        byRun,
        nobody,
        profiles,
        failures,
        unowned,
        active,
        rows,
        owner: yield* sessions.ownerOf({ session: byParent.id }),
        briefs: yield* fixture.briefs,
      };
    }),
  );

  expect(result.own.owner).toEqual({ coordinator: upkeep });
  expect(result.own.profile).toBe(result.profiles.roles.coordinator[0]);
  expect(result.own.models).toEqual(result.profiles.roles.coordinator);
  expect(result.own.position).toBe(0);
  expect(result.byWork.profile).toBe(result.profiles.roles.builder[0]);
  expect(result.byWork.models).toEqual(result.profiles.roles.builder);
  expect(result.byWork.owner.coordinator).toBe(kestrel);
  expect(result.byWork.owner.work).toBeDefined();
  expect(result.byParent.owner).toEqual({
    ...result.byWork.owner,
    parent: result.byWork.id,
  });
  expect(result.owner).toEqual(result.byParent.owner);
  expect(result.byRun.owner.coordinator).toBe(upkeep);
  expect(result.byRun.owner.flagged).toBeUndefined();
  expect(result.nobody.owner).toEqual({
    coordinator: general,
    flagged: "unowned",
  });

  expect(result.failures.parent).toMatchObject({
    _tag: "LinkFailed",
    reason: "parent-unknown",
  });
  expect(result.failures.work).toMatchObject({ _tag: "WorkNotFound" });
  expect(result.failures.run).toMatchObject({
    _tag: "LinkFailed",
    reason: "run-unknown",
  });
  expect(result.failures.coordinator).toMatchObject({
    _tag: "CoordinatorNotFound",
  });
  expect(result.failures.clash).toMatchObject({
    _tag: "LinkFailed",
    reason: "conflict",
  });

  expect(result.unowned).toHaveLength(1);
  expect(result.unowned[0]).toMatchObject({
    coordinator: general,
    title: `Who looks after "Nobody's"?`,
    recommendation: general,
    about: { session: result.nobody.id },
  });
  expect(result.unowned[0]?.choices.map((choice) => choice.id)).toEqual(
    result.active.map((found) => found.id),
  );

  expect(result.briefs[0]).toContain("upkeep");
  expect(
    result.briefs.slice(1).every((brief) => brief === workerNotes.builder),
  ).toBe(true);

  expect(
    result.rows
      .map((row) => row.text)
      .filter((text) => text.startsWith("Started")),
  ).toContain(`Started builder Worker for ${kestrel}: To fix the flaky tests`);
  expect(result.rows.find((row) => row.text.includes("Nobody's"))?.level).toBe(
    "warn",
  );
});

test("start with no connected machine, or the one asked for missing, is NoRunner", async () => {
  const { none, named } = await run(
    Effect.gen(function* () {
      const none = yield* Effect.flip(begin());

      const fixture = yield* ready;

      yield* fixture.connect("beta", { runners: ["herdr"] });

      const named = yield* Effect.flip(
        begin({ machine: MachineId.make("gone") }),
      );

      return { none, named };
    }),
  );

  expect(none).toMatchObject({ _tag: "NoRunner" });
  expect(named).toMatchObject({ _tag: "NoRunner", machine: "gone" });
});

test("a start waits for a machine that has just dropped its link and starts there once, and one away for minutes or not back in time is NoRunner", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const machine = MachineId.make("alpha");

      yield* fixture.disconnect(machine);

      const waiting = yield* Effect.forkChild(begin({ machine }));

      yield* TestClock.adjust("5 seconds");

      const early = waiting.pollUnsafe();

      yield* fixture.connect(machine);
      yield* TestClock.adjust("1 second");

      const started = yield* Fiber.join(waiting);
      const once = (yield* fixture.started).length;

      // The link drops under the start call itself, and stays down a while
      yield* Ref.set(fixture.drop, 1);

      const cut = yield* Effect.forkChild(begin({ title: "Cut" }));

      yield* TestClock.adjust("100 millis");
      yield* fixture.disconnect(machine);
      yield* TestClock.adjust("5 seconds");
      yield* fixture.connect(machine);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(cut);

      const keys = (yield* fixture.startAttempts).slice(1);
      const both = (yield* fixture.started).length;

      // A stopping worker answers the call in flight as interrupted, then goes
      yield* Ref.set(fixture.stopping, 1);

      const stopped = yield* Effect.forkChild(begin({ title: "Stopped" }));

      yield* TestClock.adjust("100 millis");
      yield* fixture.disconnect(machine);
      yield* TestClock.adjust("5 seconds");
      yield* fixture.connect(machine);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(stopped);

      const after = (yield* fixture.startAttempts).slice(3);
      yield* fixture.disconnect(machine);

      const gone = yield* Effect.forkChild(
        Effect.flip(begin({ title: "Gone", machine })),
      );

      yield* TestClock.adjust("15 seconds");

      const never = yield* Fiber.join(gone);

      yield* TestClock.adjust("2 minutes");

      // No clock moves for this one: it answers at once
      const off = yield* Effect.flip(begin({ title: "Off", machine }));

      return { early, started, once, keys, both, after, never, off };
    }),
  );

  expect(result.early).toBeUndefined();
  expect(`${result.started.machine}`).toBe("alpha");
  expect(result.once).toBe(1);
  expect(result.keys).toHaveLength(2);
  expect(new Set(result.keys).size).toBe(1);
  expect(result.both).toBe(2);
  expect(result.after).toHaveLength(2);
  expect(new Set(result.after).size).toBe(1);
  expect(result.never).toMatchObject({ _tag: "NoRunner", machine: "alpha" });
  expect(result.off).toMatchObject({ _tag: "NoRunner", machine: "alpha" });
});

test("a start whose link drops is retried under one key and starts one session, and past three retries is NoRunner", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;

      yield* Ref.set(fixture.drop, 2);

      const fiber = yield* Effect.forkChild(begin());

      yield* TestClock.adjust("3 seconds");

      const started = yield* Fiber.join(fiber);

      const keys = yield* fixture.startAttempts;
      const real = yield* fixture.started;

      yield* Ref.set(fixture.drop, 10);

      const failing = yield* Effect.forkChild(
        Effect.flip(begin({ title: "Second" })),
      );

      yield* TestClock.adjust("10 seconds");

      const refused = yield* Fiber.join(failing);

      return {
        started,
        keys,
        real,
        refused,
        attempts: (yield* fixture.startAttempts).length,
        listed: yield* sessions.list({}),
      };
    }),
  );

  expect(result.keys).toHaveLength(3);
  expect(new Set(result.keys).size).toBe(1);
  expect(result.real).toHaveLength(1);
  expect(result.real[0]?.session).toBe(result.started.id);
  expect(result.refused).toMatchObject({ _tag: "NoRunner" });
  expect(result.attempts).toBe(3 + 4);
  expect(result.listed).toHaveLength(1);
});

test("link returns a known session as it is, refuses another owner and a worker's other machine", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const work = yield* newWork(kestrel);
      const mine = SessionId.make("ses_linked");

      const link = {
        session: mine,
        work: work.id,
        machine: alpha,
        runner: "headless",
        directory: "/work",
      } as const;

      const first = yield* sessions.link(link);
      const again = yield* sessions.link(link);

      const other = yield* Effect.flip(
        sessions.link({ ...link, work: (yield* newWork(upkeep)).id }),
      );

      const stranger = yield* Effect.flip(
        sessions
          .link({
            ...link,
            session: SessionId.make("ses_other"),
            machine: beta,
          })
          .pipe(
            Effect.provideService(CurrentCaller, {
              token: "tok",
              scope: "worker",
              machine: alpha,
            }),
          ),
      );

      const missing = yield* Effect.flip(
        sessions.link({
          ...link,
          session: SessionId.make("ses_x"),
          work: WorkId.make("nope"),
        }),
      );

      const bare = yield* sessions.link({
        session: SessionId.make("ses_bare"),
        machine: alpha,
        runner: "headless",
        directory: "/work",
      });

      return { first, again, other, stranger, missing, bare };
    }),
  );

  expect(result.first).toMatchObject({
    title: "Session in work",
    role: "builder",
    why: "Linked from OpenCode",
    profile: "unknown/unknown",
    state: "running",
    machine: "alpha",
    owner: { coordinator: kestrel },
  });
  expect(result.again).toEqual(result.first);
  expect(result.other).toMatchObject({
    _tag: "LinkFailed",
    reason: "conflict",
  });
  expect(result.stranger).toMatchObject({
    _tag: "LinkFailed",
    reason: "conflict",
  });
  expect(result.missing).toMatchObject({
    _tag: "LinkFailed",
    reason: "work-unknown",
  });
  expect(result.bare.owner).toEqual({
    coordinator: general,
    flagged: "unowned",
  });
});

test("what a coordinator starts or links is its own: by who asked or by name, over the unowned placeholder", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;
      const sessions = yield* Service;
      const held = yield* Held.Service;
      const chief = yield* coordinatorOf(upkeep);

      const asked = yield* begin({ by: chief.id });
      const named = yield* begin({ coordinator: kestrel });
      const workers = yield* begin({ by: asked.id });

      const link = {
        session: SessionId.make("ses_placeholder"),
        machine: alpha,
        runner: "headless",
        directory: "/work",
      } as const;

      yield* sessions.link(link);

      const claimed = yield* sessions.link({ ...link, coordinator: kestrel });

      const open = yield* held.list({
        kinds: ["unowned-session"],
        states: ["open"],
        area: "all",
      });

      return { asked, named, workers, claimed, open };
    }),
  );

  expect(result.asked.owner).toEqual({ coordinator: upkeep });
  expect(result.named.owner).toEqual({ coordinator: kestrel });
  expect(result.workers.owner).toEqual({
    coordinator: general,
    flagged: "unowned",
  });
  expect(result.claimed.owner).toEqual({ coordinator: kestrel });
  expect(result.open.map((item) => item.about.session)).toEqual([
    result.workers.id,
  ]);
});

test("a linked session nothing else places goes to the coordinator whose remit claims its folder's repository; one nothing claims is asked about in plain words, under its current name, until it ends", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const held = yield* Held.Service;
      const log = yield* Log.Service;

      const link = (id: string, directory: string, repo?: string) =>
        sessions.link({
          session: SessionId.make(id),
          machine: alpha,
          runner: "headless",
          directory,
          ...(repo !== undefined && { repo: RepoSlug.make(repo) }),
        });

      const items = held.list({
        kinds: ["unowned-session"],
        states: ["open"],
        area: "all",
      });

      const claimed = yield* link(
        "ses_claimed",
        "/home/me/repos/kestrel",
        "timmo001/kestrel",
      );

      const placed = yield* items;

      const rows = (yield* log.read({ kinds: ["session"], limit: 10 })).entries;

      const home = yield* link("ses_home", "/home/me");

      const strange = yield* link(
        "ses_strange",
        "/home/me/repos/thing/",
        "someone/thing",
      );

      const asked = yield* items;

      yield* sessions.observe({
        session: home.id,
        state: "running",
        title: "Wall art",
      });
      const observed = yield* items;

      yield* fixture.adopt("alpha", home.id);
      yield* sessions.rename({ session: home.id, title: "Wall art, again" });
      const renamed = yield* items;

      yield* sessions.observe({ session: home.id, state: "ended" });
      yield* sessions.end({ session: strange.id });
      const left = yield* items;

      return {
        claimed,
        placed,
        rows,
        home,
        strange,
        asked,
        observed,
        renamed,
        left,
      };
    }),
  );

  expect(result.claimed.owner).toEqual({ coordinator: kestrel });
  expect(result.placed).toEqual([]);
  expect(result.rows.map((row) => row.text)).toContain(
    "Linked builder Session in kestrel for Kestrel: its folder is timmo001/kestrel",
  );

  const unowned = { coordinator: general, flagged: "unowned" } as const;

  expect(result.home.owner).toEqual(unowned);
  expect(result.strange.owner).toEqual(unowned);

  const asked = result.asked.find(
    (item) => item.about.session === result.home.id,
  );

  expect(asked).toMatchObject({
    title: `Who looks after "Session in your home folder"?`,
    summary:
      "Started in OpenCode on alpha in ~, at 12:00 on Mon 14 Dec. No coordinator's work or repository claims it, so your choice decides which coordinator watches it and gets its reports.",
    recommendation: general,
  });
  expect(result.asked.map((item) => item.title)).toContain(
    `Who looks after "Session in thing"?`,
  );

  for (const [list, title] of [
    [result.observed, "Wall art"],
    [result.renamed, "Wall art, again"],
  ] as const)
    expect(list.find((item) => item.id === asked?.id)?.title).toBe(
      `Who looks after "${title}"?`,
    );

  expect(result.observed).toHaveLength(2);
  expect(result.left).toEqual([]);
});

test("an ownerless link to a session that has an owner is refused, whether it's live or ended, and only Moves' relocation re-points a live one", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const relocation = yield* Relocation;
      const work = yield* newWork(kestrel);
      const id = SessionId.make("ses_owned_live");
      const gone = SessionId.make("ses_owned_ended");

      const owned = {
        session: id,
        work: work.id,
        machine: alpha,
        runner: "headless",
        directory: "/work",
      } as const;

      const takeOver = (session: SessionId) =>
        Effect.flip(
          sessions.link({
            session,
            machine: beta,
            runner: "headless",
            directory: "/elsewhere",
          }),
        );

      yield* sessions.link(owned);
      yield* sessions.link({ ...owned, session: gone });
      yield* sessions.end({ session: gone });

      const live = yield* takeOver(id);
      const ended = yield* takeOver(gone);

      const placement = (session: SessionId, directory: string) => ({
        session,
        machine: beta,
        runner: "headless" as const,
        directory,
      });

      yield* relocation.relocate(placement(gone, "/landed"));
      yield* relocation.relocate(placement(id, "/landed"));
      yield* relocation.relocate(
        placement(SessionId.make("ses_unknown"), "/landed"),
      );

      return {
        live,
        ended,
        endedAfter: yield* sessions.get({ session: gone }),
        moved: yield* sessions.get({ session: id }),
      };
    }),
  );

  expect(result.live).toMatchObject({ _tag: "LinkFailed", reason: "conflict" });
  expect(result.ended).toMatchObject({
    _tag: "LinkFailed",
    reason: "conflict",
  });
  expect(result.endedAfter.machine).toBe(alpha);
  expect(result.endedAfter.directory).toBe("/work");
  expect(result.moved.machine).toBe(beta);
  expect(result.moved.directory).toBe("/landed");
  expect(result.moved.owner.coordinator).toBe(kestrel);
});

test("say passes files and steer to the worker, and an interrupt stops a running turn, leaving the session idle and open", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const files = yield* Files;
      const worker = yield* begin();

      const notes = yield* files.write(
        { thread: "tok_1", name: "notes.txt", mime: "text/plain" },
        Stream.make(new TextEncoder().encode("hi")),
      );

      yield* sessions.say({
        key: "say-files",
        session: worker.id,
        text: "",
        files: [notes.id],
        steer: true,
      });

      yield* sessions.observe({ session: worker.id, state: "running" });

      const before = yield* sessions.get({ session: worker.id });

      yield* sessions.interrupt({ session: worker.id });

      const ended = yield* begin({ title: "Done" });

      yield* sessions.end({ session: ended.id });

      return {
        delivered: yield* fixture.delivered,
        before,
        after: yield* sessions.get({ session: worker.id }),
        interrupts: yield* fixture.interrupts,
        stops: yield* fixture.stops,
        ended: yield* Effect.flip(sessions.interrupt({ session: ended.id })),
        missing: yield* Effect.flip(
          sessions.interrupt({ session: SessionId.make("ses_nope") }),
        ),
      };
    }),
  );

  expect(result.delivered).toMatchObject([
    { key: "say-files", files: [{ name: "notes.txt" }], steer: true },
  ]);
  expect(result.before.state).toBe("running");
  expect(result.after.state).toBe("idle");
  expect(result.interrupts).toHaveLength(1);
  expect(result.stops).not.toContain(result.interrupts[0]);
  expect(result.ended).toMatchObject({ _tag: "SessionEnded" });
  expect(result.missing).toMatchObject({ _tag: "SessionNotFound" });
});

test("a rename changes the title in the row, the search and the feed once the worker has it, and refuses an ended, lost or unreachable session", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const worker = yield* begin({ title: "Wobbly tests" });

      const changes = yield* Effect.forkChild(
        Stream.runCollect(Stream.take(sessions.changes(), 1)),
      );

      yield* settle;

      const renamed = yield* sessions.rename({
        session: worker.id,
        title: "Stable tests",
      });

      const lost = yield* begin({ title: "Lost" });
      const ended = yield* begin({ title: "Done" });
      const away = yield* begin({ title: "Away" });

      yield* sessions.end({ session: ended.id });
      yield* fixture.forget(lost.id);

      const lostResult = yield* Effect.flip(
        sessions.rename({ session: lost.id, title: "Found" }),
      );

      yield* fixture.disconnect("alpha");

      return {
        renamed,
        row: yield* sessions.get({ session: worker.id }),
        changed: yield* Fiber.join(changes),
        old: yield* sessions.search({ text: "wobbly", limit: 10 }),
        now: yield* sessions.search({ text: "stable", limit: 10 }),
        calls: yield* fixture.renames,
        ended: yield* Effect.flip(
          sessions.rename({ session: ended.id, title: "Again" }),
        ),
        lostResult,
        lostAfter: yield* sessions.get({ session: lost.id }),
        away: yield* Effect.flip(
          sessions.rename({ session: away.id, title: "Back" }),
        ),
        missing: yield* Effect.flip(
          sessions.rename({
            session: SessionId.make("ses_nope"),
            title: "Nope",
          }),
        ),
        awayRow: yield* sessions.get({ session: away.id }),
      };
    }),
  );

  expect(result.renamed.title).toBe("Stable tests");
  expect(result.row.title).toBe("Stable tests");
  expect(result.changed).toMatchObject([{ title: "Stable tests" }]);
  expect(result.old).toEqual([]);
  expect(result.now.map((each) => each.id)).toEqual([result.row.id]);
  expect(result.calls).toMatchObject([
    { machine: "alpha", title: "Stable tests" },
  ]);
  expect(result.ended).toMatchObject({ _tag: "SessionEnded" });
  expect(result.lostResult).toMatchObject({ _tag: "SessionEnded" });
  expect(result.lostAfter.state).toBe("ended");
  expect(result.away).toMatchObject({ _tag: "NoRunner", machine: "alpha" });
  expect(result.awayRow.title).toBe("Away");
  expect(result.missing).toMatchObject({ _tag: "SessionNotFound" });
});

test("models come from a session's machine or one named, and a pick reaches the worker before the profile changes", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const worker = yield* begin({ title: "Model tests" });
      const ended = yield* begin({ title: "Done" });

      yield* sessions.end({ session: ended.id });

      const bySession = yield* sessions.models({ session: worker.id });

      const byMachine = yield* sessions.models({
        machine: MachineId.make("alpha"),
      });

      const elsewhere = yield* Effect.flip(
        sessions.models({ machine: MachineId.make("nowhere") }),
      );

      const switched = yield* sessions.setModel({
        session: worker.id,
        model: { providerID: "stand-in", id: "worker", variant: "high" },
      });

      return {
        bySession,
        byMachine,
        elsewhere,
        switched,
        reads: yield* fixture.modelReads,
        calls: yield* fixture.switches,
        row: yield* sessions.get({ session: worker.id }),
        endedList: yield* Effect.flip(sessions.models({ session: ended.id })),
        endedPick: yield* Effect.flip(
          sessions.setModel({
            session: ended.id,
            model: { providerID: "stand-in", id: "other" },
          }),
        ),
        missing: yield* Effect.flip(
          sessions.models({ session: SessionId.make("ses_nope") }),
        ),
      };
    }),
  );

  expect(result.bySession.map((each) => each.id)).toEqual(["worker", "other"]);
  expect(result.byMachine).toEqual(result.bySession);
  // the first start reads the machine's windows for its pre-flight, kept for the rest
  expect(result.reads).toEqual(["alpha", "alpha", "alpha"]);
  expect(result.elsewhere).toMatchObject({
    _tag: "NoRunner",
    machine: "nowhere",
  });
  expect(result.calls).toMatchObject([
    {
      machine: "alpha",
      model: { providerID: "stand-in", id: "worker", variant: "high" },
    },
  ]);
  expect(String(result.switched.profile)).toBe("stand-in/worker#high");
  expect(String(result.row.profile)).toBe("stand-in/worker#high");
  expect(result.row.models).toBeDefined();
  expect(result.row.position).toBeUndefined();
  expect(result.endedList).toMatchObject({ _tag: "SessionEnded" });
  expect(result.endedPick).toMatchObject({ _tag: "SessionEnded" });
  expect(result.missing).toMatchObject({ _tag: "SessionNotFound" });
});

test("a subagent takes its role's list for its parent's coordinator, else the role's, without the models cooling down", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const infra = yield* Infra.Service;
      const seed = yield* infra.profiles();

      yield* infra.setProfiles(
        Schema.decodeUnknownSync(Profiles)({
          ...Schema.encodeSync(Profiles)(seed),
          coordinators: {
            kestrel: {
              builder: ["claude-agent/opus#high"],
              researcher: [
                "claude-agent/opus#high",
                "github-copilot/claude-opus-5.5#high",
              ],
            },
          },
        }),
      );

      const listed = yield* begin({
        role: "builder",
        work: (yield* newWork(kestrel)).id,
      });

      const other = yield* begin({
        role: "builder",
        work: (yield* newWork(upkeep)).id,
      });

      const ask = (parent: SessionId) =>
        sessions.subagentModels({ parent, role: "researcher" });

      const own = yield* ask(listed.id);
      const roles = yield* ask(other.id);
      const unknown = yield* ask(SessionId.make("ses_unknown"));

      // The builder under kestrel hits a limit on the list's first model
      yield* failedWith(listed.id, {
        type: "provider.quota",
        message: "You've hit your weekly limit",
        retryAfterMs: 3_600_000,
      });

      return {
        seed,
        own,
        roles,
        unknown,
        cooled: yield* ask(listed.id),
      };
    }),
  );

  expect<ReadonlyArray<string>>(result.own).toEqual([
    "claude-agent/opus#high",
    "github-copilot/claude-opus-5.5#high",
  ]);
  expect<ReadonlyArray<string> | undefined>(result.roles).toEqual(
    result.seed.roles.researcher,
  );
  expect(result.unknown).toEqual(result.roles);
  expect<ReadonlyArray<string>>(result.cooled).toEqual([
    "github-copilot/claude-opus-5.5#high",
  ]);
});

test("a session's list is its work's repository's, else its coordinator's, else the role's, for every role, and the session records its place in it", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const infra = yield* Infra.Service;
      const works = yield* Work.Service;
      const seed = yield* infra.profiles();
      const repo = RepoSlug.make("kestrel/camera");

      yield* infra.setProfiles(
        Schema.decodeUnknownSync(Profiles)({
          ...Schema.encodeSync(Profiles)(seed),
          coordinators: {
            kestrel: {
              builder: [
                "claude-agent/opus#high",
                "github-copilot/claude-opus-5.5#high",
              ],
              reviewer: ["claude-agent/claude-fable-5-2#medium"],
            },
          },
          repos: {
            [repo]: { reviewer: ["github-copilot/gpt-6.3-astra#medium"] },
          },
        }),
      );

      const inRepo = yield* works.create({
        kind: "task",
        title: "In the repository",
        stages: ["build"],
        coordinator: kestrel,
        repos: [repo],
      });

      const elsewhere = yield* newWork(kestrel);

      const reviewer = yield* begin({ role: "reviewer", work: inRepo.id });

      const reviewerElsewhere = yield* begin({
        role: "reviewer",
        work: elsewhere.id,
      });

      const builder = yield* begin({ role: "builder", work: inRepo.id });

      const quick = yield* begin({ role: "quick", work: inRepo.id });

      const other = yield* begin({
        role: "builder",
        work: (yield* newWork(upkeep)).id,
      });

      const second = yield* sessions.setModel({
        session: builder.id,
        model: {
          providerID: "github-copilot",
          id: "claude-opus-5.5",
          variant: "high",
        },
      });

      const off = yield* sessions.setModel({
        session: builder.id,
        model: { providerID: "stand-in", id: "worker" },
      });

      return {
        seed,
        reviewer,
        reviewerElsewhere,
        builder,
        quick,
        other,
        second,
        off,
      };
    }),
  );

  expect<ReadonlyArray<string> | undefined>(result.reviewer.models).toEqual([
    "github-copilot/gpt-6.3-astra#medium",
  ]);
  expect<string>(result.reviewer.profile).toBe(
    "github-copilot/gpt-6.3-astra#medium",
  );
  expect<ReadonlyArray<string> | undefined>(
    result.reviewerElsewhere.models,
  ).toEqual(["claude-agent/claude-fable-5-2#medium"]);
  expect<ReadonlyArray<string> | undefined>(result.builder.models).toEqual([
    "claude-agent/opus#high",
    "github-copilot/claude-opus-5.5#high",
  ]);
  expect<string>(result.builder.profile).toBe("claude-agent/opus#high");
  expect(result.builder.position).toBe(0);
  expect<ReadonlyArray<string> | undefined>(result.quick.models).toEqual(
    result.seed.roles.quick,
  );
  expect<ReadonlyArray<string> | undefined>(result.other.models).toEqual(
    result.seed.roles.builder,
  );
  expect(result.second.position).toBe(1);
  expect(result.off.position).toBeUndefined();
});

test("a worker built before the model methods is WorkerOutdated, and a pick on it leaves the profile alone", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* Fixture;
      const sessions = yield* Service;

      yield* fixture.connect("alpha", { outdated: true });

      const before = yield* begin({ title: "On the old worker" });

      const oldList = yield* Effect.flip(
        sessions.models({ machine: MachineId.make("alpha") }),
      );

      const oldPick = yield* Effect.flip(
        sessions.setModel({
          session: before.id,
          model: { providerID: "stand-in", id: "other" },
        }),
      );

      return {
        oldList,
        oldPick,
        row: yield* sessions.get({ session: before.id }),
      };
    }),
  );

  expect(result.oldList).toMatchObject({
    _tag: "WorkerOutdated",
    machine: "alpha",
  });
  expect(result.oldList).toMatchObject({
    message: expect.stringContaining("needs updating"),
  });
  expect(result.oldPick._tag).toBe("WorkerOutdated");
  expect(result.row.profile).not.toBe("stand-in/other");
});

test("a chat's catalogue is filtered for its kind, and a coordinator with nothing running lists from the machine its next session would be on", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;

      const idle = yield* sessions.catalog({ coordinator: upkeep });
      const own = yield* coordinatorOf(upkeep);
      const running = yield* sessions.catalog({ coordinator: upkeep });

      const worker = yield* sessions.catalog({
        session: (yield* begin({ title: "A worker" })).id,
      });

      yield* sessions.end({ session: own.id });

      return {
        idle,
        running,
        worker,
        ended: yield* Effect.flip(sessions.catalog({ session: own.id })),
        after: yield* sessions.catalog({ coordinator: upkeep }),
        reads: yield* fixture.catalogReads,
        own,
      };
    }),
  );

  expect(result.idle.commands.map((command) => command.name)).toEqual([
    "automation",
    "server:prompt",
  ]);
  expect(result.idle.agents).toEqual([]);
  expect(result.idle.actions).toEqual(["fresh"]);
  expect(result.running.actions).toEqual([
    "compact",
    "fresh",
    "rename",
    "export",
  ]);
  expect(result.worker.commands.map((command) => command.name)).toContain(
    "init",
  );
  expect(result.worker.agents).toHaveLength(1);
  expect(result.ended._tag).toBe("SessionEnded");
  expect(result.after).toEqual(result.idle);
  expect(result.reads.map((read) => read.session === undefined)).toEqual([
    true,
    false,
    false,
    true,
  ]);
  expect(result.reads[1]?.session).toBe(result.own.id);
});

test("a command runs once per key, /compact is Upkeep's own, and what OpenCode refuses says why", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const worker = yield* begin({ title: "A worker" });

      const send = (key: string, name: string) =>
        sessions.command({ key, session: worker.id, name, text: "a b" });

      const first = yield* send("c-1", "init");
      const again = yield* send("c-1", "init");
      const refused = yield* Effect.flip(send("c-2", "nope"));

      yield* send("c-3", "compact");
      yield* send("c-3", "compact");

      // Compaction has nowhere to take them, so it doesn't run without them
      const skilled = yield* Effect.flip(
        sessions.command({
          key: "c-4",
          session: worker.id,
          name: "compact",
          text: "",
          skills: ["testing"],
        }),
      );

      const filed = yield* Effect.flip(
        sessions.command({
          key: "c-5",
          session: worker.id,
          name: "compact",
          text: "",
          files: [RequestFileId.make("file_01J00000000000000000000000")],
        }),
      );

      const say = (key: string, skill: string) =>
        sessions.say({
          key,
          session: worker.id,
          text: "Go on",
          skills: [skill],
        });

      yield* say("say-listed", "testing");

      const unlisted = yield* Effect.flip(say("say-unlisted", "browser"));

      return {
        first,
        again,
        refused,
        skilled,
        filed,
        unlisted,
        delivered: yield* fixture.delivered,
        ran: yield* fixture.commands,
        compacts: yield* fixture.compacts,
        worker,
      };
    }),
  );

  expect(result.skilled._tag).toBe("SkillsRefused");
  expect(result.unlisted._tag).toBe("SkillsRefused");
  expect(result.delivered.map((each) => each.key)).toEqual(["say-listed"]);
  expect(result.delivered[0]?.skills).toEqual(["testing"]);

  expect(result.first).toEqual({ message: "msg_cmd1" });
  expect(result.again).toEqual(result.first);
  expect(result.filed).toMatchObject({
    _tag: "CommandFailed",
    message: "/compact takes no files.",
  });
  expect(result.ran.map((each) => each.name)).toEqual(["init"]);
  expect(result.refused).toMatchObject({
    _tag: "CommandFailed",
    message: expect.stringContaining("Command not found: nope"),
  });
  expect(result.compacts).toEqual([result.worker.id]);
});

test("a command's message keeps what was typed, in its own session only", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const worker = yield* begin({ title: "A worker" });
      const other = yield* begin({ title: "Another" });

      const send = (key: string, session: SessionId, text: string) =>
        sessions.command({ key, session, name: "init", text });

      const own = yield* send("c-1", worker.id, "the login bug");
      const theirs = yield* send("c-2", other.id, "something else");

      // The keys are pruned after a while, which mustn't take the words along
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM session_says`;

      yield* Ref.set(
        fixture.transcript,
        [own, theirs].map(({ message = "" }) => ({
          id: message,
          role: "user" as const,
          text: "A page of instructions",
          at: DateTime.makeUnsafe("2026-12-14T12:00:00.000Z"),
        })),
      );

      const read = yield* sessions.transcript({
        session: worker.id,
        limit: 10,
      });

      const followed = yield* Stream.runCollect(
        sessions.follow({ session: worker.id }),
      );

      return { read: read.messages, followed: Array.from(followed) };
    }),
  );

  const typed = [{ name: "init", text: "the login bug" }, undefined];

  expect(result.read.map((each) => each.command)).toEqual(typed);
  expect(result.followed.map((each) => each.command)).toEqual(typed);
});

test("a reply's kept media shows in the transcript and to a follower, the first record stands, and a swept file is gone", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* Fixture;

      yield* fixture.connect("alpha", { open: true });

      const sessions = yield* Service;
      const files = yield* Files;
      const worker = yield* begin({ title: "A worker" });

      const written = [
        {
          id: "msg_1",
          role: "assistant" as const,
          text: "![a](/tmp/a.png)",
          at: DateTime.makeUnsafe("2026-12-14T12:00:00.000Z"),
        },
      ];

      yield* Ref.set(fixture.transcript, written);

      const upload = (name: string) =>
        files.write(
          { thread: "tok_worker", name, mime: "image/png" },
          Stream.make(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)),
        );

      const record = (path: string, file: string) =>
        sessions.recordMedia(
          {
            session: worker.id,
            message: "msg_1",
            media: [{ path, status: "kept", file }],
          },
          "tok_worker",
        );

      const followed = yield* sessions
        .follow({ session: worker.id })
        .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);

      yield* settle;

      // One that connects after the reply was written, so is never sent it
      yield* Ref.set(fixture.transcript, []);

      const late = yield* sessions
        .follow({ session: worker.id })
        .pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);

      yield* settle;
      yield* Ref.set(fixture.transcript, written);

      const first = yield* upload("a.png");

      yield* record("/tmp/a.png", first.id);
      yield* record("/tmp/a.png", (yield* upload("again.png")).id);

      const read = sessions
        .transcript({ session: worker.id, limit: 10 })
        .pipe(Effect.map((page) => page.messages[0]?.media));

      const kept = yield* read;
      const again = Array.from(yield* Fiber.join(followed));
      const caughtUp = Array.from(yield* Fiber.join(late));

      yield* files.remove("owner");

      return { first, kept, again, caughtUp, swept: yield* read };
    }),
  );

  const kept = [
    { path: "/tmp/a.png", status: "kept" as const, file: result.first },
  ];

  expect(result.kept).toEqual(kept);
  expect(result.again.map((each) => each.media)).toEqual([undefined, kept]);
  expect(result.caughtUp.map((each) => each.media)).toEqual([kept]);
  expect(result.swept).toEqual([{ path: "/tmp/a.png", status: "gone" }]);
});

test("a worker built before the catalogue methods is WorkerOutdated", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* Fixture;
      const sessions = yield* Service;

      yield* fixture.connect("alpha", { outdated: true });

      const worker = yield* begin({ title: "On the old worker" });

      return [
        yield* Effect.flip(sessions.catalog({ session: worker.id })),
        yield* Effect.flip(
          sessions.command({
            key: "c-1",
            session: worker.id,
            name: "init",
            text: "",
          }),
        ),
        // Its worker would drop the skills, so nothing is sent at all
        yield* Effect.flip(
          sessions.say({
            key: "say-skills",
            session: worker.id,
            text: "Go on",
            skills: ["testing"],
          }),
        ),
      ];
    }),
  );

  expect(result.map((error) => error._tag)).toEqual([
    "WorkerOutdated",
    "WorkerOutdated",
    "WorkerOutdated",
  ]);
});

const desktop = { tools: ["hc", "herdr-app"] } as const;

test("one message is read from its session's machine, and a worker too old for that is WorkerOutdated", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* Fixture;
      const sessions = yield* Service;

      yield* fixture.connect("alpha", { outdated: true });

      const worker = yield* begin({ title: "On the old worker" });

      const old = yield* Effect.flip(
        sessions.message({ session: worker.id, message: "msg_1" }),
      );

      yield* fixture.connect("alpha");

      const missing = yield* Effect.flip(
        sessions.message({ session: worker.id, message: "msg_1" }),
      );

      return [old._tag, missing._tag];
    }),
  );

  expect(result).toEqual(["WorkerOutdated", "MessageNotFound"]);
});

test("bring to front picks the Herdr home, then the session's own machine, then the first by name, or the one asked for, and says what Herdr refused", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const worker = yield* begin({ title: "Flaky tests" });

      const none = yield* Effect.flip(sessions.focus({ session: worker.id }));

      yield* fixture.connect("beta", desktop);
      yield* fixture.connect("delta", desktop);

      const first = yield* sessions.focus({ session: worker.id });
      const again = yield* sessions.focus({ session: worker.id });

      const own = yield* begin({ title: "On delta", machine: delta });
      const ownResult = yield* sessions.focus({ session: own.id });

      yield* fixture.connect("gamma", { ...desktop, herdrHome: true });

      const home = yield* sessions.focus({ session: worker.id });

      const asked = yield* sessions.focus({ session: worker.id, on: beta });

      const noDesktop = yield* Effect.flip(
        sessions.focus({ session: worker.id, on: alpha }),
      );

      yield* Ref.set(fixture.focusFails, "No Herdr window is open");

      const refused = yield* Effect.flip(
        sessions.focus({ session: worker.id }),
      );

      yield* Ref.set(fixture.focusFails, undefined);

      // Another viewer's worker not finding it doesn't end the session; its own machine's does
      yield* Ref.set(fixture.focusGone, true);

      const goneRemote = yield* Effect.flip(
        sessions.focus({ session: worker.id }),
      );

      const goneRemoteRow = yield* sessions.get({ session: worker.id });
      const onBeta = yield* begin({ title: "On beta", machine: beta });

      const goneOwn = yield* Effect.flip(
        sessions.focus({ session: onBeta.id, on: beta }),
      );

      const goneOwnRow = yield* sessions.get({ session: onBeta.id });

      yield* Ref.set(fixture.focusGone, false);
      yield* fixture.disconnect("alpha");

      const away = yield* Effect.flip(sessions.focus({ session: worker.id }));

      const ended = yield* begin({ title: "Done", machine: beta });

      yield* sessions.end({ session: ended.id });

      return {
        none,
        first,
        again,
        home,
        asked,
        noDesktop,
        ownResult,
        refused,
        goneRemote,
        goneRemoteRow,
        goneOwn,
        goneOwnRow,
        away,
        ended: yield* Effect.flip(sessions.focus({ session: ended.id })),
        missing: yield* Effect.flip(
          sessions.focus({ session: SessionId.make("ses_nope") }),
        ),
        calls: yield* fixture.focuses,
      };
    }),
  );

  expect(result.none).toMatchObject({ _tag: "NoRunner", runner: "herdr" });
  // Nothing is the Herdr home or holds the session, so the first by name
  expect(result.first).toEqual({ machine: beta, opened: true });
  expect(result.again).toEqual({ machine: beta, opened: false });
  expect(result.home).toEqual({ machine: gamma, opened: true });
  expect(result.asked).toEqual({ machine: beta, opened: false });
  expect(result.noDesktop).toMatchObject({
    _tag: "NoRunner",
    machine: "alpha",
  });
  expect(result.ownResult).toEqual({ machine: delta, opened: true });
  expect(result.refused).toMatchObject({
    _tag: "FocusFailed",
    message: "No Herdr window is open",
  });
  expect(result.goneRemote).toMatchObject({ _tag: "FocusFailed" });
  expect(result.goneRemoteRow.state).not.toBe("ended");
  expect(result.goneOwn).toMatchObject({ _tag: "SessionEnded" });
  expect(result.goneOwnRow.state).toBe("ended");
  expect(result.away).toMatchObject({ _tag: "NoRunner", machine: "alpha" });
  expect(result.ended).toMatchObject({ _tag: "SessionEnded" });
  expect(result.missing).toMatchObject({ _tag: "SessionNotFound" });

  expect(result.calls[0]).toMatchObject({
    on: "beta",
    machine: "alpha",
    runner: "headless",
    directory: "/work",
    title: "Flaky tests",
  });
});

test("a wake accepted mid-turn that its session never read goes to the session that replaces it, and one it read doesn't", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const worker = yield* begin();

      const ask = (message: string) =>
        sessions.wake({ session: worker.id, reason: "ask", message });

      yield* ask("read");
      yield* Ref.set(fixture.queued, true);
      yield* ask("unread");
      yield* Ref.set(fixture.queued, false);

      const successor = yield* sessions.fresh({
        session: worker.id,
        handover: "Carry on",
      });

      yield* settle;
      yield* sessions.observe({ session: successor.id, state: "idle" });
      yield* settle;

      return { successor, delivered: yield* fixture.delivered };
    }),
  );

  expect(
    result.delivered
      .filter((delivery) => delivery.session === result.successor.id)
      .map((delivery) => delivery.message),
  ).toEqual(["unread"]);
});

test("work handed to another coordinator takes its running sessions, and one the old coordinator started answers to the new one", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;
      const sessions = yield* Service;
      const coordinators = yield* Coordinators.Service;
      const chief = yield* coordinatorOf(upkeep);
      const heir = yield* coordinatorOf(kestrel);
      const work = yield* newWork(upkeep);
      const worker = yield* begin({ work: work.id, parent: chief.id });

      yield* settle;

      const handover = yield* coordinators.send({
        kind: "handover",
        from: upkeep,
        to: kestrel,
        work: work.id,
        body: "Yours now",
      });

      yield* coordinators.accept({ message: handover.id });
      yield* settle;

      return {
        heir,
        moved: yield* sessions.get({ session: worker.id }),
        stayed: yield* sessions.get({ session: chief.id }),
      };
    }),
  );

  expect(result.moved.owner).toMatchObject({
    coordinator: kestrel,
    parent: result.heir.id,
  });
  expect(result.stayed.owner).toEqual({ coordinator: upkeep });
});

test("a wake is delivered once, retried under one key when the link drops, and stored for a machine that's away until it's back", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const worker = yield* begin();

      const ask = (message: string) =>
        sessions.wake({ session: worker.id, reason: "ask", message });

      yield* ask("one");

      yield* Ref.set(fixture.drop, 2);

      const second = yield* Effect.forkChild(ask("two"));

      yield* TestClock.adjust("3 seconds");
      yield* Fiber.join(second);

      const attemptsAfterTwo = yield* fixture.attempts;

      yield* Ref.set(fixture.drop, 10);

      const third = yield* Effect.forkChild(ask("three"));

      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(third);

      yield* Ref.set(fixture.drop, 0);

      const storedAfterThree = yield* wakeRows;

      yield* fixture.disconnect("alpha");
      yield* ask("four");

      const storedAway = yield* wakeRows;
      const deliveredAway = yield* fixture.delivered;

      yield* fixture.connect("alpha");
      yield* settle;

      const missing = yield* Effect.flip(
        sessions.wake({
          session: SessionId.make("ses_nope"),
          reason: "ask",
          message: "x",
        }),
      );

      return {
        attemptsAfterTwo,
        storedAfterThree,
        storedAway,
        deliveredAway,
        delivered: yield* fixture.delivered,
        left: yield* wakeRows,
        missing,
      };
    }),
  );

  const [first, ...retried] = result.attemptsAfterTwo;

  expect(first).toBeDefined();
  expect(retried).toHaveLength(3);
  expect(new Set(retried).size).toBe(1);
  expect(retried[0]).not.toBe(first);

  expect(result.storedAfterThree.map((row) => row.reason)).toEqual(["ask"]);
  expect(result.storedAway).toHaveLength(2);
  expect(result.deliveredAway.map((delivery) => delivery.message)).toEqual([
    "one",
    "two",
  ]);

  expect(result.delivered.map((delivery) => delivery.message)).toEqual([
    "one",
    "two",
    "three",
    "four",
  ]);
  // A stored one goes under the id OpenCode takes it by
  expect(result.delivered[2]?.key).toStartWith("msg_");
  expect(new Set(result.delivered.map((delivery) => delivery.key)).size).toBe(
    4,
  );
  expect(result.left).toEqual([]);
  expect(result.missing).toMatchObject({ _tag: "SessionNotFound" });
});

test("a coordinator's wake carries its request files, sent at once or kept for the machine to come back", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const hooks = yield* CoordinatorHooks;
      const files = yield* Files;

      yield* coordinatorOf(general);

      const file = yield* files.write(
        { thread: "tok_1", name: "bill.pdf", mime: "application/pdf" },
        Stream.make(new TextEncoder().encode("%PDF")),
      );

      const wake = (message: string) =>
        hooks.wake({
          coordinator: general,
          reason: "ask",
          message,
          files: [file.id],
        });

      yield* wake("now");
      yield* fixture.disconnect("alpha");
      yield* wake("later");

      const away = yield* fixture.delivered;

      yield* fixture.connect("alpha");
      yield* settle;

      return {
        file,
        away: away.length,
        delivered: yield* fixture.delivered,
      };
    }),
  );

  expect(result.away).toBe(1);
  expect(
    result.delivered.map((delivery) => [delivery.message, delivery.files]),
  ).toEqual([
    ["now", [result.file]],
    ["later", [result.file]],
  ]);
});

test("a wake for a forgotten machine is NoRunner, and one the worker no longer runs marks the session ended", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const machines = yield* Machines.Service;
      const sessions = yield* Service;

      yield* fixture.connect("beta");

      const here = yield* begin({ machine: alpha });
      const there = yield* begin({ machine: beta });

      const wake = (session: SessionId) =>
        sessions.wake({ session, reason: "ask", message: "hi" });

      yield* machines.forget({ machine: beta });

      const forgotten = yield* Effect.flip(wake(there.id));

      yield* fixture.forget(here.id);

      const gone = yield* Effect.flip(wake(here.id));

      return {
        forgotten,
        gone,
        state: (yield* sessions.get({ session: here.id })).state,
      };
    }),
  );

  expect(result.forgotten).toMatchObject({ _tag: "NoRunner", machine: "beta" });
  expect(result.gone).toMatchObject({ _tag: "SessionEnded" });
  expect(result.state).toBe("ended");
});

test("compact asks the worker, holds wakes while it runs and delivers them once the session is observed again", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const worker = yield* begin();

      const compacting = yield* sessions
        .compact({ session: worker.id })
        .pipe(Effect.andThen(sessions.get({ session: worker.id })));

      yield* sessions.wake({
        session: worker.id,
        reason: "ask",
        message: "later",
      });

      const held = yield* wakeRows;
      const before = yield* fixture.delivered;

      yield* sessions.observe({ session: worker.id, state: "running" });

      const ended = yield* begin({ title: "Done" });

      yield* sessions.end({ session: ended.id });

      return {
        compacting,
        held,
        before,
        after: yield* fixture.delivered,
        compacts: yield* fixture.compacts,
        left: yield* wakeRows,
        again: yield* Effect.flip(sessions.compact({ session: ended.id })),
      };
    }),
  );

  expect(result.compacting.state).toBe("compacting");
  expect(result.compacts).toHaveLength(1);
  expect(result.held).toHaveLength(1);
  expect(result.before).toEqual([]);
  expect(result.after.map((delivery) => delivery.message)).toEqual(["later"]);
  expect(result.left).toEqual([]);
  expect(result.again).toMatchObject({ _tag: "SessionEnded" });
});

test("an ended session stays ended when observed again, so a turn in it after a fresh start doesn't bring it back", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const work = yield* newWork(kestrel);
      const old = yield* begin({ work: work.id });

      yield* sessions.fresh({ session: old.id, handover: "Carry on" });
      const before = yield* sessions.get({ session: old.id });

      yield* sessions.observe({ session: old.id, state: "running" });
      yield* sessions.observe({ session: old.id, state: "idle" });

      return { before, after: yield* sessions.get({ session: old.id }) };
    }),
  );

  expect(result.after.state).toBe("ended");
  expect(result.after.endedAt).toEqual(result.before.endedAt);
});

test("what a replaced agent left running is never taken as ended, as it may be its successor's", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const work = yield* newWork(kestrel);
      const old = yield* begin({ work: work.id });

      const successor = yield* sessions.fresh({
        session: old.id,
        handover: "Carry on",
      });

      const ask = sessions
        .leftOvers({
          machine: old.machine,
          sessions: [old.id, successor.id],
          reports: [],
        })
        .pipe(
          Effect.map(({ agents }) =>
            agents.map((agent) => agent.endedAt !== undefined),
          ),
        );

      const carried = yield* ask;

      yield* sessions.end({ session: successor.id });

      return { carried, after: yield* ask };
    }),
  );

  expect(result).toEqual({ carried: [false, false], after: [false, true] });
});

test("a coordinator is asked once about all its ended agents left, and nothing else is done", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const coordinator = yield* coordinatorOf(kestrel);
      const work = yield* newWork(kestrel);
      const first = yield* begin({ title: "Builder", work: work.id });
      const second = yield* begin({ title: "Reviewer", work: work.id });

      yield* sessions.end({ session: first.id });
      yield* sessions.end({ session: second.id });
      yield* settle;

      const before = (yield* fixture.delivered).length;

      // Sent again when the answer to it is lost
      const send = sessions.leftOvers({
        machine: first.machine,
        sessions: [],
        reports: [],
        asks: [first, second].map((session, at) => ({
          session: session.id,
          group: `agent-command-${at}.scope`,
          invocation: `run-${at}`,
          outcome: "asked",
          command: `bun run ${at}`,
          why: "It's listening for others to connect, and has been idle.",
          memory: 2 * 1024 ** 3,
        })),
      });

      const answer = yield* send;

      yield* settle;

      const again = yield* send;

      yield* settle;

      return {
        answer,
        again,
        first: first.id,
        coordinator: coordinator.id,
        asked: (yield* fixture.delivered).slice(before),
      };
    }),
  );

  expect(result.answer.asks).toBe(true);
  expect(result.again.asks).toBe(true);
  expect(result.asked).toHaveLength(1);
  expect(result.asked[0]?.session).toBe(result.coordinator);

  const message = result.asked[0]?.message;

  expect(message).toContain(
    `Builder (${result.first}) left this on alpha: bun run 0`,
  );
  expect(message).toContain("bun run 1");
  expect(message).toContain("It holds 2.0 GB of memory.");
  expect(message).toContain(
    'upkeep_sessions_stopLeft {"machine":"alpha","group":"agent-command-1.scope","invocation":"run-1","reason":"<why>"}',
  );
});

test("stopping a left command says what stopped, or plainly why not, and one Log row per stop", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;

      const stop = (machine: string, group: string) =>
        sessions
          .stopLeft(
            {
              machine,
              group,
              invocation: "mine",
              reason: "Nothing uses it",
            },
            { by: "agent", name: "General" },
          )
          .pipe(
            Effect.catchTag("LeftNotStopped", ({ message }) =>
              Effect.succeed(message),
            ),
          );

      const answers = [
        ...(yield* Effect.all(
          [stop("alpha", "mine.scope"), stop("alpha", "mine.scope")],
          { concurrency: 2 },
        )),
        yield* stop("alpha", "theirs.scope"),
        yield* stop("nowhere", "mine.scope"),
      ];

      yield* fixture.connect("alpha", { outdated: true });

      answers.push(yield* stop("alpha", "mine.scope"));

      const rows = (yield* (yield* Log.Service).read({
        kinds: ["session"],
        limit: 50,
      })).entries.filter((entry) => entry.text.startsWith("Stopped by"));

      return { answers, rows: rows.length };
    }),
  );

  expect(result.answers).toEqual([
    { command: "bun run dev", forced: false },
    { command: "bun run dev", forced: false },
    "It has already ended.",
    "No machine goes by nowhere.",
    "alpha's worker is an older version that can't do this yet. It updates itself within a few minutes: ask again then.",
  ]);
  expect(result.rows).toBe(1);
});

test("only what Upkeep started is said to be, and asked about its long command", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const work = yield* newWork(kestrel);
      const own = yield* begin({ work: work.id });

      const link = {
        machine: own.machine,
        runner: "headless",
        directory: "/work",
      } as const;

      // The user's own terminal session and its subagent
      const linked = yield* sessions.link({
        ...link,
        session: SessionId.make("ses_terminal"),
        work: work.id,
      });

      const child = yield* sessions.link({
        ...link,
        session: SessionId.make("ses_terminalchild"),
        parent: linked.id,
        why: "explore subagent",
      });

      const subagent = yield* sessions.link({
        ...link,
        session: SessionId.make("ses_subagent"),
        parent: own.id,
        title: "Read the logs",
        why: "explore subagent",
      });

      yield* sessions.end({ session: linked.id });

      // Each is sent again when the answer to it is lost
      const send = sessions.leftOvers({
        machine: own.machine,
        sessions: [own.id, subagent.id, linked.id, child.id],
        reports: [],
        long: [
          { session: linked.id, command: "make world", processor: 3600 },
          {
            session: own.id,
            of: subagent.id,
            group: "agent-command-2.scope",
            invocation: "run-2",
            command: "cargo build",
            processor: 3600,
          },
        ],
      });

      const answer = yield* send;

      yield* send;

      return { answer, delivered: yield* (yield* Fixture).delivered };
    }),
  );

  expect(
    result.answer.agents.map((agent) => [
      agent.started === true,
      agent.endedAt !== undefined,
    ]),
  ).toEqual([
    [true, false],
    [true, false],
    [false, false],
    [false, false],
  ]);

  const asked = result.delivered
    .map((each) => each.message)
    .filter((message) => message.includes("of processor"));

  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain(
    "A command your subagent Read the logs started on ",
  );
  expect(asked[0]).toContain("Without an answer nothing happens");
});

test("fresh keeps the title and owner, ends the old session and moves its pending wakes, and a wake for the old one follows", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const work = yield* newWork(kestrel);
      const old = yield* begin({ title: "Keeps its title", work: work.id });

      yield* sessions.compact({ session: old.id });
      yield* sessions.wake({
        session: old.id,
        reason: "ask",
        message: "pending",
      });

      const successor = yield* sessions.fresh({
        session: old.id,
        handover: "Carry on from here",
      });

      const after = yield* sessions.get({ session: old.id });
      const moved = yield* wakeRows;

      yield* sessions.observe({ session: successor.id, state: "idle" });

      const toOld = yield* sessions.wake({
        session: old.id,
        reason: "ask",
        message: "to the old one",
      });

      const third = yield* sessions.fresh({
        session: successor.id,
        handover: "And on again",
      });

      yield* sessions.observe({ session: third.id, state: "idle" });
      yield* sessions.wake({
        session: old.id,
        reason: "reply",
        message: "two starts on",
      });

      return {
        old,
        successor,
        third,
        after,
        moved,
        toOld,
        delivered: yield* fixture.delivered,
        missing: yield* Effect.flip(
          sessions.fresh({
            session: SessionId.make("ses_nope"),
            handover: "x",
          }),
        ),
        briefs: yield* fixture.briefs,
      };
    }),
  );

  expect(result.successor.title).toBe("Keeps its title");
  expect(result.successor.owner).toEqual(result.old.owner);
  expect(result.successor.machine).toBe(result.old.machine);
  expect(result.successor.replaces).toBe(result.old.id);
  expect(result.successor.id).not.toBe(result.old.id);
  expect(result.after.state).toBe("ended");
  expect(result.moved.map((row) => row.session)).toEqual([result.successor.id]);
  expect(
    result.delivered.map((delivery) => [delivery.session, delivery.message]),
  ).toEqual([
    [result.successor.id, "pending"],
    [result.successor.id, "to the old one"],
    [result.third.id, "two starts on"],
  ]);
  expect(result.missing).toMatchObject({ _tag: "SessionNotFound" });
  expect(result.briefs.every((brief) => brief === workerNotes.builder)).toBe(
    true,
  );
});

test("a fresh coordinator session is attached, given a rebuilt brief, and freshSession starts one for a coordinator with none", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const coordinators = yield* Coordinators.Service;

      const first = yield* coordinators.freshSession({
        coordinator: upkeep,
        handover: "First handover",
        reason: "by-hand",
      });

      const afterFirst = yield* coordinators.get({ coordinator: upkeep });

      yield* coordinators.update({ coordinator: upkeep, name: "Tooling" });

      const second = yield* coordinators.freshSession({
        coordinator: upkeep,
        handover: "Second handover",
        reason: "age",
      });

      const afterSecond = yield* coordinators.get({ coordinator: upkeep });
      const sessions = yield* Service;

      return {
        first,
        afterFirst,
        second,
        afterSecond,
        old: yield* sessions.get({ session: first.id }),
        briefs: yield* fixture.briefs,
      };
    }),
  );

  expect(result.first).toMatchObject({
    role: "coordinator",
    owner: { coordinator: upkeep },
    why: "Fresh session (by-hand)",
  });
  expect(result.first.replaces).toBeUndefined();
  expect(result.afterFirst.session).toBe(result.first.id);
  expect(result.second.replaces).toBe(result.first.id);
  expect(result.second.title).toBe("Coordinator: Tooling");
  expect(result.afterSecond.session).toBe(result.second.id);
  expect(result.old.state).toBe("ended");
  expect(result.briefs).toHaveLength(2);
  expect(result.briefs.every((brief) => brief !== undefined)).toBe(true);
});

test("two fresh starts at once start one session, both get it, and what the second carried is delivered once", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const coordinators = yield* Coordinators.Service;

      const twice = (words: string) =>
        Effect.all(
          [`${words} one`, `${words} two`].map((handover) =>
            coordinators.freshSession({
              coordinator: upkeep,
              handover,
              reason: "request",
            }),
          ),
          { concurrency: "unbounded" },
        );

      const none = yield* twice("request");
      const startsForNone = (yield* fixture.started).length;
      const replaced = yield* twice("again");
      yield* settle;

      return {
        none,
        startsForNone,
        replaced,
        starts: (yield* fixture.started).length,
        session: (yield* coordinators.get({ coordinator: upkeep })).session,
        delivered: (yield* fixture.delivered).map((delivery) => [
          delivery.session,
          delivery.message,
        ]),
      };
    }),
  );

  const [first, second] = result.none.map((session) => session.id);
  const [third, fourth] = result.replaced.map((session) => session.id);

  expect(second).toBe(first);
  expect(fourth).toBe(third);
  expect(result.replaced[0]?.replaces).toBe(first);
  expect(result.startsForNone).toBe(1);
  expect(result.starts).toBe(2);
  expect(result.session).toBe(third);
  expect<ReadonlyArray<ReadonlyArray<unknown>>>(result.delivered).toEqual([
    [first, "request two"],
    [third, "again two"],
  ]);
});

const startFresh = (handover: string) =>
  Coordinators.Service.use((coordinators) =>
    coordinators.freshSession({
      coordinator: upkeep,
      handover,
      reason: "by-hand",
    }),
  );

test("an archive that hangs holds up no later fresh start, and is a warning in the Log after a minute", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const log = yield* Log.Service;

      yield* startFresh("one");
      yield* Ref.set(fixture.stopGate, Effect.never);

      const second = yield* startFresh("two").pipe(Effect.forkChild);
      yield* settle;
      const third = yield* startFresh("three").pipe(Effect.forkChild);
      yield* settle;

      const startsWhileArchiving = (yield* fixture.started).length;

      yield* TestClock.adjust("1 minute");
      yield* settle;
      yield* Fiber.join(second);
      yield* Fiber.join(third);

      return {
        startsWhileArchiving,
        lines: (yield* log.read({ limit: 200 })).entries.map((entry) => [
          entry.level,
          entry.text,
        ]),
      };
    }),
  );

  expect(result.startsWhileArchiving).toBe(3);
  expect(
    result.lines.filter(
      ([level, text]) =>
        level === "warn" && text?.startsWith("Couldn't archive "),
    ),
  ).toHaveLength(2);
  expect(
    result.lines.filter(([, text]) => text?.startsWith("Archived ")),
  ).toHaveLength(0);
});

test("a start that answers after its two minutes changes nothing: the old session is still the only live one, with what was stored for it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const coordinators = yield* Coordinators.Service;
      const gate = yield* Deferred.make<void>();

      const old = yield* startFresh("one");

      yield* sessions.compact({ session: old.id });
      yield* sessions.wake({
        session: old.id,
        reason: "ask",
        message: "later",
      });
      yield* Ref.set(fixture.startGate, Deferred.await(gate));

      const start = yield* startFresh("hung").pipe(
        Effect.flip,
        Effect.forkChild,
      );

      yield* settle;
      yield* TestClock.adjust("2 minutes");
      yield* settle;

      const failed = yield* Fiber.join(start);

      yield* Deferred.succeed(gate, undefined);
      yield* settle;

      return {
        failed: failed._tag,
        old: old.id,
        current: (yield* coordinators.get({ coordinator: upkeep })).session,
        live: (yield* sessions.list({})).flatMap((each) =>
          each.role === "coordinator" && each.state !== "ended"
            ? [each.id]
            : [],
        ),
        stored: yield* wakeRows,
        stops: yield* fixture.stops,
        late: (yield* fixture.started)[1]?.session,
      };
    }),
  );

  expect(result.failed).toBe("NoRunner");
  expect(result.current).toBe(result.old);
  expect(result.live).toEqual([result.old]);
  expect(result.stored.map((wake) => String(wake.session))).toEqual([
    String(result.old),
  ]);
  expect(result.stops).toEqual([result.late ?? ""]);
});

test("a worker woken while the ones before it are archived isn't ended", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const gate = yield* Deferred.make<void>();

      const own = yield* startFresh("one");

      const first = yield* begin({ title: "First", parent: own.id });

      yield* TestClock.adjust("1 second");

      const second = yield* begin({ title: "Second", parent: own.id });

      yield* sessions.observe({ session: first.id, state: "idle" });
      yield* sessions.observe({ session: second.id, state: "idle" });
      yield* Ref.set(fixture.stopGate, Deferred.await(gate));

      const fresh = yield* startFresh("two").pipe(Effect.forkChild);

      yield* settle;
      yield* sessions.observe({ session: second.id, state: "running" });
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(fresh);

      return {
        first: (yield* sessions.get({ session: first.id })).state,
        second: (yield* sessions.get({ session: second.id })).state,
      };
    }),
  );

  expect(result).toEqual({ first: "ended", second: "running" });
});

test("a fresh start that was waiting hands over to the live session though its caller is cut", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const coordinators = yield* Coordinators.Service;
      const gate = yield* Deferred.make<void>();

      yield* startFresh("zero");
      yield* Ref.set(fixture.startGate, Deferred.await(gate));

      const first = yield* startFresh("one").pipe(Effect.forkChild);
      yield* settle;
      const second = yield* startFresh("two").pipe(Effect.forkChild);
      yield* settle;
      yield* Fiber.interrupt(first);
      yield* Fiber.interrupt(second);
      yield* Deferred.succeed(gate, undefined);
      yield* settle;

      return {
        session: (yield* coordinators.get({ coordinator: upkeep })).session,
        delivered: (yield* fixture.delivered).map((delivery) => [
          delivery.session,
          delivery.message,
        ]),
      };
    }),
  );

  expect<ReadonlyArray<ReadonlyArray<unknown>>>(result.delivered).toEqual([
    [result.session, "two"],
  ]);
});

test("a wake for a coordinator whose session ended goes to its other live one, which becomes its current session", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const coordinators = yield* Coordinators.Service;
      const hooks = yield* CoordinatorHooks;

      const other = yield* begin({ role: "coordinator", coordinator: upkeep });

      // Newer than the other, on a machine that's then off
      yield* fixture.connect("beta");
      yield* begin({
        role: "coordinator",
        coordinator: upkeep,
        machine: beta,
      });
      yield* fixture.disconnect("beta");

      const current = yield* coordinatorOf(upkeep);

      yield* sessions.end({ session: current.id });
      // As a doubled fresh start left it: attached, and already ended
      yield* coordinators.attachSession({
        coordinator: upkeep,
        session: current.id,
      });

      const woken = yield* hooks.wake({
        coordinator: upkeep,
        reason: "ask",
        message: "still there?",
      });

      yield* settle;

      return {
        other,
        woken,
        session: (yield* coordinators.get({ coordinator: upkeep })).session,
        delivered: (yield* fixture.delivered).filter(
          (delivery) => delivery.message === "still there?",
        ),
      };
    }),
  );

  expect(result.woken).toBe(true);
  expect(result.session).toBe(result.other.id);
  expect(result.delivered.map((delivery) => delivery.session)).toEqual([
    result.other.id,
  ]);
});

test("a coordinator with no live session has one item in Decisions however many wakes fail, gone once it has a session", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;
      const sessions = yield* Service;
      const coordinators = yield* Coordinators.Service;
      const hooks = yield* CoordinatorHooks;
      const held = yield* Held.Service;
      const open = held.list({ kinds: ["failure"], states: ["open"] });

      const current = yield* coordinatorOf(upkeep);
      yield* sessions.end({ session: current.id });

      const wake = hooks.wake({
        coordinator: upkeep,
        reason: "ask",
        message: "still there?",
      });

      const woken = [yield* wake, yield* wake];
      const lost = yield* open;

      yield* coordinators.freshSession({
        coordinator: upkeep,
        reason: "by-hand",
      });
      yield* settle;

      return { current, woken, lost, after: yield* open };
    }),
  );

  expect(result.woken).toEqual([false, false]);
  expect(result.lost).toMatchObject([
    {
      coordinator: upkeep,
      about: { session: result.current.id },
      choices: [{ id: "fresh" }, { id: "leave" }],
    },
  ]);
  expect(result.after).toEqual([]);
});

test("a fresh coordinator session takes over the running workers, archives the idle ones whose work is done and the old session, and leaves an idle worker on open work", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const coordinators = yield* Coordinators.Service;
      const work = yield* Work.Service;
      const own = yield* coordinatorOf(upkeep);

      const finished = yield* newWork(upkeep);
      const open = yield* newWork(upkeep);
      const running = yield* newWork(upkeep);

      yield* work.update({ work: finished.id, patch: { state: "done" } });
      yield* work.update({ work: open.id, patch: { state: "in-progress" } });
      yield* work.update({ work: running.id, patch: { state: "in-progress" } });

      const done = yield* begin({ work: finished.id, parent: own.id });
      const kept = yield* begin({ work: open.id, parent: own.id });
      const going = yield* begin({ work: running.id, parent: own.id });
      const bare = yield* begin({ parent: own.id });

      for (const worker of [done, kept, bare])
        yield* sessions.observe({ session: worker.id, state: "idle" });

      yield* sessions.observe({ session: going.id, state: "running" });
      yield* TestClock.adjust("1 second");

      const fresh = yield* coordinators.freshSession({
        coordinator: upkeep,
        reason: "work-done",
      });

      const get = (id: SessionId) => sessions.get({ session: id });

      return {
        fresh,
        stops: yield* fixture.stops,
        old: own.id,
        ids: { done: done.id, kept: kept.id, going: going.id, bare: bare.id },
        states: {
          done: (yield* get(done.id)).state,
          kept: (yield* get(kept.id)).state,
          going: (yield* get(going.id)).state,
          bare: (yield* get(bare.id)).state,
        },
        parents: {
          done: (yield* get(done.id)).owner.parent,
          kept: (yield* get(kept.id)).owner.parent,
          going: (yield* get(going.id)).owner.parent,
        },
      };
    }),
  );

  expect(result.states).toEqual({
    done: "ended",
    kept: "idle",
    going: "running",
    bare: "ended",
  });
  expect(result.parents.going).toBe(result.fresh.id);
  expect(result.parents.kept).toBe(result.fresh.id);
  expect(new Set(result.stops)).toEqual(
    new Set([result.ids.done, result.ids.bare, result.old]),
  );
});

test("a worker goes within its coordinator's machines, in their order, unless it names one", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const coordinators = yield* Coordinators.Service;

      yield* fixture.connect("beta");
      yield* fixture.connect("gamma");

      const work = yield* newWork(kestrel);

      const list = (workerMachines: ReadonlyArray<MachineId>) =>
        coordinators.update({ coordinator: kestrel, workerMachines });

      const unknown = yield* Effect.flip(list([delta]));
      const twice = yield* Effect.flip(list([beta, beta]));

      yield* list([gamma, beta]);

      const first = yield* begin({ work: work.id });
      const named = yield* begin({ work: work.id, machine: alpha });

      yield* fixture.disconnect("gamma", Duration.minutes(5));

      const second = yield* begin({ work: work.id });

      yield* fixture.disconnect("beta", Duration.minutes(5));

      // Alpha is connected, but off the list
      const none = yield* Effect.flip(begin({ work: work.id }));
      const brief = yield* coordinators.brief({ coordinator: kestrel });

      return { unknown, twice, first, named, second, none, brief };
    }),
  );

  expect(result.unknown).toMatchObject({
    _tag: "BadMachineList",
    reason: "unknown",
  });
  expect(result.twice).toMatchObject({ reason: "repeated" });
  expect(
    [result.first, result.named, result.second].map((each) => each.machine),
  ).toEqual([gamma, alpha, beta]);
  expect(result.none).toMatchObject({
    _tag: "NoRunner",
    tried: [gamma, beta],
  });
  expect(result.brief.text).toContain("Workers go to, in order: gamma, beta");
});

test("without a list, a worker goes where the fewest sessions are live", async () => {
  const machines = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;

      yield* fixture.connect("beta");

      const started = [yield* begin(), yield* begin(), yield* begin()];

      return started.map((session) => session.machine);
    }),
  );

  expect(machines).toEqual([alpha, beta, alpha]);
});

test("a fresh coordinator session moves to the coordinators' machine in a new folder, its workers reporting to it, and stays put while that machine is off", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const coordinators = yield* Coordinators.Service;
      const infra = yield* Infra.Service;

      yield* fixture.connect("beta");

      const old = yield* begin({
        role: "coordinator",
        coordinator: upkeep,
        machine: alpha,
        directory: "/checkout",
      });

      yield* coordinators.attachSession({
        coordinator: upkeep,
        session: old.id,
      });

      const child = yield* begin({ parent: old.id, machine: alpha });

      yield* sessions.observe({ session: child.id, state: "running" });
      yield* infra.setSettings(
        Object.assign({}, yield* infra.settings(), {
          coordinatorMachine: beta,
        }),
      );
      yield* fixture.disconnect("beta", Duration.minutes(5));

      const fresh = coordinators.freshSession({
        coordinator: upkeep,
        reason: "work-done",
      });

      const failed = yield* Effect.flip(fresh);
      const kept = (yield* coordinators.get({ coordinator: upkeep })).session;

      yield* fixture.connect("beta");

      const moved = yield* fresh;
      const item = yield* askedFirst(child.id, "Push one");

      const speaks = (session: SessionId) =>
        speaksFor(sessions, coordinators, item, session).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );

      return {
        old,
        failed,
        kept,
        moved,
        speaks: {
          old: yield* speaks(old.id),
          moved: yield* speaks(moved.id),
        },
        child: yield* sessions.get({ session: child.id }),
      };
    }),
  );

  expect(result.speaks).toEqual({ old: false, moved: true });
  expect(result.failed).toMatchObject({ _tag: "NoRunner", machine: beta });
  expect(result.kept).toBe(result.old.id);
  expect(result.moved.machine).toBe(beta);
  expect(result.moved.directory).not.toBe(result.old.directory);
  expect(result.child.machine).toBe(alpha);
  expect(result.child.owner.parent).toBe(result.moved.id);
});

test("an agent with no folder of its own starts in its coordinator's scratch folder, on the same machine", async () => {
  const home = "/home/x/.cache/upkeep/scratch/0123456789abcdef";

  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const coordinators = yield* Coordinators.Service;

      yield* fixture.connect("beta");

      const coordinatorIn = (directory: string) =>
        begin({
          role: "coordinator",
          coordinator: upkeep,
          machine: alpha,
          directory,
        }).pipe(
          Effect.tap((session) =>
            coordinators.attachSession({
              coordinator: upkeep,
              session: session.id,
            }),
          ),
        );

      const own = yield* coordinatorIn(home);
      const parent = own.id;

      const near = yield* begin({ parent, machine: alpha });
      const far = yield* begin({ parent, machine: beta });

      const asked = yield* begin({
        parent,
        machine: alpha,
        directory: "/asked",
      });

      const unowned = yield* begin({ machine: alpha });
      const repository = yield* coordinatorIn("/checkout");

      const checkout = yield* begin({
        parent: repository.id,
        machine: alpha,
      });

      return [near, far, asked, unowned, checkout].map(
        (session) => session.directory,
      );
    }),
  );

  // The fixture's worker answers "/work" for a session it was given no folder for
  expect(result).toEqual([home, "/work", "/asked", "/work", "/work"]);
});

test("a fresh coordinator session leaves the old session unarchived while a subagent runs under it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const coordinators = yield* Coordinators.Service;
      const own = yield* coordinatorOf(upkeep);
      const sub = yield* begin({ parent: own.id });
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM session_starts WHERE session = ${sub.id}`;
      yield* sessions.observe({ session: sub.id, state: "running" });

      yield* coordinators.freshSession({
        coordinator: upkeep,
        reason: "by-hand",
      });

      return { stops: yield* fixture.stops, old: own.id, sub: sub.id };
    }),
  );

  expect(result.stops).not.toContain(result.old);
});

test("end moves a pending reply to the coordinator's current session, and drops other wakes with the session", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;

      yield* fixture.connect("beta");

      const sessions = yield* Service;
      const own = yield* coordinatorOf(upkeep);

      const worker = yield* begin({
        title: "Away",
        machine: beta,
        work: (yield* newWork(upkeep)).id,
      });

      yield* fixture.disconnect("beta");

      yield* sessions.wake({
        session: worker.id,
        reason: "reply",
        message: "yes, do it",
      });
      yield* sessions.wake({
        session: worker.id,
        reason: "ask",
        message: "never mind",
      });

      const pending = yield* wakeRows;

      yield* sessions.end({ session: worker.id });
      // The reply is sent without the end waiting for it
      yield* settle;

      return {
        own,
        worker,
        pending,
        delivered: yield* fixture.delivered,
        left: yield* wakeRows,
        ended: yield* sessions.get({ session: worker.id }),
        again: yield* sessions.end({ session: worker.id }),
      };
    }),
  );

  expect(result.pending.map((row) => row.reason)).toEqual(["reply", "ask"]);
  expect(result.ended.state).toBe("ended");
  expect(result.ended.endedAt).toBeDefined();
  expect(result.delivered).toEqual([
    {
      machine: "alpha",
      // Under an id of its own for the session it moved to
      key: expect.stringMatching(/^msg_/),
      session: result.own.id,
      message: "From Away, which ended: yes, do it",
    },
  ]);
  expect(result.left).toEqual([]);
  expect(result.again).toBeUndefined();
});

test("end also ends the subagents OpenCode made under the session, deepest first, and never the workers a coordinator started under it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;

      const root = yield* begin({
        title: "Root",
        work: (yield* newWork(upkeep)).id,
      });

      const worker = yield* begin({ parent: root.id, title: "Started worker" });

      const link = (session: string, parent: string) =>
        Effect.gen(function* () {
          yield* fixture.adopt("alpha", session);

          return yield* sessions.link({
            session: SessionId.make(session),
            parent: SessionId.make(parent),
            role: "quick",
            why: "quick subagent",
            machine: alpha,
            runner: "headless",
            directory: "/work",
          });
        });

      const child = yield* link("ses_child", root.id);
      const grandchild = yield* link("ses_grandchild", child.id);
      const ofWorker = yield* link("ses_of_worker", worker.id);
      const sibling = yield* link("ses_sibling", root.id);

      yield* sessions.end({ session: child.id });

      const afterLeaf = {
        stops: yield* fixture.stops,
        states: yield* Effect.forEach(
          [root, worker, child, grandchild, sibling],
          (each) =>
            sessions
              .get({ session: each.id })
              .pipe(Effect.map((got) => got.state)),
        ),
      };

      yield* sessions.end({ session: root.id });

      const after = yield* Effect.forEach(
        [root, worker, child, grandchild, ofWorker, sibling],
        (each) =>
          sessions
            .get({ session: each.id })
            .pipe(Effect.map((got) => [each.id, got.state] as const)),
      );

      return {
        afterLeaf,
        stops: yield* fixture.stops,
        after: Object.fromEntries(after),
        ids: { root, worker, child, grandchild, ofWorker, sibling },
      };
    }),
  );

  const { root, worker, child, grandchild, ofWorker, sibling } = result.ids;

  // Ending one subagent ends it and its own children, and nothing around it
  expect(result.afterLeaf.stops).toEqual([grandchild.id, child.id]);
  expect(result.afterLeaf.states).toEqual([
    "running",
    "running",
    "ended",
    "ended",
    "running",
  ]);

  // Ending the root ends its remaining subagents, deepest first, then itself
  expect(result.stops).toEqual([grandchild.id, child.id, sibling.id, root.id]);
  expect(result.after[root.id]).toBe("ended");
  expect(result.after[sibling.id]).toBe("ended");
  // A worker started under it is separate work, and so is its own subagent
  expect(result.after[worker.id]).toBe("running");
  expect(result.after[ofWorker.id]).toBe("running");
});

test("transcript, follow and say reach the session's machine, and a repeated say key sends once", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const worker = yield* begin();

      const messages = [
        {
          id: "m1",
          role: "user" as const,
          text: "hello",
          at: DateTime.makeUnsafe("2026-12-14T12:00:00.000Z"),
        },
        {
          id: "m2",
          role: "assistant" as const,
          text: "hi",
          at: DateTime.makeUnsafe("2026-12-14T12:00:01.000Z"),
        },
      ];

      yield* Ref.set(fixture.transcript, messages);

      const read = yield* sessions.transcript({
        session: worker.id,
        limit: 10,
      });

      const followed = yield* Stream.runCollect(
        sessions.follow({ session: worker.id }),
      );

      yield* sessions.say({ key: "say-1", session: worker.id, text: "Go on" });
      yield* sessions.say({ key: "say-1", session: worker.id, text: "Go on" });

      const attempts = yield* fixture.attempts;

      yield* fixture.disconnect("alpha");

      const away = {
        say: yield* Effect.flip(
          sessions.say({ key: "say-2", session: worker.id, text: "Anyone?" }),
        ),
        transcript: yield* Effect.flip(
          sessions.transcript({ session: worker.id, limit: 10 }),
        ),
        follow: yield* Effect.flip(
          Stream.runCollect(sessions.follow({ session: worker.id })),
        ),
        stored: yield* wakeRows,
      };

      yield* fixture.connect("alpha");
      yield* sessions.end({ session: worker.id });

      return {
        read,
        followed,
        attempts,
        delivered: yield* fixture.delivered,
        away,
        ended: yield* Effect.flip(
          sessions.say({
            key: "say-3",
            session: worker.id,
            text: "Still there?",
          }),
        ),
        missing: yield* Effect.flip(
          sessions.say({
            key: "k",
            session: SessionId.make("ses_nope"),
            text: "x",
          }),
        ),
      };
    }),
  );

  expect(result.read.messages.map((message) => message.id)).toEqual([
    "m1",
    "m2",
  ]);
  expect([...result.followed].map((message) => message.id)).toEqual([
    "m1",
    "m2",
  ]);
  expect(result.attempts).toEqual(["say-1"]);
  expect(result.delivered.map((delivery) => delivery.message)).toEqual([
    "Go on",
  ]);
  expect(result.away.say).toMatchObject({ _tag: "NoRunner" });
  expect(result.away.transcript).toMatchObject({ _tag: "NoRunner" });
  expect(result.away.follow).toMatchObject({ _tag: "NoRunner" });
  expect(result.away.stored).toEqual([]);
  expect(result.ended).toMatchObject({ _tag: "SessionEnded" });
  expect(result.missing).toMatchObject({ _tag: "SessionNotFound" });
});

test("a worker going idle, waiting and ended wakes its coordinator once for each change, and a run's session never does", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const own = yield* coordinatorOf(upkeep);
      const queued = yield* queuedRun;

      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });
      const forRun = yield* begin({ title: "For a run", run: queued.id });

      const heard = Effect.map(fixture.delivered, (all) =>
        toSession(all, own.id).map((delivery) => delivery.message),
      );

      const observe = (
        state: "running" | "idle" | "waiting" | "ended",
        until?: string,
      ) =>
        sessions
          .observe({
            session: worker.id,
            state,
            ...(until !== undefined && { until }),
          })
          .pipe(Effect.andThen(heard));

      const counts = [
        (yield* observe("running")).length,
        (yield* observe("idle")).length,
        (yield* observe("idle")).length,
        (yield* observe("running")).length,
        (yield* observe("waiting", "his reply")).length,
        (yield* observe("ended")).length,
      ];

      yield* sessions.observe({ session: forRun.id, state: "idle" });
      yield* sessions.observe({
        session: forRun.id,
        state: "waiting",
        until: "a permission",
      });
      yield* sessions.observe({ session: forRun.id, state: "ended" });

      return { worker, counts, heard: yield* heard };
    }),
  );

  expect(result.counts).toEqual([0, 1, 1, 1, 2, 3]);
  expect(result.heard).toHaveLength(3);
  expect(result.heard[0]).toBe(
    `Worker (${result.worker.id}) is idle. It has no messages. sessions.transcript reads its output.`,
  );
  expect(result.heard[1]).toBe(
    `Worker (${result.worker.id}) is waiting: his reply. sessions.transcript reads its output.`,
  );
  expect(result.heard[2]).toBe(
    `Worker (${result.worker.id}) ended. sessions.transcript reads its output.`,
  );
});

test("a session's state clock starts when its state changes, is kept while it stays so, and starts again on the next turn", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });

      const at = (state: "running" | "idle", after: Duration.Input) =>
        TestClock.adjust(after).pipe(
          Effect.andThen(sessions.observe({ session: worker.id, state })),
          Effect.map(
            (session) =>
              DateTime.toEpochMillis(session.stateSince ?? session.startedAt) -
              DateTime.toEpochMillis(worker.startedAt),
          ),
        );

      return {
        still: yield* at("running", "1 hour"),
        idle: yield* at("idle", "5 minutes"),
        stillIdle: yield* at("idle", "5 minutes"),
        again: yield* at("running", "20 minutes"),
      };
    }),
  );

  const minute = 60_000;

  // A session starts running, and its clock isn't moved by being seen running
  expect(result.still).toBe(0);
  expect(result.idle).toBe(65 * minute);
  expect(result.stillIdle).toBe(65 * minute);
  expect(result.again).toBe(90 * minute);
});

/** Whole minutes of the test clock, with the stall check's own work let run after each. */
const minutes = (count: number) =>
  Effect.gen(function* () {
    for (let minute = 0; minute < count; minute++) {
      yield* TestClock.adjust("1 minute");

      for (let turn = 0; turn < 40; turn++) yield* Effect.yieldNow;
    }
  });

/** A message with a tool call in the state given, at the clock's now. */
const toolMessage = (id: string, status: string) =>
  Effect.gen(function* () {
    const at = yield* DateTime.now;

    return {
      id,
      role: "assistant" as const,
      text: "",
      parts: [
        {
          type: "tool",
          name: "shell",
          state: { status },
          time: { created: DateTime.toEpochMillis(at) },
        },
      ],
      at,
    };
  });

const stuckHeard = (session: string) =>
  Effect.map(
    Fixture.use((fixture) => fixture.delivered),
    (all) =>
      toSession(all, session)
        .map((delivery) => delivery.message)
        .filter((message) =>
          /looks stuck|waiting \d+ minutes|starting for \d+ minutes/.test(
            message,
          ),
        ),
  );

const failures = Effect.map(
  Held.Service.use((held) =>
    held.list({ kinds: ["failure"], states: ["open"] }),
  ),
  (items) => items.map((item) => item.title),
);

test("a session that stays starting for 5 minutes wakes its coordinator once, and a coordinator's own session reports to General", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const own = yield* coordinatorOf(upkeep);
      const chief = yield* coordinatorOf(general);
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });

      yield* sessions.observe({ session: worker.id, state: "starting" });
      yield* sessions.observe({ session: own.id, state: "starting" });

      yield* minutes(4);

      const early = yield* stuckHeard(own.id);

      yield* minutes(2);

      const first = yield* stuckHeard(own.id);

      yield* minutes(20);

      return {
        worker,
        early,
        first,
        later: yield* stuckHeard(own.id),
        general: yield* stuckHeard(chief.id),
      };
    }),
  );

  expect(result.early).toEqual([]);
  expect(result.first).toHaveLength(1);
  expect(result.first[0]).toContain(
    `Worker (${result.worker.id}) has been starting for 5 minutes`,
  );
  expect(result.later).toHaveLength(1);
  expect(result.general).toHaveLength(1);
  expect(result.general[0]).toContain("Coordinator: upkeep");
});

test("a worker going idle tells its coordinator its last message and whether it ended with a report, and a second idle in a row without one is held as a failure", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const own = yield* coordinatorOf(upkeep);
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });
      const at = yield* DateTime.now;

      const say = (text: string, status?: string) =>
        Ref.set(fixture.transcript, [
          {
            id: "m",
            role: "assistant",
            text,
            parts:
              status === undefined
                ? []
                : [{ type: "tool", name: "shell", state: { status } }],
            at,
          },
        ]);

      const idle = Effect.gen(function* () {
        yield* sessions.observe({ session: worker.id, state: "running" });
        yield* sessions.observe({ session: worker.id, state: "idle" });
      });

      yield* say("All done: tests pass and it is pushed.");
      yield* idle;

      const afterReport = yield* failures;

      yield* say("", "completed");
      yield* idle;

      const afterOne = yield* failures;

      yield* idle;

      const afterTwo = yield* failures;

      yield* idle;

      const afterThree = yield* failures;

      const heard = Effect.map(fixture.delivered, (all) =>
        toSession(all, own.id).map((delivery) => delivery.message),
      );

      return {
        worker,
        afterReport,
        afterOne,
        afterTwo,
        afterThree,
        heard: yield* heard,
      };
    }),
  );

  expect(result.heard[0]).toBe(
    `Worker (${result.worker.id}) is idle. Its turn ended with a report. Its last message: All done: tests pass and it is pushed. sessions.transcript reads its output.`,
  );
  expect(result.heard[1]).toContain("Its turn stopped partway");
  expect(result.afterReport).toEqual([]);
  expect(result.afterOne).toEqual([]);
  expect(result.afterTwo).toEqual(["Worker keeps stopping without a report"]);
  expect(result.afterThree).toEqual(result.afterTwo);
});

const answerPartway = (choice: string) =>
  run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const held = yield* Held.Service;
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });
      const at = yield* DateTime.now;

      yield* Ref.set(fixture.transcript, [
        {
          id: "m",
          role: "assistant",
          text: "",
          parts: [
            { type: "tool", name: "shell", state: { status: "completed" } },
          ],
          at,
        },
      ]);

      for (let stop = 0; stop < 2; stop++) {
        yield* sessions.observe({ session: worker.id, state: "running" });
        yield* sessions.observe({ session: worker.id, state: "idle" });
      }

      const [item] = yield* held.list({ kinds: ["failure"], states: ["open"] });

      if (item === undefined) throw new Error("nothing was held");

      yield* held.answer({ held: item.id, choice, from: "cli" });
      yield* TestClock.adjust(Duration.seconds(1));

      return {
        choices: item.choices.map((each) => each.id),
        told: toSession(yield* fixture.delivered, worker.id).map(
          (delivery) => delivery.message,
        ),
        state: (yield* sessions.get({ session: worker.id })).state,
      };
    }),
  );

test("Nudge it on a session that keeps stopping tells it to carry on, End it ends it, and Leave it does neither", async () => {
  const nudged = await answerPartway("nudge");
  const ended = await answerPartway("end");
  const left = await answerPartway("leave");

  expect(nudged.choices).toEqual(["nudge", "end", "leave"]);
  expect(
    nudged.told.some((text) => text.includes("You stopped without a report")),
  ).toBe(true);
  expect(nudged.state).not.toBe("ended");
  expect(ended.state).toBe("ended");
  expect(left.state).not.toBe("ended");
  expect(
    left.told.some((text) => text.includes("You stopped without a report")),
  ).toBe(false);
});

test("a worker going idle while it waits on something it started never counts as a stop and wakes no one, a wait that asks something is a report, and the second stop in a row is held without a wake of its own", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const own = yield* coordinatorOf(upkeep);
      const log = yield* Log.Service;
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });
      const at = yield* DateTime.now;

      const say = (text: string, status?: string) =>
        Ref.set(fixture.transcript, [
          {
            id: "m",
            role: "assistant",
            text,
            parts:
              status === undefined
                ? []
                : [{ type: "tool", name: "shell", state: { status } }],
            at,
          },
        ]);

      const idle = Effect.gen(function* () {
        yield* sessions.observe({ session: worker.id, state: "running" });
        yield* sessions.observe({ session: worker.id, state: "idle" });
      });

      const heard = Effect.map(fixture.delivered, (all) =>
        toSession(all, own.id).map((delivery) => delivery.message),
      );

      yield* say("Lint is clean; waiting on the Tear run in the background.");
      yield* idle;
      yield* idle;
      yield* idle;
      yield* idle;

      const quiet = yield* heard;
      const afterWaits = yield* failures;

      yield* say("Waiting on CI. Which branch should I rebase onto?");
      yield* idle;

      const asked = yield* heard;

      yield* say("", "running");
      yield* idle;
      yield* idle;

      return {
        worker,
        quiet,
        afterWaits,
        asked,
        afterStops: yield* failures,
        idleWakes: (yield* heard).filter((message) =>
          message.includes("is idle"),
        ),
        notes: (yield* log.read({ kinds: ["session"], limit: 50 })).entries
          .filter((entry) => entry.text.includes("is idle"))
          .map((entry) => [entry.text, entry.notable] as const),
      };
    }),
  );

  expect(result.quiet).toEqual([]);
  expect(result.afterWaits).toEqual([]);
  expect(result.asked).toHaveLength(1);
  expect(result.asked[0]).toBe(
    `Worker (${result.worker.id}) is idle. Its turn ended with a report. Its last message: Waiting on CI. Which branch should I rebase onto? sessions.transcript reads its output.`,
  );
  expect(result.afterStops).toEqual(["Worker keeps stopping without a report"]);
  expect(result.idleWakes).toHaveLength(2);
  expect(result.notes).toHaveLength(5);
  expect(result.notes.every(([, notable]) => !notable)).toBe(true);
  expect(
    result.notes.filter(([text]) => text.includes("paused, waiting")),
  ).toHaveLength(4);
  expect(
    result.notes.filter(([text]) => text.includes("stopped partway")),
  ).toHaveLength(1);
});

test("a session running with no activity for 30 minutes wakes its coordinator once, with what it was doing, and again only after new activity", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const own = yield* coordinatorOf(upkeep);
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });

      yield* Ref.set(fixture.transcript, [yield* toolMessage("m1", "running")]);

      yield* minutes(29);

      const early = yield* stuckHeard(own.id);

      yield* minutes(2);

      const first = yield* stuckHeard(own.id);

      yield* minutes(40);

      const later = yield* stuckHeard(own.id);

      yield* Ref.set(fixture.transcript, [yield* toolMessage("m2", "running")]);

      yield* minutes(31);

      return { worker, early, first, later, again: yield* stuckHeard(own.id) };
    }),
  );

  expect(result.early).toEqual([]);
  expect(result.first).toHaveLength(1);
  expect(result.first[0]).toContain(`Worker (${result.worker.id}) looks stuck`);
  expect(result.first[0]).toContain("running for 30 minutes");
  expect(result.first[0]).toContain("a shell call (running)");
  expect(result.later).toHaveLength(1);
  expect(result.again).toHaveLength(2);
});

test("a session waiting on a permission for 10 minutes wakes its coordinator once when it has no request in Upkeep and never when it has one, a new wait wakes it again, and a coordinator's own session reports to General", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const own = yield* coordinatorOf(upkeep);
      const chief = yield* coordinatorOf(general);
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });
      const asked = yield* begin({ work: (yield* newWork(upkeep)).id });

      const wait = (session: string) =>
        sessions.observe({
          session: SessionId.make(session),
          state: "waiting",
          until: "permission: run ls",
        });

      // Its request has its own card, unlike a subagent's
      yield* permission(asked.id, "run ls");
      yield* wait(worker.id);
      yield* wait(asked.id);
      yield* wait(own.id);
      yield* sessions.observe({ session: chief.id, state: "idle" });
      yield* minutes(9);

      const early = yield* stuckHeard(own.id);

      yield* minutes(1);

      const first = yield* stuckHeard(own.id);

      yield* minutes(20);

      const later = yield* stuckHeard(own.id);

      yield* sessions.observe({ session: worker.id, state: "running" });
      yield* wait(worker.id);

      yield* minutes(11);

      return {
        worker,
        asked,
        early,
        first,
        later,
        again: yield* stuckHeard(own.id),
        general: yield* stuckHeard(chief.id),
      };
    }),
  );

  expect(result.early).toEqual([]);
  expect(result.first).toHaveLength(1);
  expect(result.first[0]).toContain(
    `Worker (${result.worker.id}) has been waiting 10 minutes on permission: run ls`,
  );
  expect(result.later).toHaveLength(1);
  expect(result.again).toHaveLength(2);
  expect(result.again.join()).not.toContain(result.asked.id);
  expect(result.general).toHaveLength(1);
  expect(result.general[0]).toContain("Coordinator: upkeep");
});

test("a coordinator with no session gets a warn row, not a wake, when its worker goes idle", async () => {
  const rows = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const log = yield* Log.Service;

      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });

      yield* sessions.observe({ session: worker.id, state: "idle" });

      return (yield* log.read({ kinds: ["system"], limit: 20 })).entries;
    }),
  );

  expect(rows.map((row) => [row.level, row.text])).toContainEqual([
    "warn",
    `Couldn't wake ${upkeep}: it has no session`,
  ]);
});

test("a coordinator observed idle with a finished piece of work is asked to checkpoint once, never compacted by the server, and asked again when it's old, once a day", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const coordinators = yield* Coordinators.Service;
      const work = yield* Work.Service;
      const sql = yield* SqlClient.SqlClient;

      const own = yield* coordinatorOf(upkeep);

      yield* TestClock.adjust("1 second");

      const closures = Effect.map(fixture.delivered, (all) =>
        toSession(all, own.id).filter((delivery) =>
          delivery.message.includes("wiki.saveState"),
        ),
      );

      const finish = Effect.gen(function* () {
        const item = yield* newWork(upkeep);

        yield* work.update({ work: item.id, patch: { state: "done" } });
      });

      const idle = sessions.observe({ session: own.id, state: "idle" });

      yield* idle;

      const untouched = (yield* closures).length;

      yield* finish;
      yield* TestClock.adjust("1 second");
      yield* idle;

      const first = (yield* closures).length;

      const pending = (yield* coordinators.get({ coordinator: upkeep }))
        .checkpoint?.pending?.reason;

      yield* TestClock.adjust("1 second");
      yield* idle;

      const repeated = (yield* closures).length;

      const longAgo = DateTime.formatIso(
        DateTime.subtractDuration(yield* DateTime.now, Duration.days(8)),
      );

      yield* sql`UPDATE sessions SET started_at = ${longAgo} WHERE id = ${own.id}`;
      yield* TestClock.adjust("16 minutes");
      yield* sessions.observe({ session: own.id, state: "running" });
      yield* idle;
      yield* idle;

      return {
        untouched,
        first,
        pending,
        repeated,
        compacted: (yield* fixture.compacts).length,
        asked: (yield* closures).length,
      };
    }),
  );

  expect(result.untouched).toBe(0);
  expect(result.first).toBe(1);
  expect(result.pending).toBe("work-done");
  expect(result.repeated).toBe(1);
  expect(result.compacted).toBe(0);
  expect(result.asked).toBe(2);
});

test("a coordinator checkpoints when its work is done even with other work in progress, but not while the finished work has a live worker, an open question or a running subagent below the session", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const held = yield* Held.Service;
      const work = yield* Work.Service;
      const own = yield* coordinatorOf(upkeep);

      yield* TestClock.adjust("1 second");

      const closures = Effect.map(fixture.delivered, (all) =>
        toSession(all, own.id).filter((delivery) =>
          delivery.message.includes("wiki.saveState"),
        ),
      );

      const done = yield* newWork(upkeep);
      const going = yield* newWork(upkeep);
      const builder = yield* begin({ work: done.id });

      yield* work.update({ work: going.id, patch: { state: "in-progress" } });
      yield* work.update({ work: done.id, patch: { state: "done" } });
      yield* TestClock.adjust("1 second");
      yield* sessions.observe({ session: own.id, state: "idle" });

      const liveWorker = (yield* closures).length;

      const question = yield* permission(builder.id, "Push now");

      yield* sessions.end({ session: builder.id });
      yield* TestClock.adjust("1 second");

      const asking = (yield* closures).length;

      yield* held.answer({
        held: question.id,
        choice: "deny",
        from: "dashboard",
      });
      yield* TestClock.adjust("1 second");

      return {
        liveWorker,
        asking,
        after: (yield* closures).length,
        compacted: (yield* fixture.compacts).length,
      };
    }),
  );

  expect(result.liveWorker).toBe(0);
  expect(result.asking).toBe(0);
  expect(result.after).toBe(1);
  expect(result.compacted).toBe(0);
});

test("a coordinator isn't asked to checkpoint for work finished before checkpoints began, and its own session linked to the finished work doesn't hold the checkpoint back", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const work = yield* Work.Service;
      const sql = yield* SqlClient.SqlClient;
      const own = yield* coordinatorOf(upkeep);

      yield* TestClock.adjust("1 second");

      const closures = Effect.map(fixture.delivered, (all) =>
        toSession(all, own.id).filter((delivery) =>
          delivery.message.includes("wiki.saveState"),
        ),
      );

      const finish = Effect.gen(function* () {
        const item = yield* newWork(upkeep);

        yield* work.update({ work: item.id, patch: { state: "done" } });

        return item;
      });

      yield* sessions.observe({ session: own.id, state: "running" });
      yield* finish;
      yield* TestClock.adjust("1 second");

      const stamp = DateTime.formatIso(yield* DateTime.now);

      yield* sql`UPDATE coordinators SET checkpoints_since = ${stamp} WHERE id = ${upkeep}`;
      yield* sessions.observe({ session: own.id, state: "idle" });

      const before = (yield* closures).length;

      yield* sessions.observe({ session: own.id, state: "running" });
      yield* TestClock.adjust("1 second");

      const item = yield* finish;

      yield* sql`UPDATE sessions SET owner_work = ${item.id} WHERE id = ${own.id}`;
      yield* TestClock.adjust("1 second");
      yield* sessions.observe({ session: own.id, state: "idle" });

      return { before, after: (yield* closures).length };
    }),
  );

  expect(result.before).toBe(0);
  expect(result.after).toBe(1);
});

test("an old coordinator isn't asked for a handover mid-conversation, while a question about it is open or within an hour of something said to it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      // Kept awake: one idle this long would be asleep, with nothing to hand over
      yield* (yield* CoordinatorHooks).registerHome(Effect.succeed(upkeep));
      const sessions = yield* Service;
      const held = yield* Held.Service;
      const sql = yield* SqlClient.SqlClient;
      const own = yield* coordinatorOf(upkeep);

      const longAgo = DateTime.formatIso(
        DateTime.subtractDuration(yield* DateTime.now, Duration.days(8)),
      );

      yield* sql`UPDATE sessions SET started_at = ${longAgo} WHERE id = ${own.id}`;

      const asked = Effect.map(fixture.delivered, (all) =>
        toSession(all, own.id).filter((delivery) =>
          delivery.message.includes("coordinators.freshSession"),
        ),
      );

      const idle = sessions
        .observe({ session: own.id, state: "running" })
        .pipe(
          Effect.andThen(sessions.observe({ session: own.id, state: "idle" })),
        );

      const question = yield* permission(own.id, "Push now");

      yield* idle;

      const whileAsking = (yield* asked).length;

      yield* held.answer({
        held: question.id,
        choice: "allow-once",
        from: "dashboard",
      });
      yield* sessions.say({ key: "say-1", session: own.id, text: "Go on" });
      yield* TestClock.adjust("30 minutes");
      yield* idle;

      const whileTalking = (yield* asked).length;

      yield* TestClock.adjust("31 minutes");
      yield* idle;

      return { whileAsking, whileTalking, quiet: (yield* asked).length };
    }),
  );

  expect(result.whileAsking).toBe(0);
  expect(result.whileTalking).toBe(0);
  expect(result.quiet).toBe(1);
});

test("a wake never overtakes an older one still stored for the session", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const worker = yield* begin();

      const ask = (message: string) =>
        sessions.wake({ session: worker.id, reason: "ask", message });

      yield* Ref.set(fixture.drop, 10);

      const stored = yield* Effect.forkChild(ask("older"));

      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(stored);

      yield* Ref.set(fixture.drop, 0);

      const waiting = yield* wakeRows;

      yield* ask("newer");

      return {
        waiting,
        delivered: (yield* fixture.delivered).map(
          (delivery) => delivery.message,
        ),
        left: yield* wakeRows,
      };
    }),
  );

  expect(result.waiting).toHaveLength(1);
  expect(result.delivered).toEqual(["older", "newer"]);
  expect(result.left).toEqual([]);
});

test("a send that hangs holds up nothing but its own session", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const coordinators = yield* Coordinators.Service;
      const own = yield* coordinatorOf(upkeep);
      const other = yield* begin();
      const ending = yield* begin({ title: "Ending" });

      yield* Ref.set(fixture.hang, "lost");

      const hung = yield* Effect.forkChild(
        sessions.wake({ session: own.id, reason: "ask", message: "hung" }),
      );

      yield* settle;

      // The clock stands still, so none of these can be waiting out the limit
      yield* sessions.wake({
        session: other.id,
        reason: "ask",
        message: "elsewhere",
      });
      yield* sessions.end({ session: ending.id });

      const fresh = yield* coordinators.freshSession({
        coordinator: upkeep,
        reason: "by-hand",
      });

      yield* settle;

      const meanwhile = (yield* fixture.delivered).map((each) => each.message);

      yield* TestClock.adjust("90 seconds");
      yield* Fiber.join(hung);
      yield* settle;

      return {
        fresh,
        meanwhile,
        hung: (yield* fixture.delivered).filter(
          (each) => each.message === "hung",
        ),
        left: yield* wakeRows,
      };
    }),
  );

  expect(result.meanwhile).toContain("elsewhere");
  expect(result.meanwhile).not.toContain("hung");
  // Once, to the session that replaced the one that never answered
  expect(result.hung.map((each) => each.session)).toEqual([result.fresh.id]);
  expect(result.left).toEqual([]);
});

test("a fresh start drops the old session's checkpoint request, on its way or still waiting, and passes the rest on", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const coordinators = yield* Coordinators.Service;
      const own = yield* coordinatorOf(upkeep);

      const ask = coordinators.checkpoint({
        coordinator: upkeep,
        reason: "by-hand",
      });

      // Unlike the coordinator's own fresh start, this leaves the mark to the drop
      const fresh = (session: SessionId) =>
        sessions.fresh({ session, handover: "carry on from here" });

      const pending = Effect.map(
        coordinators.get({ coordinator: upkeep }),
        (each) => each.checkpoint?.pending,
      );

      // The request is on its way, with a plain check waiting behind it
      yield* Ref.set(fixture.hang, "lost");
      const sending = yield* Effect.forkChild(ask);
      yield* settle;
      yield* sessions.wake({
        session: own.id,
        reason: "check",
        message: "still running",
      });
      const second = yield* fresh(own.id);
      yield* TestClock.adjust("90 seconds");
      yield* Fiber.await(sending);
      yield* sessions.observe({ session: second.id, state: "idle" });
      yield* settle;
      const marks = [yield* pending];

      // Both waiting behind another message
      yield* Ref.set(fixture.hang, "lost");

      const hung = yield* Effect.forkChild(
        sessions.wake({ session: second.id, reason: "ask", message: "hung" }),
      );

      yield* settle;
      yield* ask;
      yield* sessions.wake({
        session: second.id,
        reason: "check",
        message: "carry on",
      });
      const third = yield* fresh(second.id);
      marks.push(yield* pending);
      yield* TestClock.adjust("90 seconds");
      yield* Fiber.join(hung);
      yield* settle;

      const asked = Effect.map(fixture.delivered, (all) =>
        all.filter((each) => each.message.includes("wiki.saveState")),
      );

      const dropped = yield* asked;

      yield* sessions.observe({ session: third.id, state: "idle" });
      yield* settle;
      yield* ask;
      yield* settle;

      const delivered = yield* fixture.delivered;

      return {
        dropped,
        marks,
        again: (yield* asked).map((each) => each.session),
        third: third.id,
        plain: delivered
          .filter((each) =>
            ["still running", "carry on"].includes(each.message),
          )
          .map((each) => [each.session, each.message]),
        expected: [
          [second.id, "still running"],
          [third.id, "carry on"],
        ],
        left: yield* wakeRows,
      };
    }),
  );

  expect(result.dropped).toEqual([]);
  expect(result.marks).toEqual([undefined, undefined]);
  expect(result.again).toEqual([result.third]);
  expect(result.plain).toEqual(result.expected);
  expect(result.left).toEqual([]);
});

test("a checkpoint asked for between a fresh start and its attach isn't passed on, and can be asked for again", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const coordinators = yield* Coordinators.Service;
      const hooks = yield* CoordinatorHooks;
      const own = yield* coordinatorOf(upkeep);

      const ask = coordinators.checkpoint({
        coordinator: upkeep,
        reason: "by-hand",
      });

      const asked = Effect.map(fixture.delivered, (all) =>
        all
          .filter((each) => each.message.includes("wiki.saveState"))
          .map((each) => each.session),
      );

      // The old session has ended and its replacement exists, not yet attached
      const next = yield* hooks.startFresh({
        coordinator: upkeep,
        handover: "carry on from here",
        reason: "by-hand",
        replaces: own.id,
        commit: Effect.succeed(true),
      });

      const refused = yield* Effect.flip(ask);
      yield* settle;

      const early = yield* asked;

      const held = yield* Held.Service.use((held) =>
        held.list({ kinds: ["failure"], states: ["open"] }),
      );

      yield* coordinators.attachSession({
        coordinator: upkeep,
        session: next.id,
      });
      yield* ask;
      yield* settle;

      return {
        refused: refused._tag,
        early,
        held,
        again: yield* asked,
        next: next.id,
      };
    }),
  );

  expect(result.refused).toBe("NoRunner");
  expect(result.early).toEqual([]);
  expect(result.held).toEqual([]);
  expect(result.again).toEqual([result.next]);
});

const permission = (session: SessionId, title: string) =>
  Held.Service.use((held) =>
    held.hold({
      kind: "permission",
      coordinator: upkeep,
      title,
      summary: "It asks to push",
      choices: [
        { id: "allow-once", label: "Allow once" },
        { id: "allow-always", label: "Allow always" },
        { id: "allow-for", label: "Allow for" },
        { id: "deny", label: "Deny" },
      ],
      about: { session },
    }),
  );

test("a permission answered allow-for wakes the coordinator with its scope, allow-once and deny wake no one", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const held = yield* Held.Service;
      const own = yield* coordinatorOf(upkeep);
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });

      const ask = (title: string) => permission(worker.id, title);

      /** The wake his allow always or allow for sends; opening each prompt woke the coordinator too. */
      const allowed = (delivery: { readonly message: string }) =>
        delivery.message.startsWith("The user allowed");

      const once = yield* ask("Push once");
      const denied = yield* ask("Push denied");
      const wide = yield* ask("Push to anything");
      const always = yield* ask("Push always");

      yield* held.answer({
        held: once.id,
        choice: "allow-once",
        from: "dashboard",
      });
      yield* held.answer({
        held: denied.id,
        choice: "deny",
        from: "dashboard",
      });
      yield* settle;

      const quiet = (yield* fixture.delivered).filter(allowed);

      yield* held.answer({
        held: wide.id,
        choice: "allow-for",
        scope: "these-repos",
        from: "dashboard",
      });
      yield* held.answer({
        held: always.id,
        choice: "allow-always",
        from: "inbox",
      });
      yield* settle;

      return {
        own,
        worker,
        quiet,
        woken: (yield* fixture.delivered).filter(allowed),
      };
    }),
  );

  expect(result.quiet).toEqual([]);
  // `allow-always` is OpenCode's to keep, so only `allow-for` asks for a rule
  expect(result.woken).toHaveLength(1);
  expect(result.woken[0]?.session).toBe(result.own.id);
  expect(result.woken[0]?.message).toContain("Push to anything");
  expect(result.woken[0]?.message).toContain("allow-for for these-repos");
  expect(result.woken[0]?.message).toContain(result.worker.id);
});

test("only an everywhere answer wakes a coordinator, and it's Machines", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const held = yield* Held.Service;
      const machines = yield* coordinatorOf(machinesCoordinator);
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });

      const ask = Effect.fnUntraced(function* (request: string, task: string) {
        yield* held.asked({
          request,
          session: worker.id,
          machine: MachineId.make("box"),
          directory: "/home/someone/repos/app",
          repository: RepoSlug.make("timmo001/app"),
          action: "shell",
          resources: [`mise run ${task}`],
          command: `mise run ${task}`,
          workdir: "/home/someone/repos/app",
        });

        return yield* held.hold({
          key: `permission:${worker.id}:${request}`,
          kind: "permission",
          coordinator: upkeep,
          title: `Run ${task}`,
          summary: "",
          choices: [],
          about: { session: worker.id },
        });
      });

      const project = yield* ask("per_1", "lint");
      const everywhere = yield* ask("per_2", "test");

      yield* held.answer({
        held: project.id,
        choice: "allow-project",
        from: "dashboard",
      });
      yield* held.answer({
        held: everywhere.id,
        choice: "allow-everywhere",
        from: "dashboard",
      });
      yield* settle;

      return {
        machines,
        woken: (yield* fixture.delivered).filter((delivery) =>
          delivery.message.startsWith("The user answered"),
        ),
      };
    }),
  );

  expect(result.woken).toHaveLength(1);
  expect(result.woken[0]?.session).toBe(result.machines.id);
  expect(result.woken[0]?.message).toContain(
    "Always allow `mise run test` everywhere",
  );
});

const holdOf = (
  kind:
    | "failure"
    | "permission"
    | "asks-you"
    | "review"
    | "wiki-change"
    | "decision"
    | "output",
  title: string,
  fields: Partial<NewHeld> = {},
): NewHeld => ({
  kind,
  coordinator: upkeep,
  title,
  summary: `About ${title}`,
  choices: [],
  about: {},
  ...fields,
});

test("new failure, asks-you and unowned items wake their coordinator once, together, with each title, summary and id; reviews, wiki changes and the rest wake no one", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const held = yield* Held.Service;
      const own = yield* coordinatorOf(upkeep);

      const failure = yield* held.hold(holdOf("failure", "Deps failed"));

      yield* held.markSent({
        held: failure.id,
        thread: InboxThreadId.make("thread_1"),
        message: InboxMessageId.make("message_1"),
      });

      const second = yield* held.hold(holdOf("failure", "Build failed"));
      const asks = yield* held.hold(holdOf("asks-you", "A PR asks you"));

      yield* held.hold(holdOf("review", "Skill change"));
      yield* held.hold(holdOf("wiki-change", "3 wiki decision changes"));
      yield* held.hold(
        holdOf("decision", "Which one?", { recommendation: "a" }),
      );
      yield* held.hold(holdOf("output", "Held output"));
      yield* settle;

      const woken = (yield* fixture.delivered).filter(
        (delivery) => delivery.session === own.id,
      );

      return { woken, failure, second, asks };
    }),
  );

  expect(result.woken).toHaveLength(1);

  const [message = ""] = result.woken.map((delivery) => delivery.message);

  expect(message).toContain("3 items were held");
  expect(message).toContain("Deps failed");
  expect(message).toContain("About Deps failed");
  expect(message).toContain(result.failure.id);
  expect(message).toContain(result.second.id);
  expect(message).toContain(result.asks.id);
});

test("an item on a coordinator's own session, or on one that's gone, goes to General", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const held = yield* Held.Service;
      const own = yield* coordinatorOf(upkeep);
      const top = yield* coordinatorOf(general);

      const onOwnSession = yield* held.hold(
        holdOf("failure", "I failed", { about: { session: own.id } }),
      );

      const onGone = yield* held.hold(
        holdOf("failure", "Nobody's failure", {
          coordinator: CoordinatorId.make("gone"),
        }),
      );

      const onGeneral = yield* held.hold(
        holdOf("failure", "General failed", {
          coordinator: general,
          about: { session: top.id },
        }),
      );

      yield* settle;

      return {
        own,
        top,
        onOwnSession,
        onGone,
        onGeneral,
        delivered: yield* fixture.delivered,
      };
    }),
  );

  const toGeneral = result.delivered.filter(
    (delivery) => delivery.session === result.top.id,
  );

  expect(
    result.delivered.filter((delivery) => delivery.session === result.own.id),
  ).toEqual([]);
  expect(toGeneral).toHaveLength(1);
  expect(toGeneral[0]?.message).toContain(result.onOwnSession.id);
  expect(toGeneral[0]?.message).toContain("for upkeep, which can't take it");
  expect(toGeneral[0]?.message).toContain(result.onGone.id);
  expect(toGeneral[0]?.message).not.toContain(result.onGeneral.id);
});

test("a failure that repeats an earlier open item on its subject says so, and the superseded one isn't woken for", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const held = yield* Held.Service;
      const own = yield* coordinatorOf(upkeep);

      const again = (title: string) =>
        held.hold(
          holdOf("failure", title, {
            about: { subject: "deps:timmo001/upkeep" },
          }),
        );

      const first = yield* again("Deps failed once");
      const second = yield* again("Deps failed twice");

      yield* settle;

      return {
        first,
        second,
        woken: (yield* fixture.delivered).filter(
          (delivery) => delivery.session === own.id,
        ),
      };
    }),
  );

  expect(result.woken).toHaveLength(1);
  expect(result.woken[0]?.message).toContain(result.second.id);
  expect(result.woken[0]?.message).not.toContain(result.first.id);
  expect(result.woken[0]?.message).toContain("repeats 1 earlier open item");
});

/** A permission of a session, asked of `upkeep`'s coordinator first. */
const askedFirst = Effect.fnUntraced(function* (
  session: SessionId,
  title: string,
) {
  const key = yield* onRecord(session, title);

  return yield* (yield* Asking).hold(
    holdOf("permission", title, { about: { session }, key }),
    upkeep,
  );
});

test("a permission wakes the coordinator that has it at once, one wake each with its id, and the session waiting on it sends none of its own", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const own = yield* coordinatorOf(upkeep);
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });

      yield* sessions.observe({
        session: worker.id,
        state: "waiting",
        until: "permission: Push one",
      });
      const first = yield* askedFirst(worker.id, "Push one");
      const second = yield* askedFirst(worker.id, "Push two");
      yield* settle;

      return {
        first,
        second,
        woken: (yield* fixture.delivered)
          .filter((delivery) => delivery.session === own.id)
          .map((delivery) => delivery.message),
      };
    }),
  );

  expect(result.woken).toHaveLength(2);
  expect(result.woken[0]).toContain(result.first.id);
  expect(result.woken[0]).toContain("upkeep_held_answer");
  expect(result.woken[1]).toContain(result.second.id);
});

test("after a coordinator starts fresh only its new session speaks for it, and a request waiting over the switch is still denied in 15 minutes", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;
      const sessions = yield* Service;
      const coordinators = yield* Coordinators.Service;
      const old = yield* coordinatorOf(upkeep);
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });
      const item = yield* askedFirst(worker.id, "Push one");

      const speaks = (session: SessionId) =>
        speaksFor(sessions, coordinators, item, session).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );

      const before = yield* speaks(old.id);

      const fresh = yield* coordinators.freshSession({
        coordinator: upkeep,
        handover: "Carry on",
        reason: "by-hand",
      });

      const after = {
        old: yield* speaks(old.id),
        fresh: yield* speaks(fresh.id),
      };

      yield* TestClock.adjust("16 minutes");
      yield* settle;

      return {
        before,
        after,
        waited: yield* (yield* Held.Service).get({ held: item.id }),
      };
    }),
  );

  expect(result.before).toBe(true);
  expect(result.after).toEqual({ old: false, fresh: true });
  expect(result.waited.state).toBe("answered");
  expect(result.waited.answer?.choice).toBe("deny");
  expect(result.waited.passedOn).toBeUndefined();
});

test("a permission no coordinator can be woken for waits with its coordinator, not the user", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;
      const held = yield* Held.Service;
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });
      const item = yield* askedFirst(worker.id, "Push");

      yield* settle;

      return yield* held.get({ held: item.id });
    }),
  );

  expect(result.withCoordinator?.coordinator).toBe(upkeep);
  expect(result.passedOn).toBeUndefined();
});

test("a coordinator's permission wake shows the asked-by parts before the whole command", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const held = yield* Held.Service;
      const top = yield* coordinatorOf(upkeep);
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });

      yield* held.asked({
        session: worker.id,
        machine: MachineId.make("box"),
        request: "per_wake_part",
        action: "shell",
        resources: ["true; ssh a@b.test 'gh pr comment 1'"],
        role: "builder",
      });

      yield* (yield* Asking).hold(
        {
          key: `permission:${worker.id}:per_wake_part`,
          kind: "permission",
          coordinator: upkeep,
          title: "Run ssh",
          summary: "true; ssh a@b.test 'gh pr comment 1'",
          choices: [],
          about: { session: worker.id },
          permission: {
            id: "per_wake_part",
            sentence: "Run `ssh`",
            tool: "shell",
            code: "true; ssh a@b.test 'gh pr comment 1'",
            language: "bash",
            sessionTitle: "Builder",
            machine: "box",
            action: "shell",
            resources: ["true; ssh a@b.test 'gh pr comment 1'"],
            askedBy: {
              parts: [
                {
                  part: "ssh a@b.test 'gh pr comment 1'",
                  rule: "ssh *gh *",
                },
              ],
            },
          },
        },
        upkeep,
      );

      yield* settle;

      return (yield* fixture.delivered).find(
        (delivery) => delivery.session === top.id,
      )?.message;
    }),
  );

  expect(result).toBeDefined();
  const partAt = result?.indexOf("Asked because of:") ?? -1;
  const codeAt = result?.indexOf("```bash") ?? -1;

  expect(partAt).toBeGreaterThan(-1);
  expect(codeAt).toBeGreaterThan(partAt);
  expect(result).toContain("ssh a@b.test 'gh pr comment 1'");
  expect(result).toContain("rule `ssh *gh *`");
});

test("an item for a coordinator with no live session goes to General", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const held = yield* Held.Service;
      const top = yield* coordinatorOf(general);

      const none = yield* held.hold(holdOf("failure", "Nobody runs this"));

      yield* settle;

      const asked = (yield* fixture.delivered).filter(
        (delivery) => delivery.session === top.id,
      );

      const gone = yield* coordinatorOf(kestrel);

      yield* sessions.observe({ session: gone.id, state: "ended" });

      const ended = yield* held.hold(
        holdOf("failure", "Its session ended", { coordinator: kestrel }),
      );

      yield* settle;

      return {
        none,
        ended,
        asked,
        all: (yield* fixture.delivered).filter(
          (delivery) => delivery.session === top.id,
        ),
      };
    }),
  );

  expect(result.asked).toHaveLength(1);
  expect(result.asked[0]?.message).toContain(result.none.id);
  expect(result.asked[0]?.message).toContain("for upkeep, which can't take it");
  expect(result.all).toHaveLength(2);
  expect(result.all[1]?.message).toContain(result.ended.id);
  expect(result.all[1]?.message).toContain("for kestrel, which can't take it");
});

test("a wake that couldn't be delivered isn't marked told, so the item's next write sends it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const held = yield* Held.Service;

      const item = yield* held.hold(holdOf("failure", "Nobody is there"));

      yield* settle;

      const before = yield* fixture.delivered;
      const top = yield* coordinatorOf(general);

      yield* held.markSent({
        held: item.id,
        thread: InboxThreadId.make("thread_1"),
        message: InboxMessageId.make("message_1"),
      });
      yield* settle;

      return {
        before,
        after: (yield* fixture.delivered).filter(
          (delivery) => delivery.session === top.id,
        ),
        item,
      };
    }),
  );

  expect(result.before).toEqual([]);
  expect(result.after).toHaveLength(1);
  expect(result.after[0]?.message).toContain(result.item.id);
});

test("a reply of his wakes the session it's about, and an unowned session answered moves to the coordinator he chose", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const held = yield* Held.Service;
      const sessions = yield* Service;
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });
      const nobody = yield* begin({ title: "Nobody's" });

      const question = yield* held.hold({
        kind: "decision",
        coordinator: upkeep,
        title: "Which database?",
        summary: "",
        choices: [
          { id: "sqlite", label: "SQLite" },
          { id: "pg", label: "Postgres" },
        ],
        recommendation: "sqlite",
        about: { session: worker.id },
      });

      yield* held.answer({
        held: question.id,
        choice: "pg",
        from: "dashboard",
      });

      const [unowned] = yield* held.list({
        kinds: ["unowned-session"],
        states: ["open"],
        area: "all",
      });

      if (unowned === undefined) return yield* Effect.die("no unowned item");

      yield* held.answer({
        held: unowned.id,
        choice: "kestrel",
        from: "dashboard",
      });
      yield* settle;

      return {
        delivered: yield* fixture.delivered,
        worker,
        moved: yield* sessions.get({ session: nobody.id }),
        listed: yield* sessions.list({ flagged: true }),
      };
    }),
  );

  expect(result.delivered).toHaveLength(1);
  expect(result.delivered[0]).toMatchObject({ session: result.worker.id });
  expect(result.delivered[0]?.message).toBe(
    'Answered "Which database?": Postgres',
  );
  expect(result.moved.owner).toEqual({ coordinator: kestrel });
  expect(result.listed).toEqual([]);
});

test("an answer to an item with no session wakes its coordinator's current session once, and one that settles itself wakes no one", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const held = yield* Held.Service;
      const coordinators = yield* Coordinators.Service;
      const old = yield* coordinatorOf(upkeep);
      const work = (yield* newWork(upkeep)).id;

      const choices = [
        { id: "yes", label: "Yes, reword it" },
        { id: "no", label: "No, leave it" },
      ];

      const question = yield* held.hold(
        holdOf("decision", "Reword it?", { choices, about: { work } }),
      );

      const changes = yield* held.hold(
        holdOf("wiki-change", "3 wiki changes", {
          choices: [{ id: "reject", label: "Reject all" }],
        }),
      );

      const parked = yield* held.hold(
        holdOf("output", "A trial's copies", {
          choices: [{ id: "drop", label: "Drop" }],
          about: { subject: pushNowSubject("skills-sync") },
        }),
      );

      const fresh = yield* coordinators.freshSession({
        coordinator: upkeep,
        reason: "by-hand",
      });

      yield* settle;

      const before = (yield* fixture.delivered).length;

      yield* held.answer({
        held: question.id,
        choice: "yes",
        text: "but keep it short",
        from: "dashboard",
      });
      yield* held.answer({
        held: changes.id,
        choice: "reject",
        from: "dashboard",
      });
      yield* held.answer({
        held: parked.id,
        choice: "drop",
        from: "dashboard",
      });

      // A later write to an answered item must not send it again
      yield* held.markSent({
        held: question.id,
        thread: InboxThreadId.make("thread_1"),
        message: InboxMessageId.make("message_1"),
      });
      yield* settle;

      return {
        old,
        fresh,
        question,
        work,
        woken: (yield* fixture.delivered).slice(before),
      };
    }),
  );

  expect(result.fresh.id).not.toBe(result.old.id);
  expect(result.woken).toHaveLength(1);
  expect(result.woken[0]).toMatchObject({
    session: result.fresh.id,
    message: `Answered "Reword it?" (${result.question.id}, ${result.work}): Yes, reword it: but keep it short`,
  });
});

test("an answer given while neither its coordinator nor General is running waits for whichever comes back, is sent once, and not again after a restart", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const held = yield* Held.Service;
      const sessions = yield* Service;

      const answers = fixture.delivered.pipe(
        Effect.map((sent) =>
          sent.filter((each) => each.message.startsWith("Answered")),
        ),
      );

      const answerWithNobody = (title: string) =>
        Effect.gen(function* () {
          const question = yield* held.hold(holdOf("decision", title));

          yield* held.answer({
            held: question.id,
            text: "Yes",
            from: "dashboard",
          });
          yield* settle;

          return question.id;
        });

      const first = yield* answerWithNobody("Which first?");
      const before = (yield* answers).length;
      const stoodIn = yield* coordinatorOf(general);

      yield* settle;
      yield* restartedServer;
      yield* sessions.end({ session: stoodIn.id });

      const second = yield* answerWithNobody("Which next?");
      const asked = yield* coordinatorOf(upkeep);

      yield* settle;
      yield* restartedServer;

      return {
        before,
        first,
        second,
        stoodIn,
        asked,
        sent: yield* answers,
      };
    }),
  );

  expect(result.before).toBe(0);
  expect(result.sent).toMatchObject([
    {
      session: result.stoodIn.id,
      message: `Answered "Which first?" for upkeep (${result.first}): Yes`,
    },
    {
      session: result.asked.id,
      message: `Answered "Which next?" (${result.second}): Yes`,
    },
  ]);
  expect(result.sent).toHaveLength(2);
});

test("an answer for a session that ended is kept with who asked, for its coordinator, its successor once retired, or General", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const held = yield* Held.Service;
      const sessions = yield* Service;
      const coordinators = yield* Coordinators.Service;

      const answers = fixture.delivered.pipe(
        Effect.map((sent) =>
          sent.filter((each) => each.message.includes('Answered "')),
        ),
      );

      const answer = (
        kind: "decision" | "review",
        title: string,
        fields: Partial<NewHeld>,
      ) =>
        Effect.gen(function* () {
          const question = yield* held.hold(holdOf(kind, title, fields));

          yield* held.answer({
            held: question.id,
            text: "Yes",
            from: "dashboard",
          });
          yield* settle;

          return question.id;
        });

      const asker = yield* coordinatorOf(upkeep);
      const stoodIn = yield* coordinatorOf(general);
      const about = { session: asker.id };

      yield* sessions.end({ session: asker.id });

      const decision = yield* answer("decision", "Which first?", { about });
      const review = yield* answer("review", "Read this?", { about });

      yield* sessions.end({ session: stoodIn.id });

      const alone = yield* answer("decision", "Which next?", { about });
      const before = (yield* answers).length;

      yield* restartedServer;

      const back = yield* coordinatorOf(upkeep);

      yield* settle;
      yield* restartedServer;

      const retired = yield* answer("decision", "Which last?", {
        coordinator: kestrel,
      });

      yield* coordinators.retire({ coordinator: kestrel, successor: upkeep });
      yield* settle;

      return {
        asker,
        stoodIn,
        back,
        decision,
        review,
        alone,
        retired,
        before,
        sent: yield* answers,
      };
    }),
  );

  const from = `From ${result.asker.title}, which ended: `;

  expect(result.before).toBe(2);
  expect(result.sent).toMatchObject([
    {
      session: result.stoodIn.id,
      message: `${from}Answered "Which first?" for upkeep (${result.decision}): Yes`,
    },
    {
      session: result.stoodIn.id,
      message: `${from}Answered "Read this?" for upkeep (${result.review}): Yes`,
    },
    {
      session: result.back.id,
      message: `${from}Answered "Which next?" (${result.alone}): Yes`,
    },
    {
      session: result.back.id,
      message: `Answered "Which last?" for kestrel (${result.retired}): Yes`,
    },
  ]);
  expect(result.sent).toHaveLength(4);
});

const answerBuilderReview = (choice: string) =>
  run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const held = yield* Held.Service;
      const sessions = yield* Service;
      const builder = yield* begin({ title: "Builder" });
      const repo = RepoSlug.make("timmo001/upkeep");

      const item = yield* held.hold({
        kind: "review",
        coordinator: upkeep,
        title: "A change",
        summary: "",
        choices: [
          { id: "approve", label: "Approve" },
          { id: "revise-resume", label: "Request changes" },
          { id: "revise-fresh", label: "Start fresh" },
          { id: "drop", label: "Drop" },
        ],
        about: { repo },
        detail: {
          repo,
          branch: "main",
          base: "a".repeat(40),
          commits: [],
          patch: "",
          session: builder.id,
        },
      });

      yield* held.answer({ held: item.id, choice, from: "dashboard" });
      yield* settle;

      return {
        row: yield* sessions.get({ session: builder.id }),
        delivered: yield* fixture.delivered,
      };
    }),
  );

test("a review with a change ends its builder on Drop and Start fresh, but not on Approve or Request changes, and never tells it", async () => {
  for (const choice of ["drop", "revise-fresh"]) {
    const result = await answerBuilderReview(choice);

    expect(result.row.state, choice).toBe("ended");
    expect(result.delivered, choice).toEqual([]);
  }

  // An Approve that fails is held again and may be resumed; the sweep ends the builder once it lands
  for (const choice of ["approve", "revise-resume"]) {
    const kept = await answerBuilderReview(choice);

    expect(kept.row.state, choice).not.toBe("ended");
    expect(kept.delivered, choice).toEqual([]);
  }
});

test("list filters, search finds by title and why for one coordinator, and changes carries every write", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const mine = yield* newWork(upkeep);

      const changes = yield* Effect.forkChild(
        Stream.runCollect(Stream.take(sessions.changes(), 3)),
      );

      yield* settle;

      const first = yield* begin({ title: "Flaky tests", work: mine.id });

      const second = yield* begin({
        title: "Docs",
        why: "Write the flaky guide",
      });

      yield* sessions.observe({
        session: first.id,
        state: "idle",
        title: "Stable tests",
      });

      return {
        first,
        second,
        changed: yield* Fiber.join(changes),
        byCoordinator: yield* sessions.list({ coordinator: upkeep }),
        byWork: yield* sessions.list({ work: mine.id }),
        none: yield* sessions.list({ states: [] }),
        ended: yield* sessions.list({ states: ["ended"] }),
        flagged: yield* sessions.list({ flagged: true }),
        hits: yield* sessions.search({ text: "flaky", limit: 10 }),
        renamed: yield* sessions.search({ text: "stable", limit: 10 }),
        mineOnly: yield* sessions.search({
          text: "flaky",
          coordinator: upkeep,
          limit: 10,
        }),
        one: yield* sessions.search({ text: "flaky", limit: 0 }),
      };
    }),
  );

  expect(
    [...result.changed].map((session) => [session.id, session.state]),
  ).toEqual([
    [result.first.id, "running"],
    [result.second.id, "running"],
    [result.first.id, "idle"],
  ]);
  expect(result.byCoordinator.map((session) => session.id)).toEqual([
    result.first.id,
  ]);
  expect(result.byWork.map((session) => session.id)).toEqual([result.first.id]);
  expect(result.none).toEqual([]);
  expect(result.ended).toEqual([]);
  expect(result.flagged.map((session) => session.id)).toEqual([
    result.second.id,
  ]);
  expect(result.hits.map((session) => session.id).toSorted()).toEqual(
    [result.first.id, result.second.id].toSorted(),
  );
  expect(result.renamed.map((session) => session.id)).toEqual([
    result.first.id,
  ]);
  expect(result.mineOnly.map((session) => session.id)).toEqual([
    result.first.id,
  ]);
  expect(result.one).toHaveLength(1);
});

test("a list's since keeps those still going and those ended at it or later", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const over = yield* begin({ title: "Over" });
      const going = yield* begin({ title: "Going" });

      yield* sessions.observe({ session: over.id, state: "ended" });

      const at = (yield* sessions.get({ session: over.id })).endedAt;

      if (at === undefined) return yield* Effect.die("not ended");

      return {
        over,
        going,
        atEnd: yield* sessions.list({ since: at }),
        after: yield* sessions.list({
          since: DateTime.add(at, { milliseconds: 1 }),
        }),
      };
    }),
  );

  expect(result.atEnd.map((session) => session.id).toSorted()).toEqual(
    [result.over.id, result.going.id].toSorted(),
  );
  expect(result.after.map((session) => session.id)).toEqual([result.going.id]);
});

const reviewOf = (session: SessionId, title: string) =>
  Held.Service.use((held) =>
    held.hold({
      kind: "review",
      coordinator: upkeep,
      title,
      summary: title,
      choices: [
        { id: "approve", label: "Approve & push" },
        { id: "revise-resume", label: "Request changes: resume the builder" },
        { id: "drop", label: "Drop" },
      ],
      about: { session },
      detail: {
        repo: RepoSlug.make("acme/thing"),
        branch: "main",
        base: "a".repeat(40),
        commits: [{ sha: "b".repeat(40), subject: title }],
        patch: "diff --git a/a.txt b/a.txt\n",
      },
    }),
  );

test("a finished run's sessions end when it finishes, and the idle ones the sweep catches, unless it is held for, being resumed, being settled, or isn't a run's", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const held = yield* Held.Service;
      const runs = yield* Runs.Service;
      const log = yield* Log.Service;
      const queued = yield* queuedRun;
      const own = yield* coordinatorOf(upkeep);

      const forRun = (title: string) =>
        begin({ run: queued.id, title }).pipe(
          Effect.tap((session) =>
            sessions.observe({ session: session.id, state: "idle" }),
          ),
        );

      yield* forRun("Plain");

      const asking = yield* forRun("Asking");
      const resume = yield* forRun("Resume");
      const landing = yield* forRun("Settle");
      const working = yield* forRun("Working");

      const workOwned = yield* begin({
        work: (yield* newWork(upkeep)).id,
        title: "Work-owned",
      });

      yield* sessions.observe({ session: workOwned.id, state: "idle" });
      yield* sessions.observe({ session: own.id, state: "idle" });
      yield* sessions.observe({ session: working.id, state: "running" });

      const question = yield* held.hold({
        kind: "decision",
        coordinator: upkeep,
        title: "Which way?",
        summary: "Two ways",
        choices: [{ id: "a", label: "A" }],
        about: { session: asking.id },
      });

      const resumeReview = yield* reviewOf(resume.id, "Resume review");
      const settleReview = yield* reviewOf(landing.id, "Settle review");

      const ended = Effect.map(sessions.list({ states: ["ended"] }), (all) =>
        all.map((session) => session.title).toSorted(),
      );

      const later = (after: Duration.Input) =>
        TestClock.adjust(after).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
            }),
          ),
        );

      yield* later("1 minute");

      // There's no review-settle automation yet, so nothing is queued to settle this one (Runs logs that)
      yield* held.answer({
        held: resumeReview.id,
        choice: "revise-resume",
        from: "dashboard",
      });

      yield* later("9 minutes");

      // Started after the others, still before the run goes
      const late = yield* forRun("Late");

      yield* later("2 minutes");

      // The sweep has been round more than once with the run still there
      yield* later("4 minutes");

      const whileRunning = yield* ended;

      yield* runs.cancel({ run: queued.id });
      yield* later("1 minute");

      const afterFinish = yield* ended;

      yield* later("15 minutes");

      const afterGrace = yield* ended;

      yield* held.answer({ held: question.id, choice: "a", from: "dashboard" });
      yield* later("1 minute");

      const afterAnswer = yield* ended;

      // The resume note went to the builder, and its turn is over again
      yield* sessions.observe({ session: resume.id, state: "running" });
      yield* sessions.observe({ session: resume.id, state: "idle" });

      yield* RunsFixture.use((fixture) =>
        fixture.put(definitionOf({ id: "review-settle" })),
      );

      yield* held.answer({
        held: settleReview.id,
        choice: "revise-resume",
        from: "dashboard",
      });
      yield* later("1 minute");

      const settling = yield* runs.list({
        automation: AutomationId.make("review-settle"),
      });

      // Its note went to the builder and the turn is over, but the run that resumed it is still going
      yield* sessions.observe({ session: landing.id, state: "running" });
      yield* sessions.observe({ session: landing.id, state: "idle" });
      yield* later("16 minutes");

      const whileSettling = yield* ended;

      for (const pending of settling) yield* runs.cancel({ run: pending.id });

      yield* later("1 minute");

      const entries = (yield* log.read({ kinds: ["session"], limit: 100 }))
        .entries;

      return {
        late,
        whileRunning,
        afterFinish,
        afterGrace,
        afterAnswer,
        settling: settling.length,
        whileSettling,
        afterSettling: yield* ended,
        reasons: entries
          .map((entry) => entry.text)
          .filter((text) => text.startsWith("Ending ")),
        coordinator: (yield* sessions.get({ session: own.id })).state,
        workOwned: (yield* sessions.get({ session: workOwned.id })).state,
        working: (yield* sessions.get({ session: working.id })).state,
      };
    }),
  );

  // The run was still there, so even the oldest idle session stayed through the sweeps
  expect(result.whileRunning).toEqual([]);
  // Its finish ended its sessions at once, whatever state they were in; the one being asked about, resumed or settled, the work-owned one and the coordinator's stay
  expect(result.afterFinish).toEqual(["Late", "Plain", "Working"]);
  expect(result.afterGrace).toEqual(["Late", "Plain", "Working"]);
  expect(result.afterAnswer).toEqual(["Asking", "Late", "Plain", "Working"]);
  expect(result.settling).toBe(1);
  expect(result.whileSettling).toEqual([
    "Asking",
    "Late",
    "Plain",
    "Resume",
    "Working",
  ]);
  expect(result.afterSettling).toEqual([
    "Asking",
    "Late",
    "Plain",
    "Resume",
    "Settle",
    "Working",
  ]);
  expect(result.reasons).toHaveLength(6);
  expect(result.coordinator).toBe("idle");
  expect(result.workOwned).toBe("idle");
  expect(result.working).toBe("ended");
});

test("a review-settle run started by hand keeps the builder it settles for", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const held = yield* Held.Service;
      const runs = yield* Runs.Service;
      const queued = yield* queuedRun;

      const builder = yield* begin({ run: queued.id, title: "Builder" });
      const review = yield* reviewOf(builder.id, "Builder review");

      const later = (after: Duration.Input) =>
        TestClock.adjust(after).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
            }),
          ),
        );

      const ended = Effect.map(sessions.list({ states: ["ended"] }), (all) =>
        all.map((session) => session.title),
      );

      yield* sessions.observe({ session: builder.id, state: "idle" });

      // No review-settle automation yet, so the answer queues nothing
      yield* held.answer({
        held: review.id,
        choice: "revise-resume",
        from: "dashboard",
      });

      yield* sessions.observe({ session: builder.id, state: "running" });
      yield* sessions.observe({ session: builder.id, state: "idle" });

      yield* RunsFixture.use((fixture) =>
        fixture.put(definitionOf({ id: "review-settle" })),
      );

      const settling = yield* runs.queue({
        automation: AutomationId.make("review-settle"),
        fired: Fired.cases.ByHand.make({
          by: "cli",
          bindings: { payload: { held: review.id } },
        }),
      });

      yield* runs.cancel({ run: queued.id });
      yield* later("16 minutes");

      const whileSettling = yield* ended;

      if (settling.run === undefined)
        return yield* Effect.die("the settle run wasn't queued");

      yield* runs.cancel({ run: settling.run.id });
      yield* later("1 minute");

      return { whileSettling, afterSettling: yield* ended };
    }),
  );

  expect(result.whileSettling).toEqual([]);
  expect(result.afterSettling).toEqual(["Builder"]);
});

const opus = "claude-agent/opus#high";
const copilot = "github-copilot/claude-opus-5.5#high";
const sonnet = "claude-agent/sonnet#high";
const gemini = "github-copilot/gemini-4-neon#high";

/** Gives builders this list and the stand-in worker these model windows. */
const listed = (
  models: ReadonlyArray<string>,
  windows: Record<string, number> = {},
  role: "builder" | "coordinator" = "builder",
) =>
  Effect.gen(function* () {
    const infra = yield* Infra.Service;
    const fixture = yield* Fixture;
    const seed = Schema.encodeSync(Profiles)(yield* infra.profiles());

    yield* infra.setProfiles(
      Schema.decodeUnknownSync(Profiles)({
        ...seed,
        roles: { ...seed.roles, [role]: models },
      }),
    );
    yield* Ref.set(
      fixture.modelList,
      Object.entries(windows).map(([key, context]) => {
        const [providerID = "", id = ""] = key.split("/");

        return {
          providerID,
          providerName: providerID,
          id,
          name: id,
          variants: [],
          favorite: false,
          recent: false,
          preferredVariant: null,
          limit: { context },
        };
      }),
    );
  });

const failedWith = (
  session: SessionId,
  fields: {
    type: string;
    message: string;
    status?: number;
    retryAfterMs?: number;
  },
) => Service.use((sessions) => sessions.failed({ session, ...fields }));

const logged = Effect.gen(function* () {
  const log = yield* Log.Service;

  return (yield* log.read({
    kinds: ["session", "system"],
    limit: 100,
  })).entries.map((entry) => entry.text);
});

const blocked = {
  type: "provider.content-filter",
  message: "Cyber safeguards flagged this message",
};

const notLoggedIn = {
  type: "provider.unknown",
  message:
    "Claude Code is not logged in. Run `claude auth login` in a terminal.",
};

const openCards = Effect.flatMap(Held.Service, (held) =>
  held.list({ kinds: ["failure"], states: ["open"] }),
);

/** Runs against another instance of Sessions over the same store, as after a restart. */
const afterRestart = <A, E>(body: Effect.Effect<A, E, Service>) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<Services>();

    return yield* Effect.scoped(
      Layer.build(Layer.fresh(layerSql)).pipe(
        Effect.provideContext(context),
        Effect.flatMap((fresh) => body.pipe(Effect.provide(fresh))),
      ),
    );
  });

test("a model not signed in moves to another provider at once, only on that computer, over a server restart, until it answers there or OpenCode restarts", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const held = yield* Held.Service;

      yield* fixture.connect("beta");
      yield* fixture.runsOpenCode("alpha", "a/1");
      yield* listed([opus, sonnet, copilot]);

      const work = (yield* newWork(upkeep)).id;
      const worker = yield* begin({ work, machine: alpha });

      yield* failedWith(worker.id, notLoggedIn);

      const moved = yield* sessions.get({ session: worker.id });
      const told = (yield* fixture.delivered).map((each) => each.message);
      const there = yield* begin({ title: "There", machine: alpha });
      const elsewhere = yield* begin({ title: "Elsewhere", machine: beta });
      const [card] = yield* openCards;

      const restarted = yield* afterRestart(
        begin({ title: "Restarted", machine: alpha }),
      );

      if (card !== undefined)
        yield* held.withdraw({ held: card.id, by: "him" });
      yield* TestClock.adjust("5 hours");
      yield* fixture.connect("alpha");
      yield* fixture.runsOpenCode("alpha", "a/1");

      const later = yield* begin({ title: "Later", machine: alpha });

      yield* failedWith(later.id, notLoggedIn);

      const afterDismiss = yield* openCards;

      yield* fixture.runsOpenCode("alpha", "a/2");

      const reopened = yield* begin({ title: "Reopened", machine: alpha });

      yield* failedWith(reopened.id, notLoggedIn);
      yield* TestClock.adjust("1 second");
      yield* Ref.set(fixture.transcript, [
        {
          id: "m",
          role: "assistant",
          text: "Done",
          model: "claude-agent/opus",
          at: yield* DateTime.now,
        },
      ]);
      yield* sessions.observe({ session: reopened.id, state: "idle" });

      return {
        moved,
        told,
        there,
        elsewhere,
        card,
        restarted,
        later,
        afterDismiss,
        reopened,
        worked: yield* begin({ title: "Worked", machine: alpha }),
        log: yield* logged,
      };
    }),
  );

  expect<string>(result.moved.profile).toBe(copilot);
  expect(result.moved.moved).toMatchObject({ signedOut: true });
  // Back after the few hours, not the hour a limit with no reset waits
  const { at, backAt } = result.moved.moved ?? {};

  expect(
    at !== undefined &&
      backAt !== undefined &&
      DateTime.toEpochMillis(backAt) - DateTime.toEpochMillis(at),
  ).toBe(4 * 60 * 60 * 1000);
  expect(result.told).toHaveLength(1);
  expect(result.told[0]).toContain(`You're now on ${copilot}`);
  expect<string>(result.there.profile).toBe(copilot);
  expect<string>(result.elsewhere.profile).toBe(opus);
  expect<string>(result.restarted.profile).toBe(copilot);
  expect(result.card).toMatchObject({
    title: "Claude isn't signed in on alpha",
    urgent: false,
    choices: [],
  });
  expect(result.card?.summary).toContain("claude auth login");
  expect<string>(result.later.profile).toBe(opus);
  expect(result.afterDismiss).toHaveLength(0);
  expect<string>(result.reopened.profile).toBe(opus);
  expect<string>(result.worked.profile).toBe(opus);
  expect(result.log.join("\n")).toContain("not signed in there");
});

// What OpenCode 2.7.0 says of a model it doesn't serve, no sign-in included
const noRoute = {
  type: "provider.no-route",
  message: "Model unavailable: claude-agent/opus",
};

test("with none of a provider's models served it's signed out, and with others of it served only that model is passed over", async () => {
  const failing = (served: Record<string, number>) =>
    run(
      Effect.gen(function* () {
        yield* ready;

        const sessions = yield* Service;

        yield* listed([opus, copilot], served);

        const work = (yield* newWork(upkeep)).id;
        const worker = yield* begin({ work });

        yield* failedWith(worker.id, noRoute);

        return {
          moved: yield* sessions.get({ session: worker.id }),
          next: yield* begin({ title: "Next" }),
          cards: yield* openCards,
        };
      }),
    );

  const none = await failing({ "github-copilot/claude-opus-5.5": 200_000 });

  expect<string>(none.moved.profile).toBe(copilot);
  expect(none.moved.moved).toMatchObject({ signedOut: true });
  expect<string>(none.next.profile).toBe(copilot);
  expect(none.cards).toMatchObject([
    { title: "Claude isn't signed in on alpha" },
  ]);

  const others = await failing({
    "claude-agent/sonnet": 200_000,
    "github-copilot/claude-opus-5.5": 200_000,
  });

  expect<string>(others.moved.profile).toBe(copilot);
  expect(others.moved.moved).toMatchObject({ reason: "provider" });
  expect(others.moved.moved).not.toHaveProperty("signedOut");
  expect<string>(others.next.profile).toBe(opus);
  expect(others.cards).toHaveLength(0);
});

test("a new session's turn that fails before its start has stored it still moves", async () => {
  const result = await run(
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* ready;
        const sessions = yield* Service;

        // As the worker says it, through the server's handler
        const worker = yield* RpcTest.makeClient(SessionsRpcs, {
          flatten: true,
        }).pipe(
          Effect.provide(sessionsHandlers),
          Effect.provideService(CurrentCaller, {
            token: "tok",
            scope: "worker",
            machine: alpha,
          }),
        );

        yield* listed([opus, copilot], {
          "github-copilot/claude-opus-5.5": 200_000,
        });
        yield* Ref.set(
          fixture.startGate,
          worker("sessions.failed", {
            session: SessionId.make("ses_w1_alpha"),
            ...noRoute,
          }).pipe(Effect.ignore),
        );

        const work = (yield* newWork(upkeep)).id;
        const early = yield* begin({ work });

        yield* TestClock.adjust("2 seconds");
        yield* settle;

        return yield* sessions.get({ session: early.id });
      }),
    ),
  );

  expect<string>(result.profile).toBe(copilot);
});

test("a session moved off a signed-out provider goes back at its next turn's end once OpenCode restarts or the provider answers there", async () => {
  const back = (cleared: "restarted" | "answered") =>
    run(
      Effect.gen(function* () {
        const fixture = yield* ready;
        const sessions = yield* Service;

        yield* fixture.runsOpenCode("alpha", "a/1");
        yield* listed([opus, copilot]);

        // Already on Claude when it's found signed out
        const other = yield* begin({ title: "Other" });
        const work = (yield* newWork(upkeep)).id;
        const worker = yield* begin({ work });

        yield* failedWith(worker.id, notLoggedIn);

        const turn = Effect.fnUntraced(function* (
          session: SessionId,
          model: string,
        ) {
          yield* TestClock.adjust("1 minute");
          yield* Ref.set(fixture.transcript, [
            {
              id: "m",
              role: "assistant" as const,
              text: "Done",
              model,
              at: yield* DateTime.now,
            },
          ]);
          yield* sessions.observe({ session, state: "running" });
          yield* sessions.observe({ session, state: "idle" });

          return (yield* sessions.get({ session: worker.id })).profile;
        });

        const still = yield* turn(worker.id, "github-copilot/claude-opus-5.5");

        if (cleared === "restarted")
          yield* fixture.runsOpenCode("alpha", "a/2");
        else yield* turn(other.id, "claude-agent/opus");

        return {
          still,
          after: yield* turn(worker.id, "github-copilot/claude-opus-5.5"),
        };
      }),
    );

  for (const cleared of ["restarted", "answered"] as const) {
    const result = await back(cleared);

    expect<string>(result.still).toBe(copilot);
    expect<string>(result.after).toBe(opus);
  }
});

test("a card for a provider that answers again is withdrawn, and with nothing on the list signed in the session stops with the provider's words", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;

      const own = yield* coordinatorOf(upkeep);

      yield* sessions.observe({ session: own.id, state: "idle" });
      yield* listed([opus, sonnet]);

      const work = (yield* newWork(upkeep)).id;
      const worker = yield* begin({ work });

      yield* failedWith(worker.id, notLoggedIn);

      const stopped = yield* sessions.get({ session: worker.id });
      const carded = yield* openCards;
      const refused = yield* Effect.flip(begin({ title: "Next" }));

      const woken = (yield* fixture.delivered).filter(
        (each) => each.session === own.id,
      );

      yield* TestClock.adjust("1 second");
      yield* Ref.set(fixture.transcript, [
        {
          id: "m",
          role: "assistant",
          text: "Done",
          model: "claude-agent/opus",
          at: yield* DateTime.now,
        },
      ]);
      yield* sessions.observe({ session: worker.id, state: "idle" });

      return {
        stopped,
        carded,
        refused,
        woken,
        after: yield* openCards,
      };
    }),
  );

  expect(result.stopped.stopped?.message).toBe(notLoggedIn.message);
  expect(result.refused._tag).toBe("NoRunner");
  expect(result.woken).toHaveLength(1);
  expect(result.woken[0]?.message).toContain("Claude Code is not logged in");
  expect(result.carded).toHaveLength(1);
  expect(result.after).toHaveLength(0);
});

test("a blocked reply moves to the next model at once with no cooldown, and with nothing left the coordinator is woken with the provider's words", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;

      const own = yield* coordinatorOf(upkeep);

      yield* sessions.observe({ session: own.id, state: "idle" });
      yield* listed([opus, copilot]);

      const work = (yield* newWork(upkeep)).id;
      const worker = yield* begin({ work });

      yield* failedWith(worker.id, blocked);

      const moved = yield* sessions.get({ session: worker.id });
      const told = (yield* fixture.delivered).map((each) => each.message);
      const next = yield* begin({ title: "Next" });

      yield* failedWith(worker.id, blocked);

      return {
        moved,
        told,
        next,
        stopped: yield* sessions.get({ session: worker.id }),
        woken: (yield* fixture.delivered).filter(
          (each) => each.session === own.id,
        ),
        log: yield* logged,
      };
    }),
  );

  expect<string>(result.moved.profile).toBe(copilot);
  expect(result.moved.moved).toMatchObject({ blocked: true });
  expect(result.moved.stopped).toBeUndefined();
  expect(result.told).toHaveLength(1);
  expect(result.told[0]).toContain("was blocked by");
  expect(result.told[0]).not.toContain(blocked.message);
  expect<string>(result.next.profile).toBe(opus);
  expect(result.log.join("\n")).toContain("blocked by the provider");
  expect(result.stopped.stopped).toMatchObject({ blocked: true });
  expect(result.woken.at(-1)?.message).toContain(blocked.message);
});

test("a coordinator's own failed turn is held for the user once and taken back when a turn finishes, and a stopped turn stays quiet", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const held = yield* Held.Service;

      yield* listed([opus], {}, "coordinator");

      const own = yield* coordinatorOf(upkeep);
      const open = held.list({ kinds: ["failure"], states: ["open"] });

      const turn = (error?: typeof blocked) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("1 second");
          yield* Ref.set(fixture.transcript, [
            {
              id: "m",
              role: "assistant",
              text: "",
              ...(error !== undefined && { error }),
              at: yield* DateTime.now,
            },
          ]);
          yield* sessions.observe({ session: own.id, state: "running" });
          yield* sessions.observe({ session: own.id, state: "idle" });
        });

      yield* failedWith(own.id, {
        type: "aborted",
        message: "Step interrupted",
      });

      const quiet = yield* open;

      yield* turn(blocked);
      yield* failedWith(own.id, blocked);
      yield* turn(blocked);
      yield* failedWith(own.id, blocked);

      const stuck = yield* open;

      yield* turn();

      return {
        quiet,
        stuck,
        cleared: yield* open,
        after: yield* sessions.get({ session: own.id }),
      };
    }),
  );

  expect(result.quiet).toHaveLength(0);
  expect(result.stuck).toHaveLength(1);
  expect(result.stuck[0]?.summary).toContain(blocked.message);
  expect(result.cleared).toHaveLength(0);
  expect(result.after.stopped).toBeUndefined();
});

test("starting a stopped coordinator fresh takes its card back", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const held = yield* Held.Service;
      const coordinators = yield* Coordinators.Service;

      yield* listed([opus], {}, "coordinator");

      const own = yield* coordinatorOf(upkeep);
      const open = held.list({ kinds: ["failure"], states: ["open"] });

      yield* failedWith(own.id, blocked);

      const stuck = yield* open;

      yield* coordinators.freshSession({
        coordinator: upkeep,
        reason: "by-hand",
      });
      yield* settle;

      return {
        stuck,
        left: yield* open,
        old: yield* sessions.get({ session: own.id }),
      };
    }),
  );

  expect(result.stuck).toHaveLength(1);
  expect(result.left).toHaveLength(0);
  expect(result.old.stopped).toBeUndefined();
});

test("a model switch that hangs holds up only its own session, and is no pick once it goes through", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;

      yield* listed([opus, copilot], {
        "claude-agent/opus": 100_000,
        "github-copilot/claude-opus-5.5": 400_000,
      });

      const worker = yield* begin();
      const other = yield* begin({ title: "Other" });

      const idle = sessions.observe({
        session: worker.id,
        state: "idle",
        contextPct: 10,
      });

      yield* failedWith(worker.id, blocked);
      yield* idle;
      yield* TestClock.adjust("61 minutes");
      yield* Ref.set(fixture.switchGate, Effect.never);

      const waking = yield* Effect.forkChild(
        sessions.wake({ session: worker.id, reason: "ask", message: "mine" }),
      );

      yield* settle;

      // The clock stands still, so this isn't waiting out the limit
      yield* sessions.wake({
        session: other.id,
        reason: "ask",
        message: "elsewhere",
      });

      const stored = (yield* wakeRows).map((row) => row.session);
      const meanwhile = (yield* fixture.delivered).map((each) => each.message);

      yield* TestClock.adjust("15 seconds");
      yield* Fiber.join(waking);

      const after = (yield* fixture.delivered).map((each) => each.message);
      const held = yield* sessions.get({ session: worker.id });

      // The switch had gone through, so the next turn is on the model it asked for
      yield* Ref.set(fixture.switchGate, Effect.void);
      yield* Ref.set(fixture.transcript, [
        {
          id: "m",
          role: "assistant",
          text: "Done",
          parts: [],
          model: "claude-agent/opus",
          at: yield* DateTime.now,
        },
      ]);

      return {
        worker: worker.id,
        stored,
        meanwhile,
        after,
        held: held.profile,
        back: (yield* idle).profile,
        log: yield* logged,
      };
    }),
  );

  expect<ReadonlyArray<string>>(result.stored).toEqual([result.worker]);
  expect(result.meanwhile).toContain("elsewhere");
  expect(result.meanwhile).not.toContain("mine");
  expect(result.after).toContain("mine");
  expect<string>(result.held).toBe(copilot);
  expect<string>(result.back).toBe(opus);
  expect(result.log).toContain(`Back on ${opus}: Worker`);
});

test("a session moved down its list goes back an hour on, or at the limit's reset, between turns and only where it fits, and a hand-picked model stays", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;

      yield* listed([opus, copilot], {
        "claude-agent/opus": 100_000,
        "github-copilot/claude-opus-5.5": 400_000,
      });

      const worker = yield* begin();

      const at = (state: "idle" | "running", contextPct = 10) =>
        sessions.observe({ session: worker.id, state, contextPct });

      const after = (time: Duration.Input, contextPct?: number) =>
        TestClock.adjust(time).pipe(
          Effect.andThen(at("idle", contextPct)),
          Effect.map((session) => session.profile),
        );

      yield* failedWith(worker.id, blocked);

      const early = yield* after("59 minutes");

      yield* TestClock.adjust("2 minutes");

      const busy = yield* at("running");
      const back = yield* after("0 millis");

      // It fails there again, so it waits another hour
      yield* failedWith(worker.id, blocked);

      const again = yield* after("30 minutes");
      const hourOn = yield* after("31 minutes");

      yield* failedWith(worker.id, {
        type: "provider.quota",
        message: "You've hit your weekly limit",
        retryAfterMs: 5 * 3_600_000,
      });

      const limited = yield* after("4 hours");
      // 40% of the larger window is more than the smaller one holds
      const tooBig = yield* after("2 hours", 40);
      const fits = yield* after("61 minutes", 10);

      yield* failedWith(worker.id, blocked);
      yield* sessions.setModel({
        session: worker.id,
        model: {
          providerID: "github-copilot",
          id: "claude-opus-5.5",
          variant: "high",
        },
      });

      return {
        early,
        busy: busy.profile,
        back,
        again,
        hourOn,
        limited,
        tooBig,
        fits,
        picked: yield* after("3 hours"),
        log: yield* logged,
      };
    }),
  );

  expect<string>(result.early).toBe(copilot);
  expect<string>(result.busy).toBe(copilot);
  expect<string>(result.back).toBe(opus);
  expect<string>(result.again).toBe(copilot);
  expect<string>(result.hourOn).toBe(opus);
  expect<string>(result.limited).toBe(copilot);
  expect<string>(result.tooBig).toBe(copilot);
  expect<string>(result.fits).toBe(opus);
  expect<string>(result.picked).toBe(copilot);
  expect(result.log).toContain(`Back on ${opus}: Worker`);
});

test("a limit moves the session down its list now, cools the model down until it resets, and the next start skips it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;

      yield* listed([opus, copilot]);

      const worker = yield* begin();

      yield* failedWith(worker.id, {
        type: "provider.quota",
        message: "You've hit your weekly limit",
        retryAfterMs: 5 * 3_600_000,
      });

      const moved = yield* sessions.get({ session: worker.id });
      const next = yield* begin({ title: "Next" });

      yield* TestClock.adjust("6 hours");

      // The start that skipped the cooled model goes up to it too
      const up = yield* sessions.observe({ session: next.id, state: "idle" });
      const later = yield* begin({ title: "Later" });

      return {
        worker,
        up,
        moved,
        next,
        later,
        switches: yield* fixture.switches,
        told: (yield* fixture.delivered).map((each) => each.message),
        log: yield* logged,
      };
    }),
  );

  expect<string>(result.worker.profile).toBe(opus);
  expect<string>(result.up.profile).toBe(opus);
  expect<string>(result.moved.profile).toBe(copilot);
  expect(result.moved.position).toBe(1);
  expect(result.moved.moved).toMatchObject({
    from: opus,
    to: copilot,
    reason: "limit",
  });
  expect(result.moved.moved?.backAt).toBeDefined();
  expect(result.switches).toMatchObject([
    {
      session: result.worker.id,
      model: {
        providerID: "github-copilot",
        id: "claude-opus-5.5",
        variant: "high",
      },
    },
    { session: result.next.id, model: { id: "opus" } },
  ]);
  expect(result.told).toHaveLength(1);
  expect(result.told[0]).toContain(`You're now on ${copilot}`);
  expect(
    result.log.some((text) =>
      text.startsWith(
        `Moved Worker from ${opus} to ${copilot}: usage limit, back at `,
      ),
    ),
  ).toBe(true);
  expect<string>(result.next.profile).toBe(copilot);
  expect(result.next.position).toBe(1);
  expect<string>(result.later.profile).toBe(opus);
  expect(result.later.position).toBe(0);
});

test("too much context is compacted first, and when it fails again soon the session moves to a bigger window, never a smaller one", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;

      yield* listed([opus, gemini, copilot], {
        "claude-agent/opus": 200_000,
        "github-copilot/gemini-4-neon": 100_000,
        "github-copilot/claude-opus-5.5": 1_000_000,
      });

      const worker = yield* begin();

      const overflow = {
        type: "provider.invalid-request",
        message: "prompt is too long: 250000 tokens > 200000 maximum",
        status: 400,
      };

      yield* failedWith(worker.id, overflow);

      const compacted = yield* sessions.get({ session: worker.id });
      const compacts = (yield* fixture.compacts).length;

      yield* failedWith(worker.id, overflow);

      return {
        compacted,
        compacts,
        after: yield* sessions.get({ session: worker.id }),
      };
    }),
  );

  expect<string>(result.compacted.profile).toBe(opus);
  expect(result.compacts).toBe(1);
  expect<string>(result.after.profile).toBe(copilot);
  expect(result.after.moved).toMatchObject({ reason: "context" });
});

test("a provider error is tried once more on the same model and then moves down the list, and any other error changes nothing", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;

      yield* listed([opus, copilot]);

      const worker = yield* begin();

      const error = {
        type: "provider.transport",
        message: "Connection lost: ECONNRESET",
        status: 200,
      };

      yield* failedWith(worker.id, {
        type: "provider.invalid-request",
        message: "bad request",
        status: 400,
      });

      const ignored = yield* sessions.get({ session: worker.id });

      yield* failedWith(worker.id, error);

      const retried = yield* sessions.get({ session: worker.id });
      const told = (yield* fixture.delivered).length;

      yield* failedWith(worker.id, error);

      return {
        ignored,
        retried,
        told,
        moved: yield* sessions.get({ session: worker.id }),
      };
    }),
  );

  expect<string>(result.ignored.profile).toBe(opus);
  expect(result.ignored.moved).toBeUndefined();
  expect<string>(result.retried.profile).toBe(opus);
  expect(result.told).toBe(1);
  expect<string>(result.moved.profile).toBe(copilot);
  expect(result.moved.moved).toMatchObject({ reason: "provider" });
});

test("a limit with nothing left in the list leaves the session where it is and says why", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;

      yield* listed([opus]);

      const worker = yield* begin();

      yield* failedWith(worker.id, {
        type: "provider.rate-limit",
        message: "slow down",
      });

      return {
        row: yield* sessions.get({ session: worker.id }),
        log: yield* logged,
      };
    }),
  );

  expect<string>(result.row.profile).toBe(opus);
  expect(result.row.moved).toBeUndefined();
  expect(
    result.log.some((text) =>
      text.includes(
        "every model in its list is cooled down, not signed in there or too small",
      ),
    ),
  ).toBe(true);
});

test("a start that OpenCode refuses for a limit goes on to the next entry, and one too big for a window skips it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;

      yield* listed([opus, copilot, gemini], {
        "claude-agent/opus": 500,
        "github-copilot/claude-opus-5.5": 1_000_000,
        "github-copilot/gemini-4-neon": 1_000_000,
      });

      const small = yield* begin({ title: "Small", prompt: "go" });

      const big = yield* begin({ title: "Big", prompt: "x".repeat(2000) });

      yield* Ref.set(
        fixture.refusals,
        new Map([[copilot, "OpenCode refused (429): rate limit reached"]]),
      );

      const refused = yield* begin({
        title: "Refused",
        prompt: "x".repeat(2000),
      });

      return { small, big, refused, log: yield* logged };
    }),
  );

  expect<string>(result.small.profile).toBe(opus);
  expect<string>(result.big.profile).toBe(copilot);
  expect(result.big.position).toBe(1);
  expect<string>(result.refused.profile).toBe(gemini);
  expect(result.refused.position).toBe(2);
  expect(
    result.log.some((text) =>
      text.includes("hit a usage limit starting Refused"),
    ),
  ).toBe(true);
});

test("a machine that can't say what its models hold still starts a session, on the top of its list", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;

      yield* listed([opus, copilot]);
      yield* Ref.set(fixture.modelsDie, true);

      return yield* begin({ prompt: "x".repeat(2000) });
    }),
  );

  expect<string>(result.profile).toBe(opus);
  expect(result.position).toBe(0);
});

/** The session's newest message, as the transcript the stand-in worker reads; `ago` is how many ms before now it was said. */
const saying = (
  text: string,
  status?: string,
  ago = 0,
): Effect.Effect<void, never, Fixture> =>
  Effect.gen(function* () {
    const fixture = yield* Fixture;
    const now = yield* DateTime.now;
    const at = DateTime.makeUnsafe(DateTime.toEpochMillis(now) - ago);

    yield* Ref.set(fixture.transcript, [
      {
        id: "m",
        role: "assistant",
        text,
        parts:
          status === undefined
            ? []
            : [{ type: "tool", name: "shell", state: { status } }],
        at,
      },
    ]);
  });

const stateOf = (id: SessionId) =>
  Effect.map(
    Service.use((sessions) => sessions.get({ session: id })),
    (session) => session.state,
  );

test("work set done ends its idle worker sessions at once, a busy one when its turn ends, and never another work's or a coordinator's", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const work = yield* Work.Service;
      const log = yield* Log.Service;
      const own = yield* coordinatorOf(upkeep);

      const finished = yield* newWork(upkeep);
      const other = yield* newWork(upkeep);

      yield* work.update({
        work: finished.id,
        patch: { state: "in-progress" },
      });
      yield* work.update({ work: other.id, patch: { state: "in-progress" } });

      const idle = yield* begin({ work: finished.id, title: "Idle builder" });

      const quick = yield* begin({
        work: finished.id,
        role: "quick",
        title: "Quick",
      });

      const going = yield* begin({ work: finished.id, title: "Going" });
      const elsewhere = yield* begin({ work: other.id, title: "Elsewhere" });

      yield* saying("Fixed and pushed.");

      for (const session of [idle, quick, elsewhere])
        yield* sessions.observe({ session: session.id, state: "idle" });

      yield* sessions.observe({ session: going.id, state: "running" });
      yield* sessions.observe({ session: own.id, state: "idle" });

      const before = [yield* stateOf(idle.id), yield* stateOf(going.id)];

      yield* work.update({ work: finished.id, patch: { state: "done" } });
      yield* settle;

      const states = {
        idle: yield* stateOf(idle.id),
        quick: yield* stateOf(quick.id),
        going: yield* stateOf(going.id),
        elsewhere: yield* stateOf(elsewhere.id),
        coordinator: yield* stateOf(own.id),
      };

      // The running one finishes its turn: its coordinator hears of it, then it ends
      yield* sessions.observe({ session: going.id, state: "idle" });
      yield* settle;

      const entries = (yield* log.read({ kinds: ["session"], limit: 100 }))
        .entries;

      return {
        before,
        states,
        going: yield* stateOf(going.id),
        stops: yield* fixture.stops,
        ids: { idle: idle.id, quick: quick.id, going: going.id },
        heard: toSession(yield* fixture.delivered, own.id).map(
          (delivery) => delivery.message,
        ),
        reasons: entries
          .map((entry) => entry.text)
          .filter((text) => text.startsWith("Ending ")),
      };
    }),
  );

  expect(result.before).toEqual(["idle", "running"]);
  expect(result.states).toEqual({
    idle: "ended",
    quick: "ended",
    going: "running",
    elsewhere: "idle",
    coordinator: "idle",
  });
  expect(result.going).toBe("ended");
  expect(new Set(result.stops)).toEqual(
    new Set([result.ids.idle, result.ids.quick, result.ids.going]),
  );
  expect(
    result.heard.some((text) =>
      text.startsWith(`Going (${result.ids.going}) is idle`),
    ),
  ).toBe(true);
  expect(result.reasons.toSorted()).toEqual([
    "Ending builder Going: its work is done",
    "Ending builder Idle builder: its work is done",
    "Ending quick Quick: its work is done",
  ]);
});

test("a reviewer or researcher ends after the turn that reports, once its coordinator is told, and a builder, a question or a turn stopped partway keeps its session", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const own = yield* coordinatorOf(upkeep);
      const item = yield* newWork(upkeep);

      const on = (role: "reviewer" | "researcher" | "builder", title: string) =>
        begin({ work: item.id, role, title });

      const turn = (session: SessionId) =>
        sessions
          .observe({ session, state: "running" })
          .pipe(Effect.andThen(sessions.observe({ session, state: "idle" })));

      const reviewer = yield* on("reviewer", "Reviewer");
      const researcher = yield* on("researcher", "Researcher");
      const builder = yield* on("builder", "Builder");
      const asking = yield* on("reviewer", "Asking");
      const partway = yield* on("researcher", "Partway");

      yield* saying("Reviewed: the change is sound, no points to raise.");
      yield* turn(reviewer.id);
      yield* turn(researcher.id);
      yield* turn(builder.id);

      yield* saying("Which of the two branches should I review?");
      yield* turn(asking.id);

      yield* saying("", "completed");
      yield* turn(partway.id);

      const heard = toSession(yield* fixture.delivered, own.id).map(
        (delivery) => delivery.message,
      );

      return {
        heard,
        states: {
          reviewer: yield* stateOf(reviewer.id),
          researcher: yield* stateOf(researcher.id),
          builder: yield* stateOf(builder.id),
          asking: yield* stateOf(asking.id),
          partway: yield* stateOf(partway.id),
        },
        stops: yield* fixture.stops,
        ids: { reviewer: reviewer.id, researcher: researcher.id },
      };
    }),
  );

  expect(result.states).toEqual({
    reviewer: "ended",
    researcher: "ended",
    builder: "idle",
    asking: "idle",
    partway: "idle",
  });
  expect(new Set(result.stops)).toEqual(
    new Set([result.ids.reviewer, result.ids.researcher]),
  );
  // Its coordinator was told of the report before the session ended, once
  expect(
    result.heard.filter((text) =>
      text.startsWith(
        `Reviewer (${result.ids.reviewer}) is idle. Its turn ended with a report`,
      ),
    ),
  ).toHaveLength(1);
});

const note =
  "I've created the detached worktree at `a1dab474`, read the full diff (`6e5fc3da..a1dab474`) and surrounding dashboard/server code, and started `mise run build` through `one-check.sh` in the background. Waiting for the build to finish before running the Settings browser suite and browser checks. I will look at the dialog at three widths after that.";

const servedReport =
  "**Verdict:** the change is sound.\n\n- nothing to raise\n- the dev server is still up";

/** The transcript of a turn that ended with a background shell it started, newest first, with whatever came after. */
const withShellOut = (
  ...later: ReadonlyArray<readonly [role: "assistant" | "system", text: string]>
): Effect.Effect<void, never, Fixture> =>
  Effect.gen(function* () {
    const fixture = yield* Fixture;
    const at = yield* DateTime.now;
    const earlier = yield* Ref.get(fixture.transcript);

    yield* Ref.set(fixture.transcript, [
      ...later.map(([role, text], index) => ({
        id: `m${earlier.length + index}`,
        role,
        text,
        at,
      })),
      ...(earlier.length > 0
        ? earlier
        : [
            {
              id: "call",
              role: "assistant" as const,
              text: note,
              parts: [
                {
                  type: "tool",
                  name: "shell",
                  state: {
                    status: "completed",
                    metadata: { status: "running", shellID: "sh_1" },
                  },
                },
              ],
              at,
            },
          ]),
    ]);
  });

const buildResult = `<background-result kind="shell" id="sh_1" state="completed" command="bun run build > build.log 2>&1">\nbuilt\n</background-result>`;

test("a worker waiting on its own background shell, or whose turn is about to start on its result, isn't ended and wakes no one, until it reports or the wait is overdue", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const held = yield* Held.Service;
      const own = yield* coordinatorOf(upkeep);
      const item = yield* newWork(upkeep);

      const turn = (session: SessionId) =>
        sessions
          .observe({ session, state: "running" })
          .pipe(Effect.andThen(sessions.observe({ session, state: "idle" })));

      const pass = (time: "6 minutes" | "2 hours") =>
        Effect.gen(function* () {
          yield* TestClock.adjust(time);

          for (let step = 0; step < 200; step++) yield* Effect.yieldNow;
        });

      const heard = (title: string) =>
        Effect.map(fixture.delivered, (all) =>
          toSession(all, own.id)
            .map((delivery) => delivery.message)
            .filter((text) => text.includes(`${title} (`)),
        );

      const on = (role: "reviewer" | "builder", title: string) =>
        begin({ work: item.id, role, title });

      const reviewer = yield* on("reviewer", "Reviewer");

      yield* withShellOut();
      yield* turn(reviewer.id);
      yield* pass("6 minutes");
      yield* pass("6 minutes");

      yield* withShellOut(["system", buildResult]);
      yield* turn(reviewer.id);

      const waiting = {
        state: yield* stateOf(reviewer.id),
        heard: yield* heard("Reviewer"),
        held: yield* held.list({ states: ["open"], area: "all" }),
      };

      yield* withShellOut(["assistant", "Reviewed: the change is sound."]);
      yield* turn(reviewer.id);

      const reported = {
        state: yield* stateOf(reviewer.id),
        heard: yield* heard("Reviewer"),
      };

      // Its shell was lost in an OpenCode restart, so no result ever comes
      const lost = yield* on("reviewer", "Lost");

      yield* Ref.set(fixture.transcript, []);
      yield* withShellOut();
      yield* turn(lost.id);
      yield* pass("2 hours");

      // A report with something left running is heard at once, and only once
      const served = yield* on("reviewer", "Served");

      yield* Ref.set(fixture.transcript, []);
      yield* withShellOut(["assistant", servedReport]);
      yield* turn(served.id);
      yield* pass("6 minutes");

      const running = {
        state: yield* stateOf(served.id),
        heard: yield* heard("Served"),
      };

      // Its shell ends and no turn starts on the result
      yield* withShellOut(["system", buildResult]);
      yield* pass("6 minutes");

      const over = {
        state: yield* stateOf(served.id),
        heard: yield* heard("Served"),
      };

      // Its server never stops
      const left = yield* on("reviewer", "Left");

      yield* Ref.set(fixture.transcript, []);
      yield* withShellOut(["assistant", servedReport]);
      yield* turn(left.id);
      yield* pass("2 hours");

      // A background result came in and no turn started on it
      const unstarted = yield* on("builder", "Unstarted");

      yield* Ref.set(fixture.transcript, []);
      yield* withShellOut(["system", buildResult]);
      yield* turn(unstarted.id);
      const due = yield* heard("Unstarted");

      yield* pass("6 minutes");

      return {
        waiting,
        reported,
        lost: {
          state: yield* stateOf(lost.id),
          heard: yield* heard("Lost"),
        },
        running,
        over,
        left: {
          state: yield* stateOf(left.id),
          heard: yield* heard("Left"),
        },
        due,
        unstarted: yield* heard("Unstarted"),
      };
    }),
  );

  expect(result.waiting).toEqual({ state: "idle", heard: [], held: [] });
  expect(result.reported.state).toBe("ended");
  expect(result.reported.heard[0]).toContain("Its turn ended with a report");
  expect(result.lost.state).toBe("ended");
  expect(result.lost.heard[0]).toContain("Its turn ended with a report");
  expect(result.running.state).toBe("idle");
  expect(result.running.heard).toHaveLength(1);
  expect(result.running.heard[0]).toContain(
    "Its turn ended with a report. It still has background work running.",
  );
  expect(result.over).toEqual({
    state: "ended",
    heard: result.running.heard,
  });
  expect(result.left.state).toBe("ended");
  expect(result.left.heard).toHaveLength(1);
  expect(result.due).toEqual([]);
  expect(result.unstarted).toHaveLength(1);
  expect(result.unstarted[0]).toContain(
    "stopped partway, last doing reading a background result",
  );
  expect(result.unstarted[0]).not.toContain("<background-result");
});

const restartedWorker = (transcript: string) =>
  Effect.gen(function* () {
    const sessions = yield* Service;
    const work = yield* Work.Service;

    yield* ready;
    yield* coordinatorOf(upkeep);

    const open = yield* newWork(upkeep);
    const unstarted = yield* newWork(upkeep);

    yield* work.update({ work: open.id, patch: { state: "in-progress" } });

    const worker = yield* begin({ work: open.id, title: "Worker" });

    const notStarted = yield* begin({
      work: unstarted.id,
      title: "Not started",
    });

    yield* saying(transcript);

    for (const session of [worker, notStarted])
      yield* sessions.observe({ session: session.id, state: "idle" });

    return { sessions, worker };
  });

const carriedOn = (session: SessionId) =>
  Effect.map(
    Fixture.use((fixture) => fixture.delivered),
    (all) =>
      toSession(all, session).filter((delivery) =>
        delivery.message.startsWith("Continue:"),
      ),
  );

test("a worker on work in progress that has idled since a restart, with no report, is told once to carry on after 30 minutes, and flagged to its coordinator when it stops again without one", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { sessions, worker } = yield* restartedWorker(
        "Waiting for the CI run to finish.",
      );

      yield* minutes(29);

      const early = yield* carriedOn(worker.id);

      yield* minutes(2);

      const told = yield* carriedOn(worker.id);

      yield* minutes(20);

      const later = yield* carriedOn(worker.id);
      const beforeStop = yield* failures;

      // It carries on, and stops again with no report
      yield* sessions.observe({ session: worker.id, state: "running" });
      yield* sessions.observe({ session: worker.id, state: "idle" });

      const flagged = yield* failures;

      return {
        early: early.length,
        told: told.map((delivery) => delivery.message),
        later: later.length,
        beforeStop,
        flagged,
        carried: (yield* Fixture.use((fixture) => fixture.delivered)).filter(
          (delivery) => delivery.message.startsWith("Continue:"),
        ).length,
      };
    }),
  );

  expect(result.early).toBe(0);
  expect(result.told).toHaveLength(1);
  expect(result.told[0]).toContain("Continue:");
  // Only the worker on work in progress: the one on work not started wasn't told
  expect(result.carried).toBe(1);
  expect(result.later).toBe(1);
  expect(result.beforeStop).toEqual([]);
  expect(result.flagged).toEqual(["Worker keeps stopping without a report"]);
});

test("a worker whose last turn ended with a report isn't told to carry on after a restart", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { worker } = yield* restartedWorker(
        "All done: the change is pushed and the checks pass.",
      );

      yield* minutes(40);

      return (yield* carriedOn(worker.id)).length;
    }),
  );

  expect(result).toBe(0);
});

test("a worker that went idle after the restart window isn't told to carry on, while one idle since the restart is", async () => {
  const result = await run(
    Effect.gen(function* () {
      const { sessions, worker } = yield* restartedWorker(
        "Waiting for the CI run to finish.",
      );

      const open = yield* newWork(upkeep);

      yield* Work.Service.use((work) =>
        work.update({ work: open.id, patch: { state: "in-progress" } }),
      );

      yield* minutes(10);

      const late = yield* begin({ work: open.id, title: "Late" });

      yield* sessions.observe({ session: late.id, state: "idle" });
      yield* minutes(40);

      return {
        worker: (yield* carriedOn(worker.id)).length,
        late: (yield* carriedOn(late.id)).length,
      };
    }),
  );

  expect(result).toEqual({ worker: 1, late: 0 });
});

/** Another instance of Sessions over the same store, as a restart builds it: its startup sweep gets a few turns before it closes. */
const restartedServer = Effect.gen(function* () {
  const context = yield* Effect.context<Services>();

  yield* Effect.scoped(
    Effect.gen(function* () {
      yield* Layer.build(Layer.fresh(layerSql)).pipe(
        Effect.provideContext(context),
      );
      yield* settle;

      for (let turn = 0; turn < 300; turn++) yield* Effect.yieldNow;
    }),
  );
});

/** Puts sessions idle with no event, as they stood when a server went down. */
const idleSince = (
  ids: ReadonlyArray<SessionId>,
  run?: string,
  since = "1969-12-31T00:00:00.000Z",
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    for (const id of ids)
      yield* sql`UPDATE sessions SET state = 'idle', state_at = ${since},
        owner_run = COALESCE(${run ?? null}, owner_run) WHERE id = ${id}`;
  });

test("a restart's sweep ends the idle sessions of pruned runs, of finished work and of reported reviews, spares what's waited on, and the sweep's timer ends the next", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;

      const sessions = yield* Service;
      const held = yield* Held.Service;
      const work = yield* Work.Service;
      const log = yield* Log.Service;
      const queued = yield* queuedRun;
      const finished = yield* newWork(upkeep);
      const open = yield* newWork(upkeep);

      yield* work.update({ work: open.id, patch: { state: "in-progress" } });
      yield* work.update({ work: finished.id, patch: { state: "done" } });

      const forRun = (title: string) => begin({ run: queued.id, title });

      const orphan = yield* forRun("Orphan");
      const asked = yield* forRun("Asked");
      const stillRun = yield* forRun("Run still there");
      const onDone = yield* begin({ work: finished.id, title: "On done work" });

      const doneAsked = yield* begin({
        work: finished.id,
        title: "Done, asked",
      });

      const builder = yield* begin({ work: open.id, title: "Builder" });

      const unreachable = yield* begin({
        work: open.id,
        role: "reviewer",
        title: "Unreachable",
      });

      const unreachableNow = yield* begin({
        work: open.id,
        role: "reviewer",
        title: "Unreachable, just idle",
      });

      const reviewer = yield* begin({
        work: open.id,
        role: "reviewer",
        title: "Reviewer",
      });

      const researcher = yield* begin({
        work: open.id,
        role: "researcher",
        title: "Researcher",
      });

      const question = yield* begin({
        work: open.id,
        role: "reviewer",
        title: "Question",
      });

      const fresh = yield* begin({
        work: open.id,
        role: "reviewer",
        title: "Fresh",
      });

      const ended = Effect.map(sessions.list({ states: ["ended"] }), (all) =>
        all.map((session) => session.title).toSorted(),
      );

      for (const id of [asked.id, doneAsked.id])
        yield* held.hold({
          kind: "decision",
          coordinator: upkeep,
          title: "Which way?",
          summary: "Two ways",
          choices: [{ id: "a", label: "A" }],
          about: { session: id },
        });

      // No event: the first two stand idle after a run that was pruned, the rest as the server left them
      yield* idleSince([orphan.id, asked.id], "run_pruned");
      yield* idleSince([stillRun.id, onDone.id, doneAsked.id, builder.id]);

      yield* saying(
        "Reviewed: the change is sound, no points to raise.",
        undefined,
        30 * 60_000,
      );
      yield* idleSince([reviewer.id, researcher.id, builder.id]);

      yield* restartedServer;

      const afterFirst = yield* ended;

      // Reported a moment ago: its coordinator hears it first, so the sweep leaves it for now
      yield* saying("Reviewed: the change is sound, no points to raise.");
      yield* idleSince([fresh.id]);
      yield* restartedServer;

      const withFresh = yield* ended;

      // A review that asks something is kept, however old
      yield* saying(
        "Which of the two branches should I review?",
        undefined,
        30 * 60_000,
      );
      yield* idleSince([question.id]);
      yield* restartedServer;

      const withQuestion = yield* ended;

      // Once a pruned run's session goes idle after the sweep started, the next pass ends it
      const late = yield* forRun("Late orphan");

      yield* idleSince([late.id], "run_pruned");
      yield* TestClock.adjust("1 minute");

      for (let turn = 0; turn < 40; turn++) yield* Effect.yieldNow;

      const afterTimer = yield* ended;

      // A reviewer's worker that can't be reached: it ends once idle for an hour, and not before
      yield* fixture.disconnect("alpha");
      yield* idleSince([unreachable.id]);
      yield* idleSince(
        [unreachableNow.id],
        undefined,
        DateTime.formatIso(yield* DateTime.now),
      );
      yield* TestClock.adjust("1 minute");

      for (let turn = 0; turn < 40; turn++) yield* Effect.yieldNow;

      const entries = (yield* log.read({ kinds: ["session"], limit: 200 }))
        .entries;

      return {
        afterFirst,
        withFresh,
        withQuestion,
        afterTimer,
        afterUnreachable: yield* ended,
        reasons: entries
          .map((entry) => entry.text)
          .filter((text) => text.startsWith("Ending "))
          .toSorted(),
      };
    }),
  );

  expect(result.afterFirst).toEqual([
    "On done work",
    "Orphan",
    "Researcher",
    "Reviewer",
  ]);
  expect(result.withFresh).toEqual(result.afterFirst);
  expect(result.withQuestion).toEqual(result.afterFirst);
  expect(result.afterTimer).toEqual(
    [...result.afterFirst, "Late orphan"].toSorted(),
  );
  expect(result.afterUnreachable).toEqual(
    [...result.afterTimer, "Unreachable"].toSorted(),
  );
  expect(result.reasons).toEqual([
    "Ending builder Late orphan: its run run_pruned is gone and nothing is waiting on it",
    "Ending builder On done work: its work is done",
    "Ending builder Orphan: its run run_pruned is gone and nothing is waiting on it",
    "Ending researcher Researcher: its report is in",
    "Ending reviewer Reviewer: its report is in",
    "Ending reviewer Unreachable: its worker can't be reached and it has been idle for an hour",
  ]);
});

/** A subagent running under the session, as OpenCode makes one (not a worker a coordinator started). */
const subagentUnder = (parent: SessionId) =>
  Effect.gen(function* () {
    const sessions = yield* Service;
    const sql = yield* SqlClient.SqlClient;
    const sub = yield* begin({ parent, title: "Subagent" });

    yield* sql`DELETE FROM session_starts WHERE session = ${sub.id}`;
    yield* sessions.observe({ session: sub.id, state: "running" });

    return sub;
  });

const endedTitles = Effect.map(
  Service.use((sessions) => sessions.list({ states: ["ended"] })),
  (all) => all.map((session) => session.title).toSorted(),
);

const endings = Effect.map(
  Log.Service.use((log) => log.read({ kinds: ["session"], limit: 200 })),
  (read) =>
    read.entries
      .map((entry) => entry.text)
      .filter((text) => text.startsWith("Ending "))
      .toSorted(),
);

const report = "Reviewed: the change is sound, no points to raise.";

test("no auto-end drops a wake stored for a session: it stays until the wake is delivered, then ends", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;

      yield* fixture.connect("beta");

      const sessions = yield* Service;
      const work = yield* Work.Service;
      const queued = yield* queuedRun;
      const finished = yield* newWork(upkeep);
      const open = yield* newWork(upkeep);

      yield* coordinatorOf(upkeep);
      yield* work.update({ work: open.id, patch: { state: "in-progress" } });

      const onDone = yield* begin({
        work: finished.id,
        title: "On done work",
        machine: beta,
      });

      const orphan = yield* begin({
        run: queued.id,
        title: "Orphan",
        machine: beta,
      });

      const unreachable = yield* begin({
        work: open.id,
        role: "reviewer",
        title: "Unreachable",
        machine: beta,
      });

      yield* sessions.observe({ session: onDone.id, state: "idle" });
      yield* idleSince([orphan.id], "run_pruned");
      yield* idleSince([unreachable.id]);
      yield* saying(report, undefined, 30 * 60_000);
      yield* fixture.disconnect("beta");

      for (const session of [onDone, orphan, unreachable])
        yield* sessions.wake({
          session: session.id,
          reason: "ask",
          message: "Which branch?",
        });

      const stored = (yield* wakeRows).length;

      yield* work.update({ work: finished.id, patch: { state: "done" } });
      yield* settle;
      yield* minutes(2);

      const away = yield* endedTitles;

      yield* fixture.connect("beta");
      yield* settle;
      yield* minutes(2);

      return {
        stored,
        away,
        after: yield* endedTitles,
        left: yield* wakeRows,
      };
    }),
  );

  expect(result.stored).toBe(3);
  expect(result.away).toEqual([]);
  expect(result.after).toEqual(["On done work", "Orphan", "Unreachable"]);
  expect(result.left).toEqual([]);
});

test("no auto-end ends a session an open held item is about, whether its work is done or its report is in", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const held = yield* Held.Service;
      const work = yield* Work.Service;
      const finished = yield* newWork(upkeep);
      const open = yield* newWork(upkeep);

      yield* coordinatorOf(upkeep);
      yield* work.update({
        work: finished.id,
        patch: { state: "in-progress" },
      });
      yield* work.update({ work: open.id, patch: { state: "in-progress" } });

      const builder = yield* begin({ work: finished.id, title: "Builder" });

      const reviewer = yield* begin({
        work: open.id,
        role: "reviewer",
        title: "Reviewer",
      });

      for (const id of [builder.id, reviewer.id])
        yield* held.hold({
          kind: "decision",
          coordinator: upkeep,
          title: "Which way?",
          summary: "Two ways",
          choices: [{ id: "a", label: "A" }],
          about: { session: id },
        });

      yield* sessions.observe({ session: builder.id, state: "idle" });
      yield* saying(report);
      yield* sessions.observe({ session: reviewer.id, state: "running" });
      yield* sessions.observe({ session: reviewer.id, state: "idle" });
      yield* work.update({ work: finished.id, patch: { state: "done" } });
      yield* settle;

      return {
        states: [yield* stateOf(builder.id), yield* stateOf(reviewer.id)],
        endings: yield* endings,
      };
    }),
  );

  expect(result.states).toEqual(["idle", "idle"]);
  expect(result.endings).toEqual([]);
});

test("a reviewer whose worker can't be reached isn't ended after an hour while something runs below it, and one that asked is kept across it and a restart", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const work = yield* Work.Service;
      const open = yield* newWork(upkeep);

      yield* coordinatorOf(upkeep);
      yield* work.update({ work: open.id, patch: { state: "in-progress" } });

      const reviewerOn = (title: string) =>
        begin({ work: open.id, role: "reviewer", title });

      const asking = yield* reviewerOn("Asking");
      const busy = yield* reviewerOn("Busy");
      const plain = yield* reviewerOn("Plain");
      const sub = yield* subagentUnder(busy.id);

      yield* saying("Which of the two branches should I review?");
      yield* sessions.observe({ session: asking.id, state: "running" });
      yield* sessions.observe({ session: asking.id, state: "idle" });
      yield* idleSince([busy.id, plain.id]);
      yield* fixture.disconnect("alpha");
      yield* minutes(61);

      const hour = yield* endedTitles;

      yield* restartedServer;

      const restarted = yield* endedTitles;

      yield* sessions.observe({ session: sub.id, state: "idle" });
      yield* minutes(1);

      return { hour, restarted, after: yield* endedTitles };
    }),
  );

  expect(result.hour).toEqual(["Plain"]);
  expect(result.restarted).toEqual(["Plain"]);
  expect(result.after).toEqual(["Busy", "Plain", "Subagent"]);
});

test("a reviewer's report doesn't end it while something runs below it, and the sweep ends it once that is done", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const work = yield* Work.Service;
      const open = yield* newWork(upkeep);

      yield* coordinatorOf(upkeep);
      yield* work.update({ work: open.id, patch: { state: "in-progress" } });

      const reviewer = yield* begin({
        work: open.id,
        role: "reviewer",
        title: "Reviewer",
      });

      const sub = yield* subagentUnder(reviewer.id);

      yield* saying(report);
      yield* sessions.observe({ session: reviewer.id, state: "running" });
      yield* sessions.observe({ session: reviewer.id, state: "idle" });
      yield* settle;

      const reported = yield* stateOf(reviewer.id);

      yield* sessions.observe({ session: sub.id, state: "idle" });
      yield* minutes(11);

      return { reported, after: yield* stateOf(reviewer.id) };
    }),
  );

  expect(result.reported).toBe("idle");
  expect(result.after).toBe("ended");
});

test("the sweep reads a reviewer's report again once what ran below it is done, instead of exempting it for that idle", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const work = yield* Work.Service;
      const open = yield* newWork(upkeep);

      yield* coordinatorOf(upkeep);
      yield* work.update({ work: open.id, patch: { state: "in-progress" } });

      const reviewer = yield* begin({
        work: open.id,
        role: "reviewer",
        title: "Reviewer",
      });

      const sub = yield* subagentUnder(reviewer.id);

      yield* saying(report, undefined, 30 * 60_000);
      yield* idleSince([reviewer.id]);
      yield* minutes(3);

      const busy = yield* stateOf(reviewer.id);

      yield* sessions.observe({ session: sub.id, state: "idle" });
      yield* minutes(1);

      return { busy, after: yield* stateOf(reviewer.id) };
    }),
  );

  expect(result.busy).toBe("idle");
  expect(result.after).toBe("ended");
});

test("a restart's nudge skips a worker that started after the server came up and one an open item is about, and a builder waiting on its watcher is never flagged", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const held = yield* Held.Service;
      const work = yield* Work.Service;
      const open = yield* newWork(upkeep);

      yield* coordinatorOf(upkeep);
      yield* work.update({ work: open.id, patch: { state: "in-progress" } });

      const before = yield* begin({ work: open.id, title: "Before" });
      const asked = yield* begin({ work: open.id, title: "Asked" });

      yield* held.hold({
        kind: "decision",
        coordinator: upkeep,
        title: "Which way?",
        summary: "Two ways",
        choices: [{ id: "a", label: "A" }],
        about: { session: asked.id },
      });

      yield* saying("Waiting for the CI run to finish.");

      for (const session of [before, asked])
        yield* sessions.observe({ session: session.id, state: "idle" });

      yield* minutes(2);

      const late = yield* begin({ work: open.id, title: "Late" });

      yield* sessions.observe({ session: late.id, state: "running" });
      yield* sessions.observe({ session: late.id, state: "idle" });
      yield* minutes(40);

      const carried = {
        before: (yield* carriedOn(before.id)).length,
        asked: (yield* carriedOn(asked.id)).length,
        late: (yield* carriedOn(late.id)).length,
      };

      yield* sessions.observe({ session: late.id, state: "running" });
      yield* sessions.observe({ session: late.id, state: "idle" });

      return { carried, flagged: yield* failures };
    }),
  );

  expect(result.carried).toEqual({ before: 1, asked: 0, late: 0 });
  expect(result.flagged).toEqual([]);
});

test("a reviewer that reports on work that is already done is ended once, with one Log row", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const work = yield* Work.Service;
      const finished = yield* newWork(upkeep);

      yield* coordinatorOf(upkeep);
      yield* work.update({
        work: finished.id,
        patch: { state: "in-progress" },
      });

      const reviewer = yield* begin({
        work: finished.id,
        role: "reviewer",
        title: "Reviewer",
      });

      yield* sessions.observe({ session: reviewer.id, state: "running" });
      yield* work.update({ work: finished.id, patch: { state: "done" } });
      yield* saying(report);
      yield* sessions.observe({ session: reviewer.id, state: "idle" });
      yield* settle;

      return { state: yield* stateOf(reviewer.id), endings: yield* endings };
    }),
  );

  expect(result.state).toBe("ended");
  expect(result.endings).toEqual([
    "Ending reviewer Reviewer: its report is in",
  ]);
});

/** Gives what a change to the machines sets off its turns. */
const drained = Effect.gen(function* () {
  yield* settle;

  for (let turn = 0; turn < 300; turn++) yield* Effect.yieldNow;
});

/** Alpha with a limit on the agents at work on it. */
const limitAgents = (fixture: Fixture["Service"], machine: string, n: number) =>
  fixture.report(machine, {
    placement: {
      lanes: 2,
      takesRuns: true,
      takesSessions: true,
      herdrHome: false,
      agents: n,
    },
  });

test("a worker past a machine's limit on agents waits, and a wish takes the first machine with room", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;

      yield* limitAgents(fixture, "alpha", 1);

      const first = yield* begin({ machine: alpha });
      const named = yield* begin({ title: "Named", machine: alpha });

      yield* fixture.connect("beta");
      yield* limitAgents(fixture, "beta", 1);

      // Those already waiting go first, so the wish takes beta's place
      const unnamed = yield* begin({ title: "Unnamed" });

      yield* settle;

      const before = yield* sessions.list({});

      yield* sessions.observe({ session: first.id, state: "idle" });
      yield* TestClock.adjust("15 seconds");
      yield* drained;

      return { named, unnamed, before, after: yield* sessions.list({}) };
    }),
  );

  const { named, unnamed, before, after } = result;

  expect(named).toMatchObject({
    queued: true,
    until: "Waiting: alpha has 1 agent at work, its limit",
  });
  expect(before.find((each) => each.replaces === named.id)).toMatchObject({
    machine: beta,
    wished: { machine: alpha, why: "has 1 agent at work, its limit" },
  });
  expect(unnamed.queued).toBe(true);
  expect(after.find((each) => each.replaces === unnamed.id)?.machine).toBe(
    alpha,
  );
});

test("a burst of starts can't pass a machine's limit on agents", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;

      yield* limitAgents(fixture, "alpha", 2);

      return yield* Effect.all(
        [1, 2, 3, 4].map((n) => begin({ title: `${n}`, machine: alpha })),
        { concurrency: "unbounded" },
      );
    }),
  );

  expect(result.filter((each) => each.queued === true)).toHaveLength(2);
});

/** A machine its load keeps unnamed work off, for its processor. */
const fullByProcessor = (fixture: Fixture["Service"], machine: string) =>
  fixture.report(machine, {
    load: {
      reading: {
        at: DateTime.makeUnsafe(0),
        memory: { used: 1, total: 10 },
        swap: { used: 0, total: 0 },
        loadAverage: 16,
        threads: 8,
      },
      state: "full",
      since: DateTime.makeUnsafe(0),
      cause: "processor",
    },
  });

/** Alpha called Station and beta called Laptop, both connected. */
const stationAndLaptop = Effect.gen(function* () {
  const fixture = yield* ready;

  yield* fixture.connect("beta");
  yield* fixture.report("alpha", { name: "Station" });
  yield* fixture.report("beta", { name: "Laptop" });

  return fixture;
});

test("a wish for a machine at its limit or full starts on another, and says why", async () => {
  const starts = await run(
    Effect.gen(function* () {
      const fixture = yield* stationAndLaptop;

      yield* limitAgents(fixture, "alpha", 1);
      const there = yield* begin({ machine: alpha });
      const limit = yield* begin({ title: "Limit", machine: alpha });

      yield* limitAgents(fixture, "alpha", 9);
      yield* fullByProcessor(fixture, "alpha");
      const full = yield* begin({ title: "Full", machine: alpha });

      return [there, limit, full];
    }),
  );

  expect(starts.map((each) => [each.machine, each.hint])).toEqual([
    [alpha, undefined],
    [beta, "Started on Laptop: Station has 1 agent at work, its limit"],
    [beta, "Started on Laptop: Station is full (processor)"],
  ]);
  expect(starts[2]?.wished).toEqual({
    machine: alpha,
    why: "is full (processor)",
  });
});

test("a need, and a worktree, wait for their full machine and start there after 20 minutes", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* stationAndLaptop;
      const sessions = yield* Service;

      yield* fullByProcessor(fixture, "alpha");

      const needed = yield* begin({
        machine: alpha,
        needs: { what: "hardware", why: "Needs it for the Android emulator" },
      });

      const worktree = yield* begin({
        title: "Worktree",
        machine: alpha,
        directory: "/repos/upkeep-worktrees/wish",
      });

      yield* TestClock.adjust("19 minutes");
      yield* drained;
      const before = yield* sessions.list({});

      yield* TestClock.adjust("2 minutes");
      yield* drained;

      return {
        needed,
        worktree,
        before,
        after: yield* sessions.list({}),
      };
    }),
  );

  const { needed, worktree, before, after } = result;

  expect(needed.until).toMatch(
    /^Waiting for Station, which is full\. Needs it for the Android emulator\. Starts by \d\d:\d\d at the latest\.$/,
  );
  expect(worktree.until).toContain("Needs it for the folder it works in.");
  expect(before.filter((each) => each.queued === true)).toHaveLength(2);
  expect(
    [needed, worktree].map(
      (start) => after.find((each) => each.replaces === start.id)?.machine,
    ),
  ).toEqual([alpha, alpha]);
}, 30_000);

test("a coordinator's session and the home coordinator's worker start past a machine's limit on agents", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const infra = yield* Infra.Service;

      yield* infra.setSettings(
        Object.assign({}, yield* infra.settings(), {
          homeCoordinator: kestrel,
        }),
      );
      yield* limitAgents(fixture, "alpha", 1);
      yield* begin({ machine: alpha });

      const theirs = yield* newWork(kestrel);
      const others = yield* newWork(upkeep);

      return {
        coordinator: yield* coordinatorOf(general),
        home: yield* begin({ work: theirs.id, machine: alpha }),
        other: yield* begin({ work: others.id, machine: alpha }),
      };
    }),
  );

  expect(result.coordinator.queued).toBeUndefined();
  expect(result.home.queued).toBeUndefined();
  expect(result.other.queued).toBe(true);
});

test("a start with every machine busy waits, counted on none of them, and launches oldest first once there's room", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;

      yield* fixture.connect("beta");
      yield* fixture.busy("alpha", true);
      yield* fixture.busy("beta", true);

      const first = yield* begin({ title: "First" });

      yield* TestClock.adjust("1 second");

      const second = yield* begin({ title: "Second" });
      const onAlpha = yield* sessions.list({ machine: alpha });
      const attempted = (yield* fixture.started).length;

      yield* fixture.busy("alpha", false);
      yield* fixture.busy("beta", false);
      yield* drained;

      return {
        first,
        second,
        onAlpha,
        attempted,
        all: yield* sessions.list({}),
      };
    }),
  );

  const { first, second, all } = result;
  const became = (id: SessionId) => all.find((each) => each.replaces === id);

  expect(first).toMatchObject({
    state: "waiting",
    queued: true,
    until:
      "Waiting: alpha takes no new work (a full-screen app is up); beta takes no new work (a full-screen app is up)",
  });
  expect(first.id).toStartWith("wait_");
  expect(result.onAlpha).toEqual([]);
  expect(result.attempted).toBe(0);
  // Alpha, though both waiting starts name it: neither counts against it
  expect(became(first.id)).toMatchObject({
    id: "ses_w1_alpha",
    machine: "alpha",
  });
  expect(became(second.id)?.id).toStartWith("ses_w2_");
  expect(all.find((each) => each.id === first.id)?.state).toBe("ended");
  expect(all.filter((each) => each.queued === true)).toEqual([]);
});

test("a start its machine is slow to make holds up none behind it, counts there meanwhile, and is made only once", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const hang = yield* Ref.make(true);
      const answer = yield* Deferred.make<void>();

      yield* fixture.busy("alpha", true);

      const slow = yield* begin({ title: "Slow" });

      yield* TestClock.adjust("1 second");

      const second = yield* begin({ title: "Second" });

      yield* TestClock.adjust("1 second");

      const third = yield* begin({ title: "Third" });

      yield* TestClock.adjust("1 second");

      const fourth = yield* begin({ title: "Fourth" });

      // The first start alpha is asked for gets no answer
      yield* Ref.set(
        fixture.startGate,
        Ref.getAndSet(hang, false).pipe(
          Effect.flatMap((first) =>
            first ? Deferred.await(answer) : Effect.void,
          ),
        ),
      );
      yield* limitAgents(fixture, "alpha", 3);
      yield* fixture.busy("alpha", false);
      yield* drained;

      const during = yield* sessions.list({});

      // The pass that tries waiting starts again comes round meanwhile
      yield* TestClock.adjust("30 seconds");
      yield* drained;

      const asked = (yield* fixture.startAttempts).length;

      yield* Deferred.succeed(answer, undefined);
      yield* drained;

      return {
        slow,
        second,
        third,
        fourth,
        during,
        asked,
        after: yield* sessions.list({}),
      };
    }),
  );

  const { slow, second, third, fourth, during, after } = result;
  const one = (id: SessionId) => during.find((each) => each.id === id);

  const became = (id: SessionId) =>
    after.filter((each) => each.replaces === id).map((each) => each.id);

  expect(one(slow.id)).toMatchObject({ state: "starting", queued: true });
  expect(one(slow.id)?.until).toStartWith("Starting on ");
  expect(one(second.id)?.state).toBe("ended");
  expect(one(third.id)?.state).toBe("ended");
  // The slow one still counts on alpha, so there's no room for the fourth
  expect(one(fourth.id)).toMatchObject({
    state: "waiting",
    queued: true,
    until: "Waiting: alpha has 3 agents at work, its limit",
  });
  expect(result.asked).toBe(3);
  expect(became(slow.id)).toEqual([SessionId.make("ses_w1_alpha")]);
  expect(became(second.id)).toEqual([SessionId.make("ses_w2_alpha")]);
  expect(became(third.id)).toEqual([SessionId.make("ses_w3_alpha")]);
});

/** Leaves the first `n` starts alpha is asked for unanswered until `answer`. */
const unanswered = (
  fixture: Fixture["Service"],
  n: number,
  answer: Deferred.Deferred<void>,
) =>
  Effect.gen(function* () {
    const asked = yield* Ref.make(0);

    yield* Ref.set(
      fixture.startGate,
      Ref.getAndUpdate(asked, (count) => count + 1).pipe(
        Effect.flatMap((count) =>
          count < n ? Deferred.await(answer) : Effect.void,
        ),
      ),
    );
  });

test("a start its machine never answers says so after ten minutes, once, gives the place back and is still taken or cancelled", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const answer = yield* Deferred.make<void>();

      const home = yield* coordinatorOf(general);

      yield* fixture.busy("alpha", true);

      const slow = yield* begin({ title: "Slow" });

      yield* TestClock.adjust("1 second");

      const gone = yield* begin({ title: "Gone" });

      yield* TestClock.adjust("1 second");

      const third = yield* begin({ title: "Third" });

      yield* TestClock.adjust("1 second");

      const fourth = yield* begin({ title: "Fourth" });

      yield* unanswered(fixture, 2, answer);
      yield* limitAgents(fixture, "alpha", 3);
      yield* fixture.busy("alpha", false);
      yield* drained;

      const full = yield* sessions.list({});

      // Cancelled while the machine still hasn't answered: its place is free at once
      yield* sessions.end({ session: gone.id });
      yield* TestClock.adjust("30 seconds");
      yield* drained;

      const cancelled = yield* sessions.list({});

      yield* TestClock.adjust("11 minutes");
      yield* drained;

      const late = yield* sessions.list({});

      yield* TestClock.adjust("20 minutes");
      yield* drained;

      const told = toSession(yield* fixture.delivered, home.id);
      const log = yield* logged;

      yield* Deferred.succeed(answer, undefined);
      yield* drained;

      return {
        slow,
        gone,
        third,
        fourth,
        full,
        cancelled,
        late,
        told,
        log,
        asked: (yield* fixture.startAttempts).length,
        stops: yield* fixture.stops,
        after: yield* sessions.list({}),
      };
    }),
  );

  const { slow, gone, third, fourth, full, cancelled, late } = result;

  const one = (all: typeof full, id: SessionId) =>
    all.find((each) => each.id === id);

  expect(one(full, third.id)).toMatchObject({ state: "waiting" });
  expect(one(cancelled, gone.id)?.state).toBe("ended");
  expect(one(cancelled, third.id)?.state).toBe("ended");
  expect(one(cancelled, fourth.id)).toMatchObject({ state: "waiting" });
  expect(one(cancelled, slow.id)?.until).toBe("Starting on alpha.");

  expect(one(late, slow.id)).toMatchObject({
    state: "starting",
    queued: true,
    until: "Starting on alpha: no answer after 10 minutes.",
  });
  expect(one(late, fourth.id)?.state).toBe("ended");

  const said =
    "alpha hasn't answered after 10 minutes of starting builder Slow. It may still start, and no second one will be started. Cancel it if you no longer want it.";

  expect(result.log.filter((text) => text === said)).toHaveLength(1);
  expect(result.told.filter((each) => each.message === said)).toHaveLength(1);

  expect(
    result.after.filter((each) => each.replaces === slow.id),
  ).toMatchObject([{ id: "ses_w2_alpha", state: "running" }]);
  expect(result.stops).toContain("ses_w3_alpha");
  // The coordinator's own, and one for each start: none asked for twice
  expect(result.asked).toBe(5);
});

test("a start its caller waits on that gets no answer gives the place back after ten minutes and says so", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const answer = yield* Deferred.make<void>();

      yield* limitAgents(fixture, "alpha", 1);
      yield* unanswered(fixture, 1, answer);

      const slow = yield* Effect.forkChild(begin({ title: "Slow" }));

      yield* drained;

      const next = yield* begin({ title: "Next" });

      yield* TestClock.adjust("11 minutes");
      yield* drained;

      const during = yield* sessions.list({});
      const log = yield* logged;

      yield* Deferred.succeed(answer, undefined);

      return { next, during, log, slow: yield* Fiber.join(slow) };
    }),
  );

  expect(result.during.find((each) => each.id === result.next.id)?.state).toBe(
    "ended",
  );
  expect(result.log).toContain(
    "alpha hasn't answered after 10 minutes of starting builder Slow. It may still start.",
  );
  expect(result.slow.state).toBe("running");
});

test("a waiting start that failed to start no longer names the machine that failed it, unless it was asked for there", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;

      yield* fixture.connect("beta");
      yield* fixture.busy("alpha", true);
      yield* fixture.busy("beta", true);

      // Holds alpha's name, as the first machine there is
      const anywhere = yield* begin({ title: "Anywhere" });

      const there = yield* begin({
        title: "There",
        machine: beta,
      });

      // Beta is asked, and has no model it can start them on
      yield* Ref.set(
        fixture.refusals,
        new Map(
          (anywhere.models ?? []).map((model) => [
            model,
            "OpenCode refused (429): rate limit reached",
          ]),
        ),
      );
      yield* fixture.busy("beta", false);
      yield* drained;

      return { anywhere, there, after: yield* sessions.list({}) };
    }),
  );

  const { anywhere, there, after } = result;
  const one = (id: SessionId) => after.find((each) => each.id === id);

  expect(anywhere.machine).toBe(alpha);
  expect(one(anywhere.id)).toMatchObject({ state: "waiting", machine: alpha });
  expect(one(there.id)).toMatchObject({ state: "waiting", machine: beta });
});

test("a wake sent to a waiting start reaches what it becomes, and so does reading its transcript", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;

      yield* fixture.busy("alpha", true);

      const waiting = yield* begin();

      yield* sessions.wake({
        session: waiting.id,
        reason: "ask",
        message: "one",
      });

      const stored = yield* wakeRows;

      const before = yield* sessions.transcript({
        session: waiting.id,
        limit: 10,
      });

      yield* fixture.busy("alpha", false);
      yield* drained;
      yield* sessions.wake({
        session: waiting.id,
        reason: "ask",
        message: "two",
      });

      return {
        waiting: waiting.id,
        stored,
        before,
        after: yield* sessions.transcript({ session: waiting.id, limit: 10 }),
        delivered: yield* fixture.delivered,
        left: yield* wakeRows,
      };
    }),
  );

  expect(result.stored.map((wake) => wake.session)).toEqual([result.waiting]);
  expect(result.before.messages).toEqual([]);
  expect(result.after.session).toBe(SessionId.make("ses_w1_alpha"));
  expect(
    toSession(result.delivered, "ses_w1_alpha").map((each) => each.message),
  ).toEqual(["one", "two"]);
  expect(result.left).toEqual([]);
});

test("ending a waiting start cancels it, and one ended while its machine is starting it has that session stopped", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const entered = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();

      yield* fixture.busy("alpha", true);

      const waiting = yield* begin();

      yield* sessions.end({ session: waiting.id });
      yield* fixture.busy("alpha", false);
      yield* drained;

      const cancelled = yield* sessions.get({ session: waiting.id });
      const attempted = (yield* fixture.started).length;

      yield* fixture.busy("alpha", true);

      const again = yield* begin({ title: "Again" });

      yield* Ref.set(
        fixture.startGate,
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(answer)),
        ),
      );
      yield* fixture.busy("alpha", false);
      yield* settle;
      yield* Deferred.await(entered);
      yield* sessions.end({ session: again.id });
      yield* Deferred.succeed(answer, undefined);
      yield* drained;

      return {
        cancelled,
        attempted,
        stops: yield* fixture.stops,
        all: yield* sessions.list({}),
      };
    }),
  );

  expect(result.cancelled.state).toBe("ended");
  expect(result.cancelled.queued).toBeUndefined();
  expect(result.attempted).toBe(0);
  expect(result.stops).toEqual(["ses_w1_alpha"]);
  expect(result.all.map((each) => each.state)).toEqual(["ended", "ended"]);
});

test("a restarted server launches what was left waiting once a machine with room connects", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fixture = yield* Fixture;

      const context =
        yield* Effect.context<
          Layer.Success<ReturnType<typeof withoutSessions>>
        >();

      const server = Layer.build(Layer.fresh(layerSql)).pipe(
        Effect.provideContext(context),
        Effect.map((built) => Context.get(built, Service)),
      );

      yield* fixture.connect("alpha");
      yield* fixture.busy("alpha", true);
      const work = yield* Work.Service;
      const finished = yield* newWork(upkeep);

      const [waiting, moot] = yield* Effect.scoped(
        server.pipe(
          Effect.flatMap((sessions) =>
            Effect.all([
              sessions.start(spec()),
              sessions.start(spec({ work: finished.id })),
            ]),
          ),
        ),
      );

      yield* fixture.disconnect("alpha");
      // Nothing is listening: the restarted server has to see it for itself
      yield* work.update({ work: finished.id, patch: { state: "done" } });

      return yield* Effect.scoped(
        Effect.gen(function* () {
          const sessions = yield* server;

          yield* drained;

          const early = yield* sessions.get({ session: waiting.id });

          yield* fixture.connect("alpha");
          yield* drained;

          return { waiting, moot, early, all: yield* sessions.list({}) };
        }),
      );
    }).pipe(Effect.provide(withoutSessions())),
  );

  expect(result.early.queued).toBe(true);
  expect(
    result.all.find((each) => each.replaces === result.waiting.id),
  ).toMatchObject({ machine: "alpha" });
  expect(result.all.find((each) => each.id === result.moot.id)).toMatchObject({
    state: "ended",
  });
  expect(
    result.all.find((each) => each.replaces === result.moot.id),
  ).toBeUndefined();
});

test("a start waiting for a machine is never taken for a stall", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const own = yield* coordinatorOf(upkeep);

      yield* sessions.observe({ session: own.id, state: "idle" });
      yield* fixture.busy("alpha", true);

      const waiting = yield* begin({ parent: own.id });

      for (let turn = 0; turn < 4; turn++) {
        yield* TestClock.adjust("16 minutes");
        yield* drained;
      }

      return {
        waiting: yield* sessions.get({ session: waiting.id }),
        told: toSession(yield* fixture.delivered, own.id),
      };
    }),
  );

  expect(result.waiting.queued).toBe(true);
  expect(result.told).toEqual([]);
});

test("with every machine full or held and none set for coordinators, a coordinator's session starts on one anyway, and takes a calm one when there is one", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;

      yield* fixture.connect("beta");
      yield* fixture.busy("alpha", true);

      const calm = yield* coordinatorOf(upkeep);

      yield* fixture.busy("beta", true);

      return { calm, held: yield* coordinatorOf(kestrel) };
    }),
  );

  expect(result.calm.machine).toBe(beta);
  expect(result.held.queued).toBeUndefined();
  expect(result.held.id).toStartWith("ses_");
});

test("a retired coordinator's waiting starts go to whoever takes over its work, with their messages", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const coordinators = yield* Coordinators.Service;
      const heir = yield* coordinatorOf(general);
      const own = yield* coordinatorOf(kestrel);
      const work = yield* newWork(kestrel);

      yield* fixture.busy("alpha", true);

      const waiting = yield* begin({
        coordinator: kestrel,
        work: work.id,
        parent: own.id,
      });

      yield* sessions.wake({
        session: waiting.id,
        reason: "ask",
        message: "one",
      });
      yield* coordinators.retire({ coordinator: kestrel, successor: general });
      yield* drained;

      const moved = yield* sessions.get({ session: waiting.id });

      yield* fixture.busy("alpha", false);
      yield* drained;

      const all = yield* sessions.list({});
      const became = all.find((each) => each.replaces === waiting.id);

      return {
        heir,
        moved,
        became,
        delivered: toSession(yield* fixture.delivered, String(became?.id)),
      };
    }),
  );

  const owner = { coordinator: general, parent: result.heir.id };

  expect(result.moved).toMatchObject({ queued: true, owner });
  expect(result.became).toMatchObject({ owner });
  expect(result.delivered.map((each) => each.message)).toEqual(["one"]);
});

test("a waiting start handed on through a coordinator with no session answers to the next heir's session", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const coordinators = yield* Coordinators.Service;
      const heir = yield* coordinatorOf(general);
      const own = yield* coordinatorOf(kestrel);
      const work = yield* newWork(kestrel);

      yield* fixture.busy("alpha", true);

      const waiting = yield* begin({
        coordinator: kestrel,
        work: work.id,
        parent: own.id,
      });

      yield* coordinators.retire({ coordinator: kestrel, successor: upkeep });
      yield* drained;
      yield* coordinators.retire({ coordinator: upkeep, successor: general });
      yield* drained;

      return { heir, moved: yield* sessions.get({ session: waiting.id }) };
    }),
  );

  expect(result.moved.owner).toMatchObject({
    coordinator: general,
    parent: result.heir.id,
  });
});

test("a waiting start limited to a list never runs outside it, and ends when the last machine on it is forgotten", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const coordinators = yield* Coordinators.Service;
      const machines = yield* Machines.Service;

      yield* fixture.connect("beta");
      yield* coordinators.update({
        coordinator: upkeep,
        workerMachines: [beta],
      });
      yield* fixture.busy("alpha", true);
      yield* fixture.busy("beta", true);

      const work = yield* newWork(upkeep);
      const waiting = yield* begin({ work: work.id });

      yield* machines.forget({ machine: beta });
      // As forgetting a machine takes it off every coordinator's list
      yield* coordinators.update({ coordinator: upkeep, workerMachines: [] });
      yield* fixture.busy("alpha", false);
      yield* drained;

      return {
        waiting: yield* sessions.get({ session: waiting.id }),
        started: yield* fixture.started,
      };
    }),
  );

  expect(result.waiting.state).toBe("ended");
  expect(result.started).toEqual([]);
});

test("a waiting start ends with its work, pending message or not", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const works = yield* Work.Service;
      const work = yield* newWork(upkeep);

      yield* works.update({ work: work.id, patch: { state: "in-progress" } });
      yield* fixture.busy("alpha", true);

      const waiting = yield* begin({ work: work.id });

      yield* sessions.wake({
        session: waiting.id,
        reason: "ask",
        message: "one",
      });
      yield* works.update({ work: work.id, patch: { state: "done" } });
      yield* drained;

      return yield* sessions.get({ session: waiting.id });
    }),
  );

  expect(result.state).toBe("ended");
});

test("what an agent types into a session says which agent, and it can't run a command there", async () => {
  const result = await run(
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* ready;
        const worker = yield* begin();
        const lead = yield* begin({ title: "Lead" });

        const plugin = yield* RpcTest.makeClient(SessionsRpcs, {
          flatten: true,
        }).pipe(
          Effect.provide(sessionsHandlers),
          Effect.provideService(CurrentCaller, {
            token: "tok",
            scope: "plugin",
          }),
        );

        yield* plugin("sessions.say", {
          key: "say-agent",
          session: worker.id,
          text: "Ship it",
          by: lead.id,
        });

        return {
          lead: lead.id,
          unnamed: yield* Effect.flip(
            plugin("sessions.say", {
              key: "say-unnamed",
              session: worker.id,
              text: "Ship it",
            }),
          ),
          command: yield* Effect.flip(
            plugin("sessions.command", {
              key: "command-agent",
              session: worker.id,
              name: "deploy",
              text: "",
              by: lead.id,
            }),
          ),
          delivered: yield* fixture.delivered,
        };
      }),
    ),
  );

  expect(result.delivered.map((delivery) => delivery.message)).toEqual([
    `From the agent Lead (session ${result.lead}), not from the user:\n\nShip it`,
  ]);
  expect(result.unnamed).toMatchObject({ _tag: "Unauthorized" });
  expect(result.command).toMatchObject({ _tag: "Unauthorized" });
});

test("a saved list moves the sessions whose list it was to its first usable model, and leaves a pick, a named model and an unchanged list alone", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const lists = yield* ListChanges;
      const infra = yield* Infra.Service;

      yield* fixture.connect("beta");

      const save = (models: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const previous = yield* infra.profiles();
          const seed = Schema.encodeSync(Profiles)(previous);

          const saved = yield* infra.setProfiles(
            Schema.decodeUnknownSync(Profiles)({
              ...seed,
              roles: { ...seed.roles, builder: models, quick: models },
            }),
          );

          yield* lists.follow(previous, saved);
          yield* settle;
        });

      yield* coordinatorOf(upkeep);
      yield* save([opus, copilot, gemini]);

      const work = (yield* newWork(upkeep)).id;
      const running = yield* begin({ work, machine: alpha, title: "Running" });
      const idle = yield* begin({ work, machine: alpha, title: "Idle" });
      const picked = yield* begin({ work, machine: alpha, title: "Picked" });
      const away = yield* begin({ work, title: "Away", machine: beta });
      const spent = yield* begin({ work, machine: alpha, title: "Spent" });

      yield* sessions.observe({ session: idle.id, state: "idle" });
      yield* sessions.setModel({
        session: picked.id,
        model: { providerID: "claude-agent", id: "opus", variant: "high" },
      });

      const subagent = (
        id: string,
        agent: "quick" | "general",
        named = false,
      ) =>
        fixture.adopt("alpha", id).pipe(
          Effect.andThen(
            sessions.link({
              session: SessionId.make(id),
              parent: running.id,
              ...(agent === "quick" && { role: agent }),
              why: `${agent} subagent`,
              machine: alpha,
              runner: "headless",
              directory: "/tmp/sub",
              profile: Profile.make(opus),
              ...(named && { named }),
            }),
          ),
        );

      yield* subagent("ses_listed", "quick");
      yield* subagent("ses_named", "quick", true);
      yield* subagent("ses_general", "general");

      // Down on gemini already, with copilot, which the next list puts first, cooled
      yield* failedWith(spent.id, blocked);
      yield* failedWith(spent.id, {
        type: "provider.rate-limit",
        message: "Rate limit exceeded",
        status: 429,
        retryAfterMs: 3_600_000,
      });

      yield* fixture.disconnect("beta");

      const before = (yield* fixture.switches).length;

      yield* save([copilot, gemini]);

      const moved = (yield* fixture.switches)
        .slice(before)
        .map((each) => [each.session, each.model.id])
        .sort((a, b) => String(a).localeCompare(String(b)));

      const offline = yield* sessions.get({ session: away.id });

      const log = (yield* logged).filter((line) =>
        line.startsWith("Model list changed"),
      );

      yield* fixture.connect("beta");
      yield* settle;

      const after = (yield* fixture.switches).length;

      // Saved again as it is
      yield* save([copilot, gemini]);

      return {
        ids: { running, idle, picked, away, spent },
        moved,
        offline,
        running: yield* sessions.get({ session: running.id }),
        back: yield* sessions.get({ session: away.id }),
        picked: yield* sessions.get({ session: picked.id }),
        log,
        again: (yield* fixture.switches).length - after,
      };
    }),
  );

  const { running, idle, spent, away, picked } = result.ids;

  // Copilot is cooled, so gemini; `spent`, already on it, isn't switched
  expect(result.moved.map(([session]) => session)).not.toContain(spent.id);
  expect(result.moved).toEqual(
    [
      [running.id, "gemini-4-neon"],
      [idle.id, "gemini-4-neon"],
      [SessionId.make("ses_listed"), "gemini-4-neon"],
    ].sort((a, b) => String(a).localeCompare(String(b))),
  );
  expect(result.running.moved).toMatchObject({ listed: true, to: gemini });
  expect(result.running.moved?.backAt).toBeDefined();
  expect<string>(result.offline.profile).toBe(opus);
  expect<string>(result.back.profile).toBe(gemini);
  expect<string>(result.back.id).toBe(away.id);
  expect<string>(result.picked.profile).toBe(opus);
  expect<string>(result.picked.id).toBe(picked.id);
  expect(result.picked.models?.map(String)).toEqual([copilot, gemini]);
  expect(result.log).toHaveLength(1);
  expect(result.again).toBe(0);
});

/** Saves this list for builders, as Settings does. */
const saveBuilders = (models: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const infra = yield* Infra.Service;
    const lists = yield* ListChanges;
    const previous = yield* infra.profiles();

    yield* listed(models);
    yield* lists.follow(previous, yield* infra.profiles());
  });

/** Holds the next model switch until it's released. */
const holdSwitch = Effect.gen(function* () {
  const fixture = yield* Fixture;
  const entered = yield* Deferred.make<void>();
  const released = yield* Deferred.make<void>();

  yield* Ref.set(
    fixture.switchGate,
    Ref.set(fixture.switchGate, Effect.void).pipe(
      Effect.andThen(Deferred.succeed(entered, undefined)),
      Effect.andThen(Deferred.await(released)),
    ),
  );

  return {
    entered: Deferred.await(entered),
    release: Deferred.succeed(released, undefined),
  };
});

test("a second save during the first's switch ends the session on the second list's model", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;
      const sessions = yield* Service;

      yield* saveBuilders([opus, copilot, gemini]);

      const worker = yield* begin();
      const held = yield* holdSwitch;

      yield* saveBuilders([copilot, opus, gemini]);
      yield* held.entered;
      yield* saveBuilders([gemini, copilot, opus]);
      yield* held.release;
      yield* settle;

      return yield* sessions.get({ session: worker.id });
    }),
  );

  expect<string>(result.profile).toBe(gemini);
  expect(result.models?.map(String)).toEqual([gemini, copilot, opus]);
  expect(result.position).toBe(0);
});

test("a turn that fails while its session is being switched isn't moved again, and is told to carry on", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const sql = yield* SqlClient.SqlClient;

      yield* saveBuilders([opus, copilot, gemini]);

      const worker = yield* begin();
      const held = yield* holdSwitch;

      yield* saveBuilders([copilot, opus, gemini]);
      yield* held.entered;

      const failing = yield* Effect.forkChild(
        failedWith(worker.id, {
          type: "provider.rate-limit",
          message: "Rate limit exceeded",
          status: 429,
        }),
      );

      yield* settle;
      yield* held.release;
      yield* Fiber.join(failing);

      return {
        session: yield* sessions.get({ session: worker.id }),
        switches: (yield* fixture.switches).length,
        cooled: yield* sql`SELECT model FROM model_cooldowns`,
        told: (yield* fixture.delivered).at(-1)?.message,
      };
    }),
  );

  expect<string>(result.session.profile).toBe(copilot);
  expect(result.switches).toBe(1);
  expect(result.cooled).toEqual([{ model: "claude-agent/opus" }]);
  expect(result.told).toContain(`You're now on ${copilot}`);
});

const cards = Effect.map(
  Held.Service.use((held) =>
    held.list({ kinds: ["failure"], states: ["open"] }),
  ),
  (items) =>
    items.map((item) => ({
      title: item.title,
      summary: item.summary,
      urgent: item.urgent,
      session: item.about.session,
    })),
);

/** The stuck scripts a session's worker stopped. */
const scriptStops = (session: string) =>
  Effect.map(
    Fixture.use((fixture) => fixture.scriptStops),
    (all) => all.filter((each) => each.session === session),
  );

test("a stuck script is stopped and told why; a second within 15 minutes is only stopped and held, and one 16 minutes on is a first again", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;
      const sessions = yield* Service;
      const log = yield* Log.Service;
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });

      const report = sessions.scriptStuck({
        session: worker.id,
        script: "msg_a:0",
        seen: "the same gh.api call 1,000 times",
      });

      const stopped = Effect.all({ stops: scriptStops(worker.id), cards });

      yield* sessions.observe({ session: worker.id, state: "running" });
      yield* report;

      const first = yield* stopped;

      yield* TestClock.adjust("14 minutes");
      yield* report;

      const second = yield* stopped;

      yield* TestClock.adjust("16 minutes");
      yield* report;

      return {
        worker,
        first,
        second,
        third: yield* stopped,
        log: (yield* log.read({ kinds: ["session"], limit: 50 })).entries
          .map((entry) => entry.text)
          .filter((text) => text.includes("script")),
      };
    }),
  );

  expect(result.first.stops).toMatchObject([
    { script: "msg_a:0", again: false },
  ]);
  expect(result.first.stops[0]?.message).toStartWith(
    "Stopped a script that was stuck: the same gh.api call 1,000 times.",
  );
  expect(result.first.stops[0]?.message).toContain("never run it unchanged");
  expect(result.first.cards).toEqual([]);
  expect(result.second.stops.map((each) => each.again)).toEqual([false, true]);
  expect(result.second.cards).toMatchObject([
    {
      title: "Worker's script got stuck again",
      urgent: true,
      session: result.worker.id,
    },
  ]);
  expect(result.third.stops.map((each) => each.again)).toEqual([
    false,
    true,
    false,
  ]);
  expect(result.log).toEqual(
    Array(3).fill(
      "Stopped a script that was stuck in Worker: the same gh.api call 1,000 times",
    ),
  );
});

test("a stuck script that can't be stopped is held the second time, saying so", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const worker = yield* begin({ machine: MachineId.make("alpha") });

      const report = Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          sessions.scriptStuck({
            session: worker.id,
            script: "msg_a:0",
            seen: "5,000 calls",
          }),
        );

        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(fiber);
      });

      yield* sessions.observe({ session: worker.id, state: "running" });
      yield* fixture.disconnect(MachineId.make("alpha"));
      yield* report;

      const first = yield* cards;

      yield* report;

      return { first, second: yield* cards };
    }),
  );

  expect(result.first).toEqual([]);
  expect(result.second[0]?.summary).toStartWith(
    "Couldn't stop a script that's stuck, for the second time",
  );
});

test("a run's session is stopped the same way, and gets no card of its own", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;
      const sessions = yield* Service;
      const worker = yield* begin({ run: (yield* queuedRun).id });

      const report = sessions.scriptStuck({
        session: worker.id,
        script: "msg_a:0",
        seen: "5,000 calls",
      });

      yield* sessions.observe({ session: worker.id, state: "running" });
      yield* report;
      yield* report;

      return {
        worker,
        stops: yield* scriptStops(worker.id),
        cards: yield* cards,
      };
    }),
  );

  expect(result.stops.map((each) => each.again)).toEqual([false, true]);
  expect(result.cards).toEqual([]);
});

test("a script that ended before it could be stopped isn't noted or counted", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const log = yield* Log.Service;
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });

      const report = (script: string) =>
        sessions.scriptStuck({
          session: worker.id,
          script,
          seen: "5,000 calls",
        });

      yield* sessions.observe({ session: worker.id, state: "running" });
      yield* fixture.endScript("msg_a:0");
      yield* report("msg_a:0");

      const ended = {
        stops: yield* scriptStops(worker.id),
        log: (yield* log.read({
          kinds: ["session"],
          limit: 50,
        })).entries.filter((entry) => entry.text.includes("script")),
        cards: yield* cards,
      };

      yield* report("msg_b:0");

      return { ended, next: yield* scriptStops(worker.id) };
    }),
  );

  expect(result.ended).toEqual({ stops: [], log: [], cards: [] });
  expect(result.next.map((each) => each.again)).toEqual([false]);
});

test("a subagent's stuck script is told to its parent in words, and its card offers no Start fresh", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;
      const sessions = yield* Service;
      const parent = yield* begin({ work: (yield* newWork(upkeep)).id });

      const subagent = yield* sessions.link({
        session: SessionId.make("ses_sub"),
        machine: parent.machine,
        runner: "headless",
        directory: "/work",
        title: "Look",
        parent: parent.id,
      });

      yield* (yield* Fixture).adopt(parent.machine, "ses_sub");

      const report = sessions.scriptStuck({
        session: subagent.id,
        script: "msg_a:0",
        seen: "5,000 calls",
      });

      yield* sessions.observe({ session: subagent.id, state: "running" });
      yield* report;
      yield* report;

      const held = yield* (yield* Held.Service).list({
        kinds: ["failure"],
        states: ["open"],
      });

      return { parent, stops: yield* scriptStops(subagent.id), held };
    }),
  );

  expect(result.stops.map((each) => each.parent?.session)).toEqual([
    result.parent.id,
    result.parent.id,
  ]);
  expect(result.stops[0]?.parent?.message).toContain("your subagent Look");
  expect(result.stops[0]?.parent?.message).toContain("is carrying on");
  expect(result.stops[1]?.parent?.message).toContain("no more will come");
  expect(result.held.map((item) => item.choices)).toEqual([
    [{ id: "leave", label: "Leave it" }],
  ]);
});

/** What a coordinator was woken with about `session`. */
const toldAbout = (coordinator: string, session: string, saying = "") =>
  Effect.map(
    Fixture.use((fixture) => fixture.delivered),
    (all) =>
      toSession(all, coordinator).filter(
        (each) =>
          each.message.includes(session) && each.message.includes(saying),
      ).length,
  );

test("a notice about a stuck or stopped session never goes only to that session: General's is held in Decisions, another coordinator's goes to General", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const own = yield* coordinatorOf(upkeep);
      const chief = yield* coordinatorOf(general);

      const failed = (session: SessionId) =>
        sessions.nudgeFailed({ session, error: "OpenCodeRejected" });

      yield* failed(own.id);

      const another = yield* cards;

      yield* failed(chief.id);

      const nudge = yield* cards;

      return {
        own,
        chief,
        another,
        nudge,
        toChief: yield* toldAbout(chief.id, own.id),
        toItself: yield* toldAbout(chief.id, chief.id),
      };
    }),
  );

  expect(result.another).toEqual([]);
  expect([result.toChief, result.toItself]).toEqual([1, 0]);
  expect(result.nudge).toMatchObject([
    { urgent: true, session: result.chief.id },
  ]);
  expect(result.nudge[0]?.title).toContain("didn't carry on after a restart");
});

test("a coordinator waiting on a permission gets no second card for it", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const chief = yield* coordinatorOf(general);

      yield* sessions.observe({
        session: chief.id,
        state: "waiting",
        until: "permission: bash ls",
      });
      yield* minutes(12);

      return {
        cards: yield* cards,
        flagged: (yield* (yield* Log.Service).read({
          kinds: ["session"],
          limit: 50,
        })).entries.filter((entry) => entry.text.includes("waiting")).length,
      };
    }),
  );

  expect(result).toEqual({ cards: [], flagged: 1 });
});

test("a stall of General's own is held in Decisions, not sent to General", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const chief = yield* coordinatorOf(general);

      yield* sessions.observe({ session: chief.id, state: "starting" });
      yield* minutes(6);

      return {
        chief,
        heard: yield* stuckHeard(chief.id),
        cards: yield* cards,
      };
    }),
  );

  expect(result.heard).toEqual([]);
  expect(result.cards).toMatchObject([
    { urgent: true, session: result.chief.id },
  ]);
  expect(result.cards[0]?.title).toContain("looks stuck");
});

const byText = (a: string | undefined, b: string | undefined) =>
  String(a).localeCompare(String(b));

test("a dropped command of a coordinator's own is held, and a worker's wakes its coordinator", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const sessions = yield* Service;
      const sql = yield* SqlClient.SqlClient;
      const own = yield* coordinatorOf(upkeep);
      const chief = yield* coordinatorOf(general);
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });

      for (const session of [own.id, chief.id, worker.id]) {
        const command = {
          key: `cmd-${session}`,
          session,
          name: "nope",
          text: "",
        };

        yield* sql`INSERT INTO session_wakes (id, session, reason, message, at, sent)
          VALUES (${command.key}, ${session}, 'said', '', '2026-03-10T12:00:00.000Z', ${JSON.stringify({ command })})`;
        yield* sessions.observe({ session, state: "idle" });
        yield* TestClock.adjust("1 minute");
      }

      return {
        own,
        chief,
        worker,
        cards: yield* cards,
        toOwn: yield* toldAbout(own.id, worker.id, "/nope"),
        toChief: yield* toldAbout(chief.id, own.id),
      };
    }),
  );

  expect(result.cards.map((card) => card.session).toSorted(byText)).toEqual(
    [result.own.id, result.chief.id].toSorted(byText),
  );
  expect([result.toOwn, result.toChief]).toEqual([1, 0]);
});

test("Start fresh on a worker's stuck script card starts that worker afresh, and a finished turn withdraws the card", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const held = yield* Held.Service;

      const stuck = Effect.fnUntraced(function* (title: string) {
        const worker = yield* begin({ title });

        const report = sessions.scriptStuck({
          session: worker.id,
          script: "msg_a:0",
          seen: "5,000 calls",
        });

        yield* sessions.observe({ session: worker.id, state: "running" });
        yield* report;
        yield* report;

        return worker;
      });

      const answered = yield* stuck("Answered");
      const [item] = yield* held.list({ kinds: ["failure"], states: ["open"] });

      if (item === undefined) throw new Error("nothing was held");

      yield* held.answer({ held: item.id, choice: "fresh", from: "cli" });
      yield* TestClock.adjust("1 minute");

      const successors = (yield* sessions.list({})).filter(
        (session) => session.replaces === answered.id,
      );

      yield* stuck("Carried on");

      const before = (yield* cards).map((card) => card.title);

      const carried = (yield* sessions.list({})).find(
        (session) => session.title === "Carried on",
      );

      if (carried === undefined) throw new Error("no session");

      yield* TestClock.adjust("1 minute");
      yield* Ref.set(fixture.transcript, [
        {
          id: "msg_later",
          role: "assistant" as const,
          text: "Done.",
          at: yield* DateTime.now,
        },
      ]);
      yield* sessions.observe({ session: carried.id, state: "idle" });

      return {
        successors: successors.length,
        before,
        after: (yield* cards).map((card) => card.title),
      };
    }),
  );

  expect(result.successors).toBe(1);
  expect(result.before).toContain("Carried on's script got stuck again");
  expect(result.after).not.toContain("Carried on's script got stuck again");
});

// ---- the user writing to an agent, and who ended it ------------------------

const byAgent = (session: string) => ({
  by: "agent" as const,
  session: SessionId.make(session),
  name: "General",
});

test("what the user writes to an agent goes to its coordinator once, in front of the next message, over a restart, and no agent ends it until it has answered", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const own = yield* coordinatorOf(upkeep);
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });

      yield* sessions.observe({ session: own.id, state: "idle" });
      yield* sessions.say(
        { key: "from-user", session: worker.id, text: "Keep it\nshort" },
        true,
      );
      yield* sessions.say({
        key: "from-agent",
        session: worker.id,
        text: "An agent's words",
      });
      yield* settle;

      const told = () =>
        Effect.map(fixture.delivered, (delivered) =>
          delivered
            .filter((each) => each.session === own.id)
            .map((each) => each.message),
        );

      const unwoken = yield* told();

      const refused = yield* Effect.flip(
        sessions.end({ session: worker.id }, byAgent(own.id)),
      );

      yield* afterRestart(
        Service.use((restarted) =>
          Effect.all([
            restarted.say({ key: "next", session: own.id, text: "Next" }),
            restarted.say({ key: "later", session: own.id, text: "Later" }),
          ]),
        ),
      );

      yield* sessions.observe({ session: worker.id, state: "running" });
      yield* sessions.observe({ session: worker.id, state: "idle" });
      yield* sessions.end(
        { session: worker.id },
        { ...byAgent(own.id), reason: "done with it" },
      );

      return {
        unwoken,
        refused,
        told: yield* told(),
        worker: worker.id,
        ended: (yield* sessions.get({ session: worker.id })).ended,
        rows: (yield* (yield* Log.Service).read({
          kinds: ["session"],
          limit: 20,
        })).entries,
      };
    }),
  );

  expect(result.unwoken).toEqual([]);
  expect(result.refused._tag).toBe("UserUnanswered");
  expect(result.refused).toHaveProperty(
    "message",
    expect.stringContaining("Keep it"),
  );
  // The third is the worker's idle
  expect(result.told).toHaveLength(3);
  expect(result.told[0]).toContain(
    `To Worker (session ${result.worker}):\n> Keep it\n> short`,
  );
  expect(result.told[0]).not.toContain("An agent's words");
  expect(result.told[0]).toEndWith("Next");
  expect(result.told[1]).toBe("Later");
  expect(result.told[2]).not.toContain("Keep it\n> short");
  expect(result.ended).toMatchObject({
    by: "agent",
    name: "General",
    reason: "done with it",
  });

  const row = result.rows.find((entry) => entry.text.startsWith("Ended "));

  expect(row?.text).toBe(
    "Ended builder Worker: General ended it, done with it",
  );
  expect(row?.data).toMatchObject({
    session: result.worker,
    ended: { by: "agent" },
  });
});

test("a coordinator's transcript gives the user's words a message carried apart from what was typed, also after a restart, and one that no longer matches stays whole", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const own = yield* coordinatorOf(upkeep);
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });

      yield* sessions.say(
        { key: "msg_agent", session: worker.id, text: "Keep it\nshort" },
        true,
      );
      yield* sessions.say(
        { key: "msg_next", session: own.id, text: "Next\n\n---" },
        true,
      );
      yield* settle;

      const sent =
        (yield* fixture.delivered).find((each) => each.key === "msg_next")
          ?.message ?? "";

      const at = yield* DateTime.now;

      const read = Effect.fnUntraced(function* (text: string) {
        yield* Ref.set(fixture.transcript, [
          { id: "msg_next", role: "user", text, at },
        ]);

        return (yield* Service.use((each) =>
          each.transcript({ session: own.id, limit: 40 }),
        )).messages[0];
      });

      return {
        sent,
        worker: worker.id,
        split: yield* read(sent),
        changed: yield* read(sent.replace("short", "long")),
        restarted: yield* afterRestart(read(sent)),
      };
    }),
  );

  expect(result.sent).toStartWith("The user wrote to your agents directly.");
  expect(result.split?.text).toBe("Next\n\n---");
  expect(result.split?.told).toEqual([
    { session: result.worker, title: "Worker", text: "Keep it\nshort" },
  ]);
  expect(result.restarted).toEqual(result.split);
  expect(result.changed?.text).toContain("> long");
  expect(result.changed?.told).toBeUndefined();
});

test("an agent says who ended it: the user, or nobody when it's gone from OpenCode, and a run's own takes no messages", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;
      const sessions = yield* Service;
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });
      const gone = yield* begin({ work: (yield* newWork(upkeep)).id });
      const forRun = yield* begin({ run: (yield* queuedRun).id });

      // The user's own archive is never refused
      yield* sessions.say(
        { key: "unanswered", session: worker.id, text: "Wait" },
        true,
      );
      yield* sessions.end({ session: worker.id });
      yield* sessions.observe({ session: gone.id, state: "ended" });

      return {
        user: (yield* sessions.get({ session: worker.id })).ended,
        gone: (yield* sessions.get({ session: gone.id })).ended,
        said: yield* Effect.flip(
          sessions.say({ key: "run", session: forRun.id, text: "Hi" }, true),
        ),
        ran: yield* Effect.flip(
          sessions.command({
            key: "run-command",
            session: forRun.id,
            name: "init",
            text: "",
          }),
        ),
      };
    }),
  );

  expect(result.user).toEqual({ by: "user" });
  expect(result.gone).toEqual({ by: "gone" });
  expect(result.said._tag).toBe("TakesNoMessages");
  expect(result.ran._tag).toBe("TakesNoMessages");
});

test("an OpenCode subagent takes no messages, one Upkeep started under another does, and an agent ends it an hour after a message with no answer", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;
      const sessions = yield* Service;
      const sql = yield* SqlClient.SqlClient;
      const own = yield* coordinatorOf(upkeep);
      const worker = yield* begin({ parent: own.id });
      const sub = yield* begin({ parent: worker.id });

      // With no start of Upkeep's, it's one OpenCode made
      yield* sql`DELETE FROM session_starts WHERE session = ${sub.id}`;

      yield* sessions.say(
        { key: "to-worker", session: worker.id, text: "Stop there" },
        true,
      );

      const said = yield* Effect.flip(
        sessions.say({ key: "to-sub", session: sub.id, text: "Hi" }, true),
      );

      const end = sessions.end({ session: worker.id }, byAgent(own.id));
      const refused = yield* Effect.flip(end);

      yield* TestClock.adjust("61 minutes");
      yield* end;

      return {
        said,
        refused,
        parent: worker.id,
        state: (yield* sessions.get({ session: worker.id })).state,
        marked: [
          (yield* sessions.get({ session: sub.id })).noMessages,
          (yield* sessions.get({ session: worker.id })).noMessages,
        ],
      };
    }),
  );

  expect(result.said).toMatchObject({
    _tag: "TakesNoMessages",
    parent: result.parent,
  });
  expect(result.refused._tag).toBe("UserUnanswered");
  expect(result.state).toBe("ended");
  expect(result.marked).toEqual(["subagent", undefined]);
});

test("a coordinator isn't told what's still on its way to an agent, and a send that fails leaves nothing to tell or to wait for", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const own = yield* coordinatorOf(upkeep);
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });

      yield* Ref.set(fixture.hang, "lost");

      const failing = yield* sessions
        .say({ key: "from-user", session: worker.id, text: "Stop there" }, true)
        .pipe(Effect.flip, Effect.forkChild);

      yield* settle;
      yield* sessions.say({ key: "meanwhile", session: own.id, text: "Next" });
      yield* TestClock.adjust("90 seconds");

      const failed = yield* Fiber.join(failing);

      yield* sessions.say({ key: "after", session: own.id, text: "Later" });
      yield* sessions.end({ session: worker.id }, byAgent(own.id));

      return {
        failed,
        told: (yield* fixture.delivered)
          .filter((each) => each.session === own.id)
          .map((each) => each.message),
        state: (yield* sessions.get({ session: worker.id })).state,
      };
    }),
  );

  expect(result.failed._tag).toBe("NoRunner");
  expect(result.told).toEqual(["Next", "Later"]);
  expect(result.state).toBe("ended");
});

test("a coordinator's fresh start leaves an agent the user wrote to within the hour, and it's ended after", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;
      const sessions = yield* Service;
      const work = yield* Work.Service;
      const own = yield* startFresh("one");
      const item = yield* newWork(upkeep);
      const worker = yield* begin({ work: item.id, parent: own.id });

      yield* sessions.say(
        { key: "from-user", session: worker.id, text: "One more thing" },
        true,
      );
      yield* sessions.observe({ session: worker.id, state: "idle" });
      yield* work.update({ work: item.id, patch: { state: "done" } });
      yield* settle;
      yield* startFresh("two");

      const within = (yield* sessions.get({ session: worker.id })).state;

      yield* TestClock.adjust("62 minutes");
      yield* settle;

      return {
        within,
        after: (yield* sessions.get({ session: worker.id })).state,
      };
    }),
  );

  expect(result).toEqual({ within: "idle", after: "ended" });
});

test("Upkeep leaves a reviewer the user is talking to for an hour after the last message, then ends it", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;

      yield* coordinatorOf(upkeep);

      const reviewer = yield* begin({
        role: "reviewer",
        work: (yield* newWork(upkeep)).id,
      });

      const state = () =>
        Effect.map(sessions.get({ session: reviewer.id }), (now) => now.state);

      yield* sessions.say(
        { key: "ask", session: reviewer.id, text: "Why?" },
        true,
      );
      yield* Ref.set(fixture.transcript, [
        {
          id: "m",
          role: "assistant",
          text: "Because the lock is taken twice. Report: fixed.",
          at: yield* DateTime.now,
        },
      ]);
      yield* sessions.observe({ session: reviewer.id, state: "running" });
      yield* sessions.observe({ session: reviewer.id, state: "idle" });

      const answered = yield* state();

      yield* TestClock.adjust("50 minutes");
      yield* settle;

      const within = yield* state();

      yield* TestClock.adjust("15 minutes");
      yield* settle;

      return {
        answered,
        within,
        after: (yield* sessions.get({ session: reviewer.id })).ended,
      };
    }),
  );

  expect(result.answered).toBe("idle");
  expect(result.within).toBe("idle");
  expect(result.after).toEqual({ by: "upkeep", reason: "its report is in" });
});

// ---- sleeping coordinators --------------------------------------------

const refusal = (coordinator: CoordinatorId) =>
  Coordinators.Service.use((coordinators) =>
    coordinators.sleep({ coordinator }).pipe(
      Effect.as("slept"),
      Effect.catchTag("CannotSleep", (error) => Effect.succeed(error.reason)),
    ),
  );

/** Upkeep with its own session, put to sleep. */
const asleep = Effect.gen(function* () {
  const own = yield* coordinatorOf(upkeep);

  yield* settle;
  yield* Coordinators.Service.use((coordinators) =>
    coordinators.sleep({ coordinator: upkeep }),
  );

  return own;
});

const upkeepNow = Effect.gen(function* () {
  const coordinators = yield* Coordinators.Service;
  const sessions = yield* Service;
  const record = yield* coordinators.get({ coordinator: upkeep });

  return {
    record,
    session:
      record.session === undefined
        ? undefined
        : yield* sessions.get({ session: record.session }),
  };
});

test("general, home and a coordinator with something going on don't sleep", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const hooks = yield* CoordinatorHooks;
      const sql = yield* SqlClient.SqlClient;

      const never = yield* refusal(upkeep);

      yield* coordinatorOf(general);
      yield* coordinatorOf(kestrel);
      yield* coordinatorOf(upkeep);

      const ofGeneral = yield* refusal(general);

      yield* hooks.registerHome(Effect.succeed(kestrel));

      const ofHome = yield* refusal(kestrel);

      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });
      const working = yield* refusal(upkeep);

      yield* askedFirst(worker.id, "Push");
      yield* settle;

      // Only the permission is left
      yield* sql`UPDATE sessions SET state = 'ended' WHERE id = ${worker.id}`;

      const asked = yield* refusal(upkeep);

      return {
        never,
        ofGeneral,
        ofHome,
        working,
        asked,
        record: (yield* upkeepNow).record,
      };
    }),
  );

  expect(result.never).toBe("not-running");
  expect(result.ofGeneral).toBe("general");
  expect(result.ofHome).toBe("home");
  expect(result.working).toBe("live-workers");
  expect(result.asked).toBe("open-permissions");
  expect(result.record.asleepAt).toBeUndefined();
});

test("a sleeping coordinator keeps its archived session, and a wake to it or to the coordinator starts one once", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sessions = yield* Service;
      const hooks = yield* CoordinatorHooks;
      const own = yield* asleep;

      const slept = yield* upkeepNow;
      const stops = yield* fixture.stops;
      const startsBefore = (yield* fixture.started).length;

      yield* Effect.all(
        [
          sessions.wake({
            session: own.id,
            reason: "reply",
            message: "By its session",
          }),
          hooks.wake({
            coordinator: upkeep,
            reason: "ask",
            message: "By its name",
          }),
        ],
        { concurrency: "unbounded" },
      );
      yield* settle;

      return {
        own,
        slept,
        stops,
        starts: (yield* fixture.started).length - startsBefore,
        woken: yield* upkeepNow,
        said: [
          ...(yield* fixture.prompts),
          ...(yield* fixture.delivered).map((delivery) => delivery.message),
        ].join("\n"),
      };
    }),
  );

  expect(result.slept.record.session).toBe(result.own.id);
  expect(result.slept.record.asleepAt).toBeDefined();
  expect(result.slept.session).toMatchObject({
    state: "ended",
    ended: { by: "upkeep", reason: "sleeping (idle)" },
  });
  expect(result.stops).toContain(result.own.id);
  expect(result.starts).toBe(1);
  expect(result.woken.record.asleepAt).toBeUndefined();
  expect(result.woken.session?.replaces).toBe(result.own.id);
  expect(result.said).toContain("By its session");
  expect(result.said).toContain("By its name");
});

test("a permission for a sleeping coordinator wakes it rather than going to General", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;

      yield* coordinatorOf(general);

      const own = yield* asleep;
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });

      yield* askedFirst(worker.id, "Push while asleep");
      yield* settle;

      return {
        own,
        woken: yield* upkeepNow,
        prompts: yield* fixture.prompts,
      };
    }),
  );

  expect(result.woken.record.asleepAt).toBeUndefined();
  expect(result.woken.session?.replaces).toBe(result.own.id);
  expect(result.prompts.at(-1)).toContain("Push while asleep");
});

test("an answer for a sleeping coordinator wakes it rather than going to General", async () => {
  const result = await run(
    Effect.gen(function* () {
      const fixture = yield* ready;
      const sql = yield* SqlClient.SqlClient;
      const held = yield* Held.Service;

      yield* coordinatorOf(general);
      const own = yield* coordinatorOf(upkeep);
      const worker = yield* begin({ work: (yield* newWork(upkeep)).id });
      const ask = yield* permission(worker.id, "Push later");

      yield* settle;

      // Its asker gone, and the permission still the user's to answer
      yield* sql`UPDATE sessions SET state = 'ended' WHERE id = ${worker.id}`;
      yield* Coordinators.Service.use((coordinators) =>
        coordinators.sleep({ coordinator: upkeep }),
      );
      yield* held.answer({
        held: ask.id,
        choice: "allow-for",
        scope: "these-repos",
        from: "dashboard",
      });
      yield* settle;

      return {
        own,
        woken: yield* upkeepNow,
        told: (yield* fixture.delivered).filter((delivery) =>
          delivery.message.startsWith("The user allowed"),
        ),
      };
    }),
  );

  expect(result.woken.session?.replaces).toBe(result.own.id);
  expect(result.told.map((delivery) => delivery.session)).toEqual([
    result.woken.record.session ?? "",
  ]);
});

test("an area coordinator idle for 15 minutes with nothing going on is put to sleep", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const coordinators = yield* Coordinators.Service;
      const director = yield* coordinatorOf(general);
      const own = yield* coordinatorOf(upkeep);
      const other = yield* coordinatorOf(kestrel);

      yield* begin({ work: (yield* newWork(kestrel)).id });
      yield* settle;
      yield* idleSince([director.id, own.id, other.id]);

      // Idle since long before: only the sweep's own 3 minutes pass
      yield* TestClock.adjust("15 minutes");
      yield* settle;

      const asleepNow = (yield* coordinators.list())
        .filter((each) => each.asleepAt !== undefined)
        .map((each) => each.id);

      return { asleepNow };
    }),
  );

  expect(result.asleepNow).toEqual([upkeep]);
});

test("a coordinator only just idle stays awake", async () => {
  const result = await run(
    Effect.gen(function* () {
      yield* ready;

      const own = yield* coordinatorOf(upkeep);

      yield* TestClock.adjust("20 minutes");
      yield* idleSince(
        [own.id],
        undefined,
        DateTime.formatIso(yield* DateTime.now),
      );
      yield* TestClock.adjust("9 minutes");
      yield* settle;

      return yield* upkeepNow;
    }),
  );

  expect(result.record.asleepAt).toBeUndefined();
});
