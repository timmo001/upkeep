/**
 * Brings Upkeep's agents back when you answer them in the Plannotator Inbox,
 * keeps the coordinators' workers and sessions awake across idle stalls and
 * OpenCode restarts, and wakes a coordinator over OpenCode's API when a
 * worker moves or you reply in the Inbox.
 *
 * One watcher handles both:
 * - Every 15 seconds it reads this machine's OpenCode service, Herdr panes
 *   (here, and on remote machines linked to open tasks) and the server's open
 *   tasks, and takes what it last heard of headless workers on other
 *   machines, which it follows by their events through the server rather
 *   than reading them. It persists which OpenCode sessions were working so a restart
 *   doesn't leave them stranded, nudges idle-but-unfinished workers in place
 *   in their own session (never starting a new one), tells you in the Inbox
 *   when a nudge doesn't take, and prompts a coordinator session over
 *   OpenCode's API when a worker moves to blocked, done, failed or gone, or
 *   when you reply in the Inbox: the coordinator linked to that task, else
 *   the newest one. On each pass it also starts the check-ins due on long
 *   turns, beside the pass, and sends the server their latest verdicts.
 * - Every minute it also checks Inbox threads for finished runs left for you
 *   (heals, changes and other agent runs) whose session worked here, resuming
 *   them in their worktree when you replied.
 */
import { Api, Client, type Domain } from "@upkeep/api";
import {
  Clock,
  Config,
  Effect,
  FileSystem,
  Option,
  Ref,
  Schedule,
  Schema,
} from "effect";
import type { HttpClient } from "effect/http";
import { reason } from "./Failure";
import * as InboxTell from "./InboxTell";
import { signed } from "./jobs/agent";
import { run } from "./jobs/bump";
import * as Settings from "./settings";
import * as CheckIns from "./workers/CheckIns";
import { layer as herdrLayer } from "./workers/Herdr";
import * as Follow from "./workers/Follow";
import { Panes, type PaneWorker } from "./workers/Panes";
import * as Remote from "./workers/Remote";
import * as Watch from "./workers/Watch";

/** How far back runs left for you are looked at. */
const lookBackMillis = 14 * 24 * 60 * 60 * 1000;

/** How often finished runs left for you are checked for Inbox replies. */
const runCheckMillis = 60_000;

/** A session's Inbox threads, as `plannotator inbox call read_thread` lists them. */
const Threads = Schema.fromJsonString(
  Schema.Struct({
    threads: Schema.Array(
      Schema.Struct({
        thread_id: Schema.String,
        subject: Schema.optionalKey(Schema.NullOr(Schema.String)),
        unread: Schema.optionalKey(Schema.Boolean),
        tagged_you: Schema.optionalKey(Schema.Boolean),
        last_person_message_id: Schema.optionalKey(
          Schema.NullOr(Schema.String),
        ),
      }),
    ),
  }),
);

/** Projects registered in this machine's Plannotator Inbox. */
const InboxProjects = Schema.fromJsonString(
  Schema.Struct({
    projects: Schema.Array(
      Schema.Struct({
        root: Schema.String,
      }),
    ),
  }),
);

/** Ephemeral job-run worktree folders that never hold coordinator threads. */
const ephemeralProject = /\/upkeep-agent-(?:heal|survey|wiki)-/;

/** What a run's agent is told when it's resumed for your answer. */
const resumePrompt = (run: string) =>
  [
    "The person has answered you in the Plannotator Inbox. Your session had ended, so Upkeep resumed it for you to carry on.",
    "Load the `plannotator` skill, list your threads with the `plannotator_inbox` tool's read_thread, and read each one marked unread for their reply.",
    "Your checkout may be behind: fetch origin and check its default branch before you change anything.",
    "Then do what they decided, running the repository's checks and pushing as the work asked, and reply in the same thread with what you did. Ask there again if you still need something only they can decide, and end your turn.",
    `Upkeep shows run ${run} as needing them until it's dismissed. Once the work is done and nothing waits on them any more, dismiss it with Upkeep's \`dismiss\` tool or \`upkeep dismiss ${run}\`, and say so in the thread.`,
  ].join(" ");

