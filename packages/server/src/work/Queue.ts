/**
 * `work.queue`: each row's group and its reasons, picked from facts. Every
 * service the facts come from is read as it is now; nothing is stored.
 */
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import * as GitHub from "@upkeep/api/github/Service";
import type { ShepherdPr } from "@upkeep/api/github/Schema";
import type { Held } from "@upkeep/api/held/Schema";
import * as HeldService from "@upkeep/api/held/Service";
import type {
  CoordinatorId,
  InboxThreadId,
  RepoSlug,
  RunId,
  SessionId,
  WorkId,
} from "@upkeep/api/ids";
import { type Thread, Waiting } from "@upkeep/api/inbox/Schema";
import * as Inbox from "@upkeep/api/inbox/Service";
import type { Machine } from "@upkeep/api/machines/Schema";
import * as Machines from "@upkeep/api/machines/Service";
import type { PullRequestItem, Section } from "@upkeep/api/pull-requests";
import { Fired, type Run } from "@upkeep/api/runs/Schema";
import * as Runs from "@upkeep/api/runs/Service";
import {
  waitsForRoom,
  type Session,
  type SessionState,
} from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import {
  type Agent,
  type Group,
  groups,
  type Queue,
  Reason,
  type Row,
} from "@upkeep/api/work/Queue";
import { Link, Speaker, type State, type Work } from "@upkeep/api/work/Schema";
import * as WorkService from "@upkeep/api/work/Service";
import { DateTime, Duration, Effect, Option, Order, Struct } from "effect";
import { SqlClient } from "effect/sql";
import { threadAddresses } from "../inbox/address.ts";
import { Finished } from "../inbox/waiting.ts";
import { PullRequests } from "../pull-requests/PullRequests.ts";
import { blockers, inQueue } from "./order.ts";

/** How long done work stays in the queue. */
const doneFor = Duration.hours(24);

const live: ReadonlyArray<SessionState> = [
  "starting",
  "running",
  "waiting",
  "idle",
  "compacting",
];

const busy: ReadonlySet<SessionState> = new Set([
  "starting",
  "running",
  "compacting",
]);

const needsUser: ReadonlySet<Section> = new Set([
  "needs-you",
  "approve",
  "decide",
  "review",
]);

const onOthers: ReadonlySet<Section> = new Set([
  "waiting",
  "stale",
  "watching",
]);

const byState: Readonly<Record<State, Group>> = {
  todo: "queued",
  "in-progress": "nobody",
  review: "nobody",
  backlog: "backlog",
  done: "done",
};

export interface Facts {
  readonly work: ReadonlyArray<Work>;
  /** Open items only. */
  readonly held: ReadonlyArray<
    Pick<Held, "id" | "about" | "title" | "createdAt">
  >;
  /** Sessions that haven't ended. */
  readonly sessions: ReadonlyArray<
    Pick<
      Session,
      | "id"
      | "title"
      | "role"
      | "owner"
      | "state"
      | "machine"
      | "activity"
      | "queued"
      | "stateSince"
      | "startedAt"
    >
  >;
  readonly runs: ReadonlyArray<
    Pick<
      Run,
      | "id"
      | "automation"
      | "state"
      | "step"
      | "machine"
      | "startedAt"
      | "queuedAt"
    > & { readonly steps: ReadonlyArray<Pick<Run["steps"][number], "_tag">> }
  >;
  /** The work of the session that started a run by hand. */
  readonly startedFor: ReadonlyMap<RunId, WorkId>;
  readonly pulls: ReadonlyArray<
    Pick<
      PullRequestItem,
      | "kind"
      | "repo"
      | "number"
      | "url"
      | "section"
      | "hidden"
      | "hiddenForever"
      | "changedAt"
    >
  >;
  readonly shepherd: ReadonlyArray<
    Pick<ShepherdPr, "repo" | "number" | "state" | "addedAt">
  >;
  readonly waiting: Waiting;
  /** Every Inbox thread Upkeep sent in, with the work each names. */
  readonly threads: ReadonlyArray<Pick<Thread, "id" | "work">>;
  readonly finished: ReadonlyMap<InboxThreadId, DateTime.Utc>;
  readonly machines: ReadonlyArray<Pick<Machine, "id" | "connected">>;
  /** The coordinator of each session that wrote a status. */
  readonly speakers: ReadonlyMap<SessionId, Coordinator["id"]>;
  readonly now: DateTime.Utc;
}