/** A run left for you whose session worked here, in a worktree still here. */
const waitingHere = Effect.fnUntraced(function* (
  runs: ReadonlyArray<Domain.Run>,
) {
  const fs = yield* FileSystem.FileSystem;

  const candidates = runs.flatMap((run) =>
    run.attention &&
    run.finishedAt !== null &&
    run.session !== null &&
    run.session !== undefined
      ? [
          {
            run: run.id,
            session: run.session.session,
            directory: run.session.directory,
          },
        ]
      : [],
  );

  // A session left for you twice shows once, with its newest run
  const latest = new Map(
    candidates
      .toReversed()
      .map((waiting) => [waiting.session, waiting] as const),
  );

  return yield* Effect.filter(
    [...latest.values()],
    ({ directory }) =>
      fs.exists(directory).pipe(Effect.orElseSucceed(() => false)),
    { concurrency: 4 },
  );
});

/** The variable Plannotator's Resume starts OpenCode with, naming the session. */
const plannotatorResumed = "PLANNOTATOR_INBOX_LAUNCHED_SESSION";

/**
 * The variable on Plannotator's shared OpenCode server (since 0.29.32), naming
 * the file that lists the sessions it runs, instead of one session.
 */
const plannotatorWatchList = "PLANNOTATOR_INBOX_LAUNCHED_WATCH";

/** That file: `{ "sessions": [...] }`, rewritten as sessions join and leave. */
const WatchList = Schema.fromJsonString(
  Schema.Struct({ sessions: Schema.Array(Schema.String) }),
);

/**
 * Whether a process here already runs the session: one naming it in its
 * arguments, such as `opencode run --session <id>` in a terminal, or one
 * Plannotator's Resume button started for it, alone or on its shared server.
 * Two at once would interleave in one session. Without a /proc to read, it
 * can't tell, and says no.
 */
export const runningHere = (session: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const pids = (yield* fs.readDirectory("/proc")).filter((name) =>
      /^\d+$/.test(name),
    );

    const names = Effect.fnUntraced(function* (pid: string) {
      const args = (yield* fs.readFileString(`/proc/${pid}/cmdline`)).split(
        "\0",
      );

      if (args.includes(session) || args.includes(`--session=${session}`)) {
        return true;
      }

      // Another user's environment can't be read, and isn't Plannotator's
      const env = yield* fs
        .readFileString(`/proc/${pid}/environ`)
        .pipe(Effect.orElseSucceed(() => ""));

      const vars = env.split("\0");

      if (vars.includes(`${plannotatorResumed}=${session}`)) return true;

      const list = vars
        .find((line) => line.startsWith(`${plannotatorWatchList}=`))
        ?.slice(plannotatorWatchList.length + 1);

      if (list === undefined || list === "") return false;

      // A list gone or unreadable lists nothing: its server has ended
      return yield* fs.readFileString(list).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(WatchList)),
        Effect.map(({ sessions }) => sessions.includes(session)),
        Effect.orElseSucceed(() => false),
      );
    });

    const found = yield* Effect.forEach(
      pids,
      // A process that ended while it was read runs nothing
      (pid) => names(pid).pipe(Effect.orElseSucceed(() => false)),
      { concurrency: 16 },
    );

    return found.includes(true);
  }).pipe(Effect.orElseSucceed(() => false));

/** List unread replies in one Inbox project for `session`, without marking any read. */
const unreadThreadsIn = Effect.fnUntraced(function* (
  session: string,
  directory: string,
) {
  const listed = yield* run(
    "plannotator",
    [
      "inbox",
      "call",
      "--session",
      session,
      "read_thread",
      // An archived thread still counts: you may archive one to clear your
      // list while the agent hasn't read your answer
      JSON.stringify({ project_path: directory, include_resolved: true }),
    ],
    { cwd: directory, trusted: "" },
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Threads)));

  return listed.threads.flatMap((thread) =>
    (thread.unread === true || thread.tagged_you === true) &&
    thread.last_person_message_id !== null &&
    thread.last_person_message_id !== undefined
      ? [
          {
            threadId: thread.thread_id,
            subject: thread.subject ?? null,
            replyId: thread.last_person_message_id,
          },
        ]
      : [],
  );
});

/**
 * Your latest reply the session hasn't read, as its message ID, or none.
 * The Inbox files threads by project, found from the run's worktree.
 */
export const unreadReply = Effect.fnUntraced(function* (
  session: string,
  directory: string,
) {
  const unread = yield* unreadThreadsIn(session, directory);
  const replies = unread.map((item) => item.replyId);

  // Message IDs sort by time, so the newest is the last
  return Option.fromNullishOr(replies.toSorted().at(-1));
});

/**
 * Unread Inbox replies in the threads each coordinator sent in, across their
 * own folders and every non-ephemeral project registered in this machine's
 * Inbox. `Watch.routeReplies` picks which coordinator each thread wakes. The
 * threads of `former` sessions, coordinators that are archived now, are read
 * too, since a thread only they sent in would otherwise wake nobody.
 */
const coordinatorsUnreadReplies = Effect.fnUntraced(function* (
  coordinators: ReadonlyArray<Watch.CoordinatorSession>,
  former: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const roots = new Set<string>();

  for (const { directory } of coordinators) {
    if (directory !== null && directory.trim() !== "") roots.add(directory);
  }

  const listed = yield* run("plannotator", ["inbox", "projects", "--json"], {
    cwd: coordinators[0]?.directory ?? process.cwd(),
    trusted: "",
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(InboxProjects)),
    Effect.orElseSucceed(() => ({ projects: [] })),
  );

  for (const project of listed.projects) {
    if (!ephemeralProject.test(project.root)) roots.add(project.root);
  }

  const existing = yield* Effect.filter(
    [...roots],
    (root) => fs.exists(root).pipe(Effect.orElseSucceed(() => false)),
    { concurrency: 4 },
  );

  return yield* Effect.forEach(
    [...coordinators.map((one) => one.session), ...former],
    (session) =>
      Effect.forEach(
        existing,
        (root) =>
          unreadThreadsIn(session, root).pipe(Effect.orElseSucceed(() => [])),
        { concurrency: 4 },
      ).pipe(
        Effect.map((found): Watch.CoordinatorUnread => ({
          coordinator: session,
          replies: found.flat(),
        })),
      ),
  );
});

/**
 * Follow the coordinator's workers and session, nudging quiet ones in place
 * and waking the coordinator on state changes or Inbox replies, plus resume
 * finished runs left for you when you reply in the Inbox.
 */