const sameItem = (
  a: { readonly repo: RepoSlug; readonly number: number | null },
  b: { readonly repo: RepoSlug; readonly number: number },
) => a.repo === b.repo && a.number === b.number;

const sinceOf = (session: Pick<Session, "stateSince" | "startedAt">) =>
  session.stateSince ?? session.startedAt;

const rowOf = (
  facts: Facts,
  work: Work,
  blockedBy: Work | undefined,
): Row | undefined => {
  const away = new Set(
    facts.machines.filter((each) => !each.connected).map((each) => each.id),
  );

  const linkedRuns = new Set(
    work.links.filter(Link.guards.Run).map((link) => link.run),
  );

  const linkedSessions = new Set(
    work.links.filter(Link.guards.Session).map((link) => link.session),
  );

  const pullLinks = work.links.filter(Link.guards.PullRequest);
  const itemLinks = [...pullLinks, ...work.links.filter(Link.guards.Issue)];

  const runs = facts.runs.filter(
    (run) =>
      linkedRuns.has(run.id) ||
      facts.startedFor.get(run.id) === work.id ||
      facts.sessions.some(
        (each) => each.owner.run === run.id && each.owner.work === work.id,
      ),
  );

  const runIds = new Set(runs.map((run) => run.id));

  const sessions = facts.sessions.filter(
    (each) =>
      each.role !== "coordinator" &&
      (each.owner.work === work.id ||
        linkedSessions.has(each.id) ||
        (each.owner.run !== undefined && runIds.has(each.owner.run))),
  );

  const sessionIds = new Set(sessions.map((each) => each.id));

  const items = facts.pulls.filter(
    (item) =>
      item.kind === "pull" && pullLinks.some((link) => sameItem(item, link)),
  );

  const linkedThreads = [
    ...(work.thread === undefined ? [] : [work.thread]),
    ...work.links.filter(Link.guards.Thread).map((link) => link.thread),
    ...facts.threads
      .filter((each) => each.work === work.id)
      .map((each) => each.id),
  ];

  const waitingThreads = Waiting.guards.Known(facts.waiting)
    ? facts.waiting.threads.filter(
        (each) => each.work === work.id || linkedThreads.includes(each.thread),
      )
    : [];

  const pullReasons = (group: Group, sections: ReadonlySet<Section>) =>
    items
      .filter(
        (item) =>
          sections.has(item.section) &&
          // One the user hid no longer asks them for anything
          (group === "waiting" || !(item.hidden || item.hiddenForever)),
      )
      .flatMap((item) =>
        item.number === null
          ? []
          : [
              Reason.cases.PullRequest.make({
                group,
                since: DateTime.makeUnsafe(item.changedAt),
                repo: item.repo,
                number: item.number,
                url: item.url,
                section: item.section,
              }),
            ],
      );

  const asking = [
    ...facts.held
      .filter(
        ({ about }) =>
          about.work === work.id ||
          (about.session !== undefined && sessionIds.has(about.session)) ||
          itemLinks.some(
            (link) => link.repo === about.repo && link.number === about.number,
          ),
      )
      .map((item) =>
        Reason.cases.Held.make({
          group: "waiting-on-you",
          since: item.createdAt,
          held: item.id,
          title: item.title,
        }),
      ),
    ...sessions
      .filter((each) => each.state === "waiting" && each.queued !== true)
      .map((each) =>
        Reason.cases.WorkerAsks.make({
          group: "waiting-on-you",
          since: sinceOf(each),
          session: each.id,
          role: each.role,
        }),
      ),
    ...waitingThreads.map((each) =>
      Reason.cases.Thread.make({
        group: "waiting-on-you",
        since: each.since,
        thread: each.thread,
        computer: each.computer,
        questions: each.questions,
        stopped: each.stopped,
      }),
    ),
    ...pullReasons("waiting-on-you", needsUser),
  ];

  const runReason = (run: Facts["runs"][number], group: Group) => {
    const step = run.step === undefined ? undefined : run.steps[run.step]?._tag;

    return Reason.cases.Run.make({
      group,
      since: run.startedAt ?? run.queuedAt,
      run: run.id,
      automation: run.automation,
      state: run.state,
      ...(step !== undefined && { step }),
      ...(group === "waiting" &&
        run.machine !== undefined &&
        away.has(run.machine) && { away: run.machine }),
    });
  };

  const going = (run: Facts["runs"][number]) =>
    run.state === "leased" || run.state === "running";

  const working = [
    ...sessions
      .filter((each) => busy.has(each.state) && !waitsForRoom(each))
      .map((each) =>
        Reason.cases.Worker.make({
          group: "working",
          since: sinceOf(each),
          session: each.id,
          role: each.role,
          state: each.state,
        }),
      ),
    ...runs.filter(going).map((run) => runReason(run, "working")),
  ];

  const waitsFor = [
    ...sessions
      .filter(
        (each) =>
          waitsForRoom(each) ||
          (each.queued !== true &&
            away.has(each.machine) &&
            each.state !== "idle"),
      )
      .map((each) =>
        Reason.cases.Machine.make({
          group: "waiting",
          since: sinceOf(each),
          session: each.id,
          machine: each.machine,
          queued: each.queued === true,
        }),
      ),
    ...runs
      .filter((run) => !going(run))
      .map((run) => runReason(run, "waiting")),
    ...pullReasons("waiting", onOthers),
    ...facts.shepherd
      .filter(
        (each) =>
          each.state !== "stopped" &&
          pullLinks.some((link) => sameItem(each, link)),
      )
      .map((each) =>
        Reason.cases.Shepherd.make({
          group: "waiting",
          since: each.addedAt,
          repo: each.repo,
          number: each.number,
          state: each.state,
        }),
      ),
    ...(blockedBy === undefined
      ? []
      : [
          Reason.cases.Blocked.make({
            group: "waiting",
            since: blockedBy.createdAt,
            work: blockedBy.id,
            title: blockedBy.title,
          }),
        ]),
    ...(work.status?.until !== undefined &&
    DateTime.isGreaterThan(work.status.until, facts.now)
      ? [
          Reason.cases.Until.make({
            group: "waiting",
            since: work.status.at,
            until: work.status.until,
          }),
        ]
      : []),
  ];

  // Done work waits on nothing: only what asks or runs still brings it up
  const reasons: ReadonlyArray<Reason> = [
    ...asking,
    ...working,
    ...(work.state === "done" ? [] : waitsFor),
  ];

  if (
    reasons.length === 0 &&
    work.state === "done" &&
    (work.doneAt === undefined ||
      DateTime.isLessThan(
        work.doneAt,
        DateTime.subtractDuration(facts.now, doneFor),
      ))
  )
    return undefined;

  const first = reasons[0];
  const group = first?.group ?? byState[work.state];

  const on: ReadonlyArray<Agent> = sessions.map((each) => ({
    session: each.id,
    title: each.title,
    role: each.role,
    state: each.state,
    machine: each.machine,
    ...(each.activity !== undefined && { activity: each.activity }),
    ...(each.queued !== undefined && { queued: each.queued }),
    since: sinceOf(each),
  }));

  // The one that asks, else an open one before a done one, then the newest: ids sort by time
  const thread =
    waitingThreads[0]?.thread ??
    linkedThreads.toSorted(
      Order.combine(
        Order.mapInput(Order.Number, (id: InboxThreadId) =>
          facts.finished.has(id) ? 1 : 0,
        ),
        Order.flip(Order.String),
      ),
    )[0];

  const pull =
    reasons.find(Reason.isAnyOf(["PullRequest", "Shepherd"])) ??
    pullLinks.at(-1);

  const session =
    reasons.find(Reason.isAnyOf(["WorkerAsks", "Worker"]))?.session ??
    on[0]?.session;

  const threadDone =
    thread === undefined || waitingThreads.length > 0
      ? undefined
      : facts.finished.get(thread);

  const by = work.status?.by;

  const saidBy =
    by !== undefined && Speaker.guards.Agent(by) && by.session !== undefined
      ? facts.speakers.get(by.session)
      : undefined;

  return {
    work,
    group,
    reasons,
    on,
    since:
      first === undefined
        ? (work.doneAt ?? work.updatedAt)
        : reasons.reduce(
            (found, each) =>
              each.group === group && DateTime.isLessThan(each.since, found)
                ? each.since
                : found,
            first.since,
          ),
    ...(thread !== undefined && { thread }),
    ...(pull !== undefined && {
      pull: { repo: pull.repo, number: pull.number },
    }),
    ...(session !== undefined && { session }),
    ...(threadDone !== undefined && { threadDone }),
    ...(saidBy !== undefined && { saidBy }),
  };
};

export const queueOf = (facts: Facts): Queue => {
  const blocked = blockers(facts.work);

  const rows = inQueue(facts.work).flatMap(
    (work) => rowOf(facts, work, blocked.get(work.id)) ?? [],
  );

  const counts = {
    "waiting-on-you": 0,
    working: 0,
    waiting: 0,
    queued: 0,
    nobody: 0,
    backlog: 0,
    done: 0,
  };

  for (const row of rows) counts[row.group] += 1;

  return {
    rows: groups.flatMap((group) => {
      const own = rows.filter((row) => row.group === group);

      return group === "done"
        ? own.toSorted(
            (a, b) =>
              DateTime.toEpochMillis(b.since) - DateTime.toEpochMillis(a.since),
          )
        : own;
    }),
    counts,
    inbox: Waiting.guards.Known(facts.waiting) ? "seen" : "unknown",
    at: facts.now,
  };
};

/** Takes the services, and gives the read that makes the queue as it is now. */
export const reader = Effect.gen(function* () {
  const work = yield* WorkService.Service;
  const held = yield* HeldService.Service;
  const sessions = yield* Sessions.Service;
  const runs = yield* Runs.Service;
  const pulls = yield* PullRequests;
  const github = yield* GitHub.Service;
  const inbox = yield* Inbox.Service;
  const finished = yield* Finished;
  const machines = yield* Machines.Service;
  const sql = yield* SqlClient.SqlClient;

  return Effect.gen(function* () {
    const found = new Map<SessionId, Option.Option<Session>>();

    const sessionOf = Effect.fnUntraced(function* (session: SessionId) {
      const by =
        found.get(session) ??
        (yield* sessions.get({ session }).pipe(Effect.option));

      found.set(session, by);

      return by;
    });

    const all = yield* work.list({});
    const open = yield* sessions.list({ states: live });
    const queued = yield* runs.list({});

    const startedFor = new Map<RunId, WorkId>();

    for (const run of queued) {
      if (!Fired.guards.ByHand(run.fired) || run.fired.session === undefined)
        continue;

      const by = yield* sessionOf(run.fired.session);
      const owned = Option.getOrUndefined(by)?.owner.work;

      if (owned !== undefined) startedFor.set(run.id, owned);
    }

    const speakers = new Map<SessionId, CoordinatorId>();

    for (const { status } of all) {
      if (
        status === undefined ||
        !Speaker.guards.Agent(status.by) ||
        status.by.session === undefined
      )
        continue;

      const by = yield* sessionOf(status.by.session);

      if (Option.isSome(by))
        speakers.set(by.value.id, by.value.owner.coordinator);
    }

    const queue = queueOf({
      work: all,
      held: yield* held.list({ states: ["open"] }),
      sessions: open,
      runs: queued,
      startedFor,
      pulls: (yield* pulls.list).items,
      shepherd: yield* github.shepherdList({}),
      waiting: yield* inbox.waiting(),
      threads: yield* inbox.threads({}),
      finished: yield* finished,
      machines: yield* machines.list(),
      speakers,
      now: yield* DateTime.now,
    });

    const primary = (yield* inbox.doors()).find((each) => each.primary);

    const addresses = yield* threadAddresses(
      queue.rows.flatMap((row) => row.thread ?? []),
      primary?.machine,
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie);

    return Struct.assign(queue, {
      rows: queue.rows.map((row) => {
        const inboxUrl =
          row.thread === undefined ? undefined : addresses.get(row.thread);

        return inboxUrl === undefined ? row : Struct.assign(row, { inboxUrl });
      }),
    });
  });
});