export const follow = Effect.gen(function* () {
  const client = yield* Client;
  const panes = yield* Panes;

  // The reply each run session was last resumed for, and the run sessions running now
  const handled = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
  const running = yield* Ref.make<ReadonlySet<string>>(new Set());
  const lastRunCheck = yield* Ref.make(0);

  // Worker and coordinator watcher state
  const memoryRef = yield* Ref.make<Watch.WatcherMemory>(Watch.emptyMemory);

  const persistedRef = yield* Ref.make<Watch.PersistedState>(
    yield* Watch.loadPersisted,
  );

  const lastTasksRef = yield* Ref.make<ReadonlyArray<Domain.Task>>([]);

  // The latest check-in on each long turn, and the set the server last took
  const checkInsRef = yield* Ref.make<ReadonlyMap<string, Domain.CheckIn>>(
    new Map(),
  );

  const sentCheckIns = yield* Ref.make<string | null>(null);

  const home = yield* Config.String("HOME").pipe(Config.withDefault("/"));

  /**
   * Check in on one long turn, beside the watcher's passes: keep its status,
   * and wake its owner when it looks stuck, the coordinator, or else you
   * through Needs you once the check-ins are sent.
   */
  const runCheckIn = Effect.fnUntraced(
    function* (
      client: HttpClient.HttpClient,
      due: Watch.CheckInDue,
      coordinators: ReadonlyArray<Watch.CoordinatorSession>,
      settings: Settings.Settings["checkIns"],
      now: number,
      servicePid: number | null,
    ) {
      const { turn } = due;
      const label = turn.title ?? turn.session;
      const previous = (yield* Ref.get(checkInsRef)).get(turn.session);
      const minutes = Math.round((now - turn.since) / 60_000);

      const verdict = yield* CheckIns.checkIn(
        client,
        due,
        previous === undefined
          ? null
          : { at: previous.at, status: previous.status },
        now,
        settings,
        home,
        servicePid,
      );

      if (verdict === null) {
        yield* Effect.logWarning(
          `Checked in on ${label} (${turn.session}) after ${minutes} minutes, but got no verdict`,
        );

        return;
      }

      const { checkIn, wake } = Watch.checkInOutcome(
        turn,
        verdict,
        coordinators,
        now,
      );

      yield* Effect.logInfo(
        `Checked in on ${label} (${turn.session}) after ${minutes} minutes: ${verdict.stuck ? "stuck" : "fine"}, ${verdict.status}`,
      );

      if (wake !== null) {
        yield* Watch.promptSession(client, wake.session, wake.prompt).pipe(
          Effect.tap(() =>
            Effect.logInfo(
              `Woke coordinator ${wake.session}: ${turn.session} looks stuck`,
            ),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning(
              `Couldn't wake coordinator ${wake.session} about ${turn.session}: ${reason(cause)}`,
            ),
          ),
        );
      }

      yield* Ref.update(checkInsRef, (before) =>
        new Map(before).set(turn.session, checkIn),
      );
    },
    (effect, _client, due) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Couldn't check in on ${due.turn.session}: ${reason(cause)}`,
          ),
        ),
      ),
  );

  /**
   * Send the server the check-ins on the turns still running, when they
   * changed, so a turn that ended stops showing its status and settles.
   */
  const sendCheckIns = Effect.fnUntraced(function* (
    running: ReadonlyArray<Watch.RunningTurn>,
  ) {
    const live = new Set(running.map((turn) => turn.session));

    const kept = yield* Ref.updateAndGet(
      checkInsRef,
      (before) => new Map([...before].filter(([session]) => live.has(session))),
    );

    const checkIns = [...kept.values()];

    const key = JSON.stringify(
      checkIns.map((one) => `${one.session}@${one.at}`).toSorted(),
    );

    if ((yield* Ref.get(sentCheckIns)) === key) return;

    yield* client.work.putCheckIns({ payload: { checkIns } });
    yield* Ref.set(sentCheckIns, key);
  });

  // The coordinators' headless workers on other machines, started there or
  // taken on, followed by their events through the server rather than read
  // on every pass
  const remote = Remote.remote((machine, op, body) =>
    client.work
      .machineWorkers({ params: { machine, op }, payload: { body } })
      .pipe(
        Effect.map((answer) => answer.body),
        Effect.mapError((error) => ({
          message: error.message,
          offline: error instanceof Api.MachineUnavailable && error.offline,
        })),
      ),
  );

  const others = yield* Follow.make({
    events: (machine) => client.work.machineEvents({ params: { machine } }),
    observe: remote.observe,
  });

  const persistIfChanged = Effect.fnUntraced(function* (
    before: Watch.PersistedState,
    after: Watch.PersistedState,
  ) {
    yield* Ref.set(persistedRef, after);

    if (JSON.stringify(before) !== JSON.stringify(after))
      yield* Watch.savePersisted(after);
  });

  /**
   * Tell the person in the Inbox about something the watcher can't settle:
   * in the task's own thread, else in a thread of its own.
   */
  const tellWatcherNotice = Effect.fnUntraced(function* (notice: {
    readonly body: string;
    readonly key: string;
    readonly task: Domain.Task | null;
    readonly thread: string;
    readonly subject: string;
    /** What it's about, for the log. */
    readonly about: string;
  }) {
    const settings = yield* Settings.load().pipe(
      Effect.orElseSucceed((): Settings.Settings => ({})),
    );

    const project = InboxTell.projectOf(settings);
    const { body, key } = notice;
    const linkedThread = Watch.taskThread(notice.task);

    const fallback = InboxTell.send({
      project_path: project,
      body,
      idempotency_key: `${key}-new`,
      thread: notice.thread,
      subject: notice.subject,
    });

    const delivered =
      linkedThread === null
        ? fallback
        : InboxTell.send({
            project_path: project,
            body,
            idempotency_key: key,
            reply_to: linkedThread,
          }).pipe(Effect.catch(() => fallback));

    yield* delivered.pipe(
      Effect.tap(() =>
        Effect.logWarning(`Told you in the Inbox that ${notice.about}`),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning(
          `Couldn't tell you in the Inbox that ${notice.about}: ${reason(cause)}`,
        ),
      ),
    );
  });

  /** Tell the person in the Inbox when an in-place nudge didn't take. */
  const tellFailedNudge = (failed: Watch.FailedNudge, now: number) =>
    tellWatcherNotice({
      body: Watch.failedNudgeMessage(failed),
      key: `upkeep-nudge-failed-${failed.key}-${now}`,
      task: failed.task,
      thread:
        failed.role === "coordinator"
          ? "Upkeep: coordinator didn't wake"
          : `Upkeep: ${failed.label.slice(0, 80)}`,
      subject:
        failed.role === "coordinator"
          ? "Coordinator didn't wake after a nudge"
          : `Worker didn't wake: ${failed.label.slice(0, 90)}`,
      about: `${failed.label} didn't wake: ${failed.reason}`,
    });

  const resumeRun = Effect.fnUntraced(function* (
    waiting: { run: string; session: string; directory: string },
    reply: string,
  ) {
    const settings = (yield* Settings.load()).heal ?? {};
    const opencode = settings.opencode ?? "opencode2";
    const minutes = settings.sessionMinutes ?? 30;

    yield* Effect.logInfo(
      `You replied in the Inbox to run ${waiting.run}: resuming session ${waiting.session} in ${waiting.directory}`,
    );

    const options = { cwd: waiting.directory, trusted: "" };

    yield* signed(
      opencode,
      waiting.session,
      resumePrompt(waiting.run),
      options,
    ).pipe(
      Effect.flatMap((prompt) =>
        run(
          opencode,
          // --auto approves each request once unless it's marked required, so nobody needs to answer
          ["run", "--auto", "--session", waiting.session, prompt],
          options,
        ),
      ),
      Effect.timeout(`${minutes} minutes`),
      Effect.tap(() =>
        Effect.logInfo(
          `Session ${waiting.session} finished with your reply ${reply}`,
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning(
          `Session ${waiting.session} stopped with your reply ${reply}: ${reason(cause)}`,
        ),
      ),
      Effect.ensuring(
        Ref.update(running, (sessions) => {
          const left = new Set(sessions);

          left.delete(waiting.session);

          return left;
        }),
      ),
    );
  });

  /** Check finished runs left for you for unread Inbox replies (every minute). */
  const checkRuns = Effect.fnUntraced(function* (
    now: number,
    activeSessions: ReadonlySet<string>,
  ) {
    if (now - (yield* Ref.get(lastRunCheck)) < runCheckMillis) return;

    yield* Ref.set(lastRunCheck, now);

    const runs = yield* client.work.leftForYou({
      query: { since: now - lookBackMillis },
    });

    for (const waiting of yield* waitingHere(runs)) {
      if ((yield* Ref.get(running)).has(waiting.session)) continue;

      const reply = yield* unreadReply(waiting.session, waiting.directory).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug(
            `Couldn't read the Inbox for session ${waiting.session}`,
            cause,
          ).pipe(Effect.as(Option.none<string>())),
        ),
      );

      // Each reply resumes the session once, even when the agent doesn't read it
      const seen = (yield* Ref.get(handled)).get(waiting.session);

      if (Option.isNone(reply) || seen === reply.value) continue;

      // You may have resumed it yourself, such as with Plannotator's Resume
      // button, or it may already be active on OpenCode's service
      if (
        activeSessions.has(waiting.session) ||
        (yield* runningHere(waiting.session))
      ) {
        yield* Effect.logDebug(
          `Session ${waiting.session} is already running, so it isn't resumed for your reply ${reply.value}`,
        );
        continue;
      }

      yield* Ref.update(handled, (before) =>
        new Map(before).set(waiting.session, reply.value),
      );
      yield* Ref.update(running, (before) =>
        new Set(before).add(waiting.session),
      );

      // The agent can take its whole time limit, so it runs beside the checks
      yield* Effect.forkScoped(resumeRun(waiting, reply.value));
    }
  });

  /** Watch coordinator workers, OpenCode restarts, and coordinator Inbox replies. */
  const watchAgents = Effect.fnUntraced(function* (now: number) {
    const tasks = yield* client.work.tasks().pipe(
      Effect.tap((fresh) => Ref.set(lastTasksRef, fresh)),
      Effect.catchCause((cause) =>
        Effect.logDebug("Couldn't read open tasks for the watcher", cause).pipe(
          Effect.andThen(Ref.get(lastTasksRef)),
        ),
      ),
    );

    const serviceOpt = yield* Watch.openCodeService;

    const openCodeRead = Option.isNone(serviceOpt)
      ? Option.none()
      : yield* Watch.readOpenCode(
          serviceOpt.value.client,
          tasks,
          [],
          serviceOpt.value.pid,
        ).pipe(
          Effect.map((data) =>
            Option.some({
              url: serviceOpt.value.url,
              client: serviceOpt.value.client,
              service: serviceOpt.value.service,
              ...data,
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logDebug("OpenCode's service didn't answer", cause).pipe(
              Effect.as(Option.none()),
            ),
          ),
        );

    const openCodeUp = Option.isSome(openCodeRead);
    const coordinators = openCodeUp ? openCodeRead.value.coordinators : [];
    const headlessWorkers = openCodeUp ? openCodeRead.value.workers : [];

    const activeSessions: ReadonlySet<string> = openCodeUp
      ? openCodeRead.value.active
      : new Set();

    // Only a machine hosting a coordinator watches remote Herdr machines
    const machines: ReadonlyArray<string | null> =
      coordinators.length === 0
        ? [null]
        : [null, ...Watch.remoteMachines(tasks)];

    const emptyPaneWorkers: ReadonlyArray<PaneWorker> = [];

    const paneResults = yield* Effect.forEach(
      machines,
      (machine) =>
        panes.list(machine).pipe(
          // Panes taken on aren't named as Upkeep's own, so they're asked for by their links
          Effect.flatMap((listed) =>
            Effect.forEach(
              Watch.unlistedPaneLinks(tasks, machine, listed),
              (target) =>
                panes.get(target).pipe(
                  Effect.map((worker) =>
                    worker.state === "gone" ? [] : [worker],
                  ),
                  Effect.orElseSucceed(() => emptyPaneWorkers),
                ),
              { concurrency: 4 },
            ).pipe(Effect.map((taken) => [...listed, ...taken.flat()])),
          ),
          Effect.map((workers) => ({
            machine,
            reachable: true as const,
            workers,
          })),
          Effect.catch((error) =>
            Effect.logDebug(
              `Couldn't list Herdr workers on ${machine ?? "this machine"}: ${error.message}`,
            ).pipe(
              Effect.as({
                machine,
                reachable: false as const,
                workers: emptyPaneWorkers,
              }),
            ),
          ),
        ),
      { concurrency: "unbounded" },
    );

    const reachableMachines = new Set<string | null>(
      paneResults
        .filter((result) => result.reachable)
        .map((result) => result.machine),
    );

    const paneWorkers = paneResults.flatMap((result) =>
      result.workers.map((worker) => Watch.fromPaneWorker(worker, tasks)),
    );

    // Likewise only the coordinator's machine follows headless workers on others
    yield* others.follow(
      coordinators.length === 0 ? new Map() : Remote.linkedByMachine(tasks),
    );

    const views = yield* others.views;

    const reachableWorkerMachines = new Set(
      [...views].flatMap(([machine, view]) =>
        view.reachable ? [machine] : [],
      ),
    );

    const remoteWorkers = [...views].flatMap(([machine, view]) =>
      view.reachable ? Watch.fromRemote(machine, view.workers, tasks) : [],
    );

    const beforeMemory = yield* Ref.get(memoryRef);
    const beforePersisted = yield* Ref.get(persistedRef);

    const checkInSettings = (yield* Settings.load().pipe(
      Effect.orElseSucceed((): Settings.Settings => ({})),
    )).checkIns;

    const turns = openCodeUp ? openCodeRead.value.turns : [];

    const evaluated = Watch.evaluate(
      beforeMemory,
      beforePersisted,
      {
        openCodeUp,
        serviceUrl: openCodeUp ? openCodeRead.value.url : null,
        coordinators,
        workers: [...headlessWorkers, ...remoteWorkers, ...paneWorkers],
        openCodeSessions: openCodeUp
          ? openCodeRead.value.openCodeSessions
          : new Map(),
        reachableMachines,
        // Check-ins switched off leave no turn to check in on
        turns: checkInSettings?.off === true ? [] : turns,
        reachableWorkerMachines,
        service: openCodeUp ? openCodeRead.value.service : null,
        tasks,
      },
      now,
      {
        afterMillis: (checkInSettings?.afterMinutes ?? 30) * 60_000,
        everyMillis: (checkInSettings?.everyMinutes ?? 30) * 60_000,
      },
    );

    // Each check-in runs beside the passes: its agent takes a minute or so
    if (openCodeUp) {
      for (const due of evaluated.checkIns) {
        yield* Effect.forkScoped(
          runCheckIn(
            openCodeRead.value.client,
            due,
            coordinators,
            checkInSettings,
            now,
            serviceOpt.pipe(
              Option.map((service) => service.pid),
              Option.getOrNull,
            ),
          ),
        );
      }

      yield* sendCheckIns(turns).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("Couldn't send the check-ins to the server", cause),
        ),
      );
    }

    let nextMemory = evaluated.memory;
    let nextPersisted = evaluated.persisted;
    const allFailedNudges = [...evaluated.failedNudges];

    // Send in-place nudges (never starting a new session)
    for (const nudge of evaluated.nudges) {
      const sendEffect: Effect.Effect<void, unknown> =
        nudge.target.mode === "headless"
          ? openCodeUp
            ? // A dead turn is interrupted first: a prompt would queue behind it
              (nudge.interrupt === true
                ? Watch.interruptSession(
                    openCodeRead.value.client,
                    nudge.target.session,
                  )
                : Effect.void
              ).pipe(
                Effect.andThen(
                  Watch.promptSession(
                    openCodeRead.value.client,
                    nudge.target.session,
                    nudge.prompt,
                  ),
                ),
              )
            : Effect.fail(new Error("OpenCode's service isn't reachable"))
          : panes.send(
              { pane: nudge.target.pane, machine: nudge.target.machine },
              nudge.prompt,
            );

      const sent = yield* sendEffect.pipe(
        Effect.tap(() =>
          Effect.logInfo(
            `${nudge.interrupt === true ? "Interrupted the dead turn of and nudged" : "Nudged"} ${nudge.label} in place (${nudge.target.mode})`,
          ),
        ),
        Effect.as<string | null>(null),
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Couldn't nudge ${nudge.label} in place: ${reason(cause)}`,
          ).pipe(Effect.as(reason(cause))),
        ),
      );

      if (sent !== null) {
        const pending = new Map(nextMemory.pendingNudges);

        pending.delete(nudge.key);

        const failed = new Set(nextMemory.nudgeFailed);

        failed.add(nudge.key);
        nextMemory = {
          ...nextMemory,
          pendingNudges: pending,
          nudgeFailed: failed,
        };
        allFailedNudges.push({
          key: nudge.key,
          role: nudge.role,
          label: nudge.label,
          session: nudge.session,
          directory: nudge.directory,
          task: nudge.task,
          reason: sent,
        });
      }
    }

    yield* Ref.set(memoryRef, nextMemory);

    // Tell the person in the Inbox whenever a nudge didn't take
    for (const failed of allFailedNudges) yield* tellFailedNudge(failed, now);

    // A stalled task with no coordinator to wake is the person's to pick up
    if (coordinators.length === 0)
      for (const task of evaluated.strandedTasks)
        yield* tellWatcherNotice({
          body: Watch.strandedTaskMessage(task),
          key: `upkeep-task-stranded-${task.id}-${now}`,
          task,
          thread: `Upkeep: ${task.title.slice(0, 80)}`,
          subject: `Task stalled: ${task.title.slice(0, 90)}`,
          about: `task ${task.id} has no live workers`,
        });

    // Wake each coordinator over OpenCode's API with its own tasks' updates
    if (openCodeUp && coordinators.length > 0) {
      const wakes = Watch.routeWorkerWakes(
        coordinators,
        evaluated.coordinatorUpdates,
        allFailedNudges.filter((failed) => failed.role === "worker"),
        evaluated.strandedTasks,
      );

      for (const wake of wakes) {
        yield* Watch.promptSession(
          openCodeRead.value.client,
          wake.session,
          Watch.coordinatorWakePrompt(
            wake.updates,
            wake.failedNudges,
            wake.stranded,
          ),
        ).pipe(
          Effect.tap(() =>
            Effect.logInfo(
              `Woke coordinator ${wake.session} for ${wake.updates.length} worker update(s)`,
            ),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning(
              `Couldn't wake coordinator ${wake.session}: ${reason(cause)}`,
            ),
          ),
        );
      }

      // A coordinator that lost a worker to another is told which one has it now
      for (const lost of Watch.routeHandovers(evaluated.handovers)) {
        yield* Watch.promptSession(
          openCodeRead.value.client,
          lost.session,
          Watch.handoverPrompt(lost.handovers),
        ).pipe(
          Effect.tap(() =>
            Effect.logInfo(
              `Told coordinator ${lost.session} it handed over ${lost.handovers.length} worker(s)`,
            ),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning(
              `Couldn't tell coordinator ${lost.session} about a handover: ${reason(cause)}`,
            ),
          ),
        );
      }

      // Check each coordinator's Inbox threads for replies
      const unread = yield* coordinatorsUnreadReplies(
        coordinators,
        Watch.formerCoordinators(
          tasks,
          coordinators,
          new Set(headlessWorkers.flatMap((each) => each.session ?? [])),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug(
            "Couldn't read Inbox replies for the coordinators",
            cause,
          ).pipe(Effect.as<ReadonlyArray<Watch.CoordinatorUnread>>([])),
        ),
      );

      const replyWakes = Watch.routeReplies(coordinators, tasks, unread);

      for (const wake of replyWakes) {
        const fresh = wake.replies.filter(
          (item) =>
            nextPersisted.handledReplies[`coordinator:${item.threadId}`] !==
            item.replyId,
        );

        if (fresh.length === 0) continue;

        const prompted = yield* Watch.promptSession(
          openCodeRead.value.client,
          wake.session,
          Watch.coordinatorReplyPrompt(fresh),
        ).pipe(
          Effect.tap(() =>
            Effect.logInfo(
              `Woke coordinator ${wake.session} for ${fresh.length} Inbox reply/replies`,
            ),
          ),
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning(
              `Couldn't wake coordinator ${wake.session} for Inbox replies: ${reason(cause)}`,
            ).pipe(Effect.as(false)),
          ),
        );

        if (prompted) {
          nextPersisted = {
            working: nextPersisted.working,
            serviceUrl: nextPersisted.serviceUrl,
            serviceId: nextPersisted.serviceId ?? null,
            handledReplies: Object.fromEntries([
              ...Object.entries(nextPersisted.handledReplies),
              ...fresh.map(
                (item) =>
                  [`coordinator:${item.threadId}`, item.replyId] as const,
              ),
            ]),
          };
        }
      }
    }

    yield* persistIfChanged(beforePersisted, nextPersisted);

    return activeSessions;
  });

  const check = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;

    const activeSessions = yield* watchAgents(now).pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug(
          "Couldn't check coordinator workers and OpenCode sessions",
          cause,
        ).pipe(Effect.as<ReadonlySet<string>>(new Set())),
      ),
    );

    yield* checkRuns(now, activeSessions).pipe(
      Effect.catchCause((cause) =>
        Effect.logDebug(
          "Couldn't check the Inbox for replies to runs left for you",
          cause,
        ),
      ),
    );
  });

  yield* check.pipe(Effect.repeat(Schedule.spaced("15 seconds")));
}).pipe(Effect.scoped, Effect.provide(herdrLayer));
