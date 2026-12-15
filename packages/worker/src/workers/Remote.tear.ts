/**
 * A Tear model of a coordinator starting and following headless workers on
 * other machines (timmo001/upkeep#142). Three made-up machines: the
 * coordinator's own, `alpha`, and `beta` and `gamma`, which come and go. Each
 * other machine runs the real `Remote.answer` over its own workers, reached
 * through a stand-in for the server that fails at once while it's offline,
 * and sends its session events down a stream that ends when it goes offline.
 * The coordinator's side is real too: `Remote.pickMachine` and
 * `Remote.remote` start workers by the session's machine order, and its
 * watcher follows them with `Follow` and `Watch.evaluate`.
 *
 * Checks that each start lands on the first machine in the order that's
 * online (or the one asked for), skipping offline ones; that nothing starts
 * when none is, and the result says so; that a swarm's workers all land
 * where its first would; that a worker on another machine wakes the
 * coordinator when it's blocked, done or failed; that one whose machine is
 * offline is unreachable, never gone; and that the coordinator's watcher
 * never nudges another machine's workers, whose own watcher does. Each other
 * machine also has a finished session Upkeep didn't start, which the
 * coordinator can take on (timmo001/upkeep#143): from then on it's read,
 * watched and stopped on its machine like one started there.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import type { Api, Channel, Domain } from "@upkeep/api";
import {
  Cause,
  Effect,
  Exit,
  Match,
  Option,
  Queue,
  Schema,
  Scope,
  Stream,
} from "effect";
import * as Follow from "./Follow";
import * as Remote from "./Remote";
import {
  emptyMemory,
  emptyPersisted,
  evaluate,
  fromRemote,
  type ObservedState,
  type PersistedState,
  type SessionOutcome,
  remoteSessionKey,
  sessionKey,
  taskForSession,
  type WatcherMemory,
} from "./Watch";
import { type Worker, WorkerFailed, type Workers } from "./Workers";

const here = "alpha";

const others = ["beta", "gamma"] as const;

type Other = (typeof others)[number];

const orders: ReadonlyArray<ReadonlyArray<string>> = [
  [here],
  ["beta", here],
  ["beta", "gamma"],
  ["gamma", "beta", here],
  ["gamma"],
];

type Act =
  | { op: "online"; machine: Other; online: boolean }
  | { op: "order"; index: number }
  | { op: "start"; explicit: string | null }
  | { op: "swarm" }
  | { op: "setRemote"; machine: Other; state: ObservedState }
  | { op: "get"; machine: Other }
  | { op: "take"; machine: Other }
  | { op: "stop"; machine: Other }
  | { op: "checkout"; machine: Other; has: boolean }
  | { op: "startPane" }
  | { op: "focus"; machine: Other }
  | { op: "pass" };

interface Session {
  state: ObservedState;
  /** Started by Upkeep, which marks it; a session taken on isn't. */
  readonly marked: boolean;
}

/** The finished session on each other machine that a coordinator can take on. */
const finishedOn = (machine: string) => `ses_${machine}_map`;

/** Whether a machine can make a worktree of the repository, and the ones it made. */
interface Checkouts {
  has: boolean;
  readonly made: Set<string>;
}

interface MachineApp {
  online: boolean;
  readonly checkouts: Checkouts;
  readonly sessions: Map<string, Session>;
  readonly listeners: Set<Queue.Queue<Api.MachineEvent, Cause.Done>>;
  readonly answer: (op: string, body: string) => Effect.Effect<string>;
}

interface App {
  readonly scope: Scope.Closeable;
  readonly machines: Map<string, MachineApp>;
  readonly local: Array<string>;
  order: ReadonlyArray<string>;
  next: number;
  memory: WatcherMemory;
  persisted: PersistedState;
  now: number;
  /** Every worker started on another machine, linked to the one task. */
  readonly links: Array<{ machine: string; session: string }>;
  readonly remote: Remote.Remote;
  readonly follower: {
    readonly follow: (
      machines: ReadonlyMap<string, ReadonlyArray<string>>,
    ) => Effect.Effect<void>;
    readonly views: Effect.Effect<ReadonlyMap<string, Follow.MachineView>>;
  };
  lastWakes: ReadonlyArray<{ key: string; to: ObservedState }>;
  lastNudges: ReadonlyArray<string>;
  lastHandovers: ReadonlyArray<string>;
  /** The task the watcher counted `caller` a worker of on its last pass. */
  callerTask: string | null;
  /** Where each pane worker opened: this machine, or another by name. */
  readonly panes: Array<string>;
  passes: number;
}

interface Reply {
  readonly landed?: ReadonlyArray<string>;
  readonly none?: string | null;
  readonly state?: string;
  /** What the worker's own machine says it is, for a `get` while it's online. */
  readonly truth?: string;
  /** Why a stop failed, or null when it stopped. */
  readonly stopped?: string | null;
  /** What a focus opened here: the machine and directory, or null when it opened nothing. */
  readonly focused?: { machine: string; directory: string } | null;
  /** The directory that machine has for the session, for a focus while it's online. */
  readonly directory?: string | null;
}

interface Snap {
  readonly online: Readonly<Record<string, boolean>>;
  readonly order: ReadonlyArray<string>;
  readonly started: number;
  readonly lastWakes: ReadonlyArray<{ key: string; to: ObservedState }>;
  readonly lastNudges: ReadonlyArray<string>;
  readonly lastHandovers: ReadonlyArray<string>;
  readonly callerTask: string | null;
  /** Whether each other machine can make a worktree of the repository. */
  readonly checkout: Readonly<Record<string, boolean>>;
  readonly panes: number;
  readonly sessions: ReadonlyArray<{
    readonly key: string;
    readonly machine: string;
    readonly state: ObservedState;
  }>;
  readonly passes: number;
}

interface State {
  /** Each remote worker's state as the watcher last saw it on a reachable pass. */
  readonly seen: Readonly<Record<string, ObservedState>>;
  readonly seeded: boolean;
}

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const toWorkerState = (state: ObservedState): Worker["state"] =>
  state === "failed" ? "done" : state;

/** How a session's last turn ended, for the states that say. */
const outcomeOf = (state: ObservedState): SessionOutcome | null =>
  Match.value(state).pipe(
    Match.when("done", (): SessionOutcome => "succeeded"),
    Match.when("failed", (): SessionOutcome => "failed"),
    Match.orElse(() => null),
  );

/** A machine's own workers, as its Upkeep has them: only what `Remote.answer` asks. */
const machineWorkers = (
  machine: Other,
  sessions: Map<string, Session>,
  checkouts: Checkouts,
  next: () => number,
): Workers["Service"] => {
  const worker = (session: string): Worker => ({
    mode: "headless",
    kind: "opencode",
    session,
    pane: null,
    name: null,
    machine: null,
    directory: `/work/${machine}/${session}`,
    title: `Worker ${session}`,
    state: toWorkerState(sessions.get(session)?.state ?? "gone"),
  });

  const unused = Effect.fail(new WorkerFailed({ message: "unused here" }));

  return {
    start: () =>
      Effect.sync(() => {
        const session = `ses_${machine}_${next()}`;

        sessions.set(session, { state: "working", marked: true });

        return worker(session);
      }),
    get: (target) =>
      "session" in target ? Effect.succeed(worker(target.session)) : unused,
    read: (target) =>
      "session" in target
        ? Effect.succeed({ worker: worker(target.session), text: "" })
        : unused,
    send: (target) =>
      "session" in target ? Effect.succeed(worker(target.session)) : unused,
    // As `Workers.stop`: one Upkeep didn't start is left alone unless taken on
    stop: (target, options) => {
      if (!("session" in target)) return unused;

      const found = sessions.get(target.session);

      if (found !== undefined && !found.marked && options?.taken !== true)
        return Effect.fail(
          new WorkerFailed({
            message: `${target.session} isn't a worker Upkeep started or took on, so it's left alone`,
          }),
        );

      sessions.delete(target.session);

      return Effect.succeed({
        // Gone now it's stopped, as `worker` reads one it doesn't have
        worker: worker(target.session),
        worktree: "none" as const,
        note: null,
      });
    },
    inspect: () => unused,
    list: () => unused,
    focus: () => unused,
    // As `Workers.worktree`: only a machine that can check the repository out makes one
    worktree: (input) =>
      checkouts.has
        ? Effect.sync(() => {
            const id = next();
            const directory = `/work/${machine}/upkeep-agent-worker-${id}`;

            checkouts.made.add(directory);

            return {
              directory,
              branch: input.branch ?? `upkeep/worker-${id}`,
            };
          })
        : Effect.fail(
            new WorkerFailed({
              message: `Couldn't check out ${input.repo} on ${machine}`,
            }),
          ),
    removeWorktree: (directory) =>
      Effect.sync(() => {
        const had = checkouts.made.delete(directory);

        return {
          worktree: had ? ("removed" as const) : ("none" as const),
          note: null,
        };
      }),
    placement: () => Effect.succeed(null),
    restart: () => unused,
  };
};

const reference = (
  order: ReadonlyArray<string>,
  online: (machine: string) => boolean,
  explicit: string | null,
): string => {
  if (explicit !== null)
    return explicit === here || online(explicit) ? explicit : "none";

  for (const machine of order)
    if (machine === here || online(machine)) return machine;

  return "none";
};

/** A machine's sessions a coordinator's watcher sees: Upkeep's own, and those linked to the task. */
const visible = (app: App, machine: string, sessions: Map<string, Session>) =>
  [...sessions].filter(
    ([session, each]) =>
      each.marked ||
      app.links.some(
        (link) => link.machine === machine && link.session === session,
      ),
  );

/** Wait until the watcher's follower has caught up with each machine as it is. */
const caughtUp = async (app: App) => {
  for (let tries = 0; tries < 400; tries++) {
    const views = await run(app.follower.views);

    const done = [...views].every(([machine, view]) => {
      const truth = app.machines.get(machine);

      if (truth === undefined) return true;

      if (!truth.online) return !view.reachable;

      return (
        view.reachable &&
        visible(app, machine, truth.sessions).every(
          ([session, each]) =>
            view.workers.find((worker) => worker.session === session)?.state ===
            each.state,
        )
      );
    });

    if (done) return;

    await Bun.sleep(2);
  }
};

const notify = (
  machine: MachineApp,
  session: string,
  type = "session.execution.succeeded",
) => {
  if (!machine.online) return;

  for (const listener of machine.listeners)
    Queue.offerUnsafe(listener, { type, session });
};

/**
 * A worker of the coordinator's own task that starts workers of its own, as
 * a live check does: it's the first link on the task it started them for.
 */
const caller = "ses_caller";

/** The coordinator's own task, which `caller` works on. */
const mainTask: Domain.Task = {
  id: "01TASKMAIN",
  title: "The coordinator's own work",
  state: "working",
  summary: null,
  links: [
    { kind: "session", ref: "ses_coord", machine: null, at: 1 },
    { kind: "session", ref: caller, machine: null, at: 2 },
  ],
  createdAt: 1,
  updatedAt: 1,
  endedAt: null,
};

const taskOf = (
  links: ReadonlyArray<{ machine: string; session: string }>,
): Domain.Task => ({
  id: "01TASKREMOTE",
  title: "Work on other machines",
  state: "working",
  summary: null,
  links: [
    { kind: "session", ref: caller, machine: null, at: 3 },
    ...links.map(({ machine, session }, index) => ({
      kind: "session" as const,
      ref: session,
      machine,
      at: 4 + index,
    })),
  ],
  createdAt: 1,
  updatedAt: 1,
  endedAt: null,
});

const openApp = async (): Promise<App> => {
  const scope = Scope.makeUnsafe();
  let counter = 0;
  const next = () => ++counter;

  const links: Array<{ machine: string; session: string }> = [];

  const machines = new Map<string, MachineApp>(
    others.map((machine) => {
      // A finished session Upkeep didn't start, for a coordinator to take on
      const sessions = new Map<string, Session>([
        [finishedOn(machine), { state: "done", marked: false }],
      ]);

      // As `observeHere`: its own workers, and the sessions linked to tasks
      const observe = (linked: ReadonlyArray<string>) =>
        Effect.sync(() =>
          [...sessions].flatMap(([session, each]) =>
            each.marked || linked.includes(session)
              ? [
                  {
                    session,
                    title: `Worker ${session}`,
                    directory: `/work/${machine}/${session}`,
                    state: each.state,
                    outcome: outcomeOf(each.state),
                    waitingOn: each.state === "blocked" ? "a question" : null,
                  },
                ]
              : [],
          ),
        );

      const checkouts: Checkouts = { has: true, made: new Set() };

      return [
        machine,
        {
          online: true,
          checkouts,
          sessions,
          listeners: new Set(),
          answer: Remote.answer(
            machineWorkers(machine, sessions, checkouts, next),
            observe,
          ),
        },
      ];
    }),
  );

  const offline = (machine: string) => ({
    message: `${machine} is offline: its worker isn't connected to the server`,
    offline: true,
  });

  const remote = Remote.remote((machine, op, body) => {
    const found = machines.get(machine);

    return found === undefined || !found.online
      ? Effect.fail(offline(machine))
      : found.answer(op, body);
  });

  const follower = await run(
    Follow.make({
      events: (machine) => {
        const found = machines.get(machine);

        if (found === undefined || !found.online)
          return Effect.fail(offline(machine));

        return Effect.succeed(
          Stream.callback<Api.MachineEvent>((queue) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                found.listeners.add(queue);
                Queue.offerUnsafe(queue, { type: "Connected", session: null });
              }),
              () => Effect.sync(() => found.listeners.delete(queue)),
            ),
          ),
        );
      },
      observe: remote.observe,
      initial: "1 millis",
      longest: "4 millis",
    }).pipe(Scope.provide(scope)),
  );

  return {
    scope,
    machines,
    local: [],
    order: [here],
    next: 0,
    memory: emptyMemory,
    persisted: emptyPersisted,
    now: 1_000_000,
    links,
    remote,
    follower,
    lastWakes: [],
    lastNudges: [],
    lastHandovers: [],
    callerTask: null,
    panes: [],
    passes: 0,
  };
};

const placementOf = (app: App): Channel.Placement => ({
  machine: here,
  machines: app.order,
});

const onlineList = (app: App) => [
  here,
  ...others.filter((machine) => app.machines.get(machine)?.online === true),
];

/** The worker on `machine` the coordinator linked last, started or taken on. */
const latestOn = (app: App, machine: string) =>
  app.links.findLast((link) => link.machine === machine)?.session ?? null;

/** Start one worker where `picked` says, as the coordinator's tools do. */
const startAt = async (app: App, picked: Remote.Pick): Promise<string> => {
  if (picked.kind === "none") return "none";

  if (picked.kind === "here") {
    app.local.push(`ses_${here}_${app.local.length + 1}`);

    return here;
  }

  const started = await run(
    Effect.exit(
      app.remote.start(picked.machine, { kind: "opencode", prompt: "Do it" }),
    ),
  );

  if (Exit.isFailure(started)) return `failed: ${Cause.pretty(started.cause)}`;

  const session = started.value.session ?? "";

  app.links.push({ machine: picked.machine, session });

  return started.value.machine ?? here;
};

const remoteApp = host<App, Act, Reply, Snap>({
  open: () => openApp(),
  act: async (app, a) => {
    switch (a.op) {
      case "online": {
        const machine = app.machines.get(a.machine);

        if (machine === undefined) return {};

        machine.online = a.online;

        // Its channel closing ends every stream of its events
        if (!a.online)
          for (const listener of machine.listeners) Queue.endUnsafe(listener);

        await caughtUp(app);

        return {};
      }

      case "order":
        app.order = orders[a.index] ?? [here];

        return {};

      case "checkout": {
        const machine = app.machines.get(a.machine);

        if (machine !== undefined) machine.checkouts.has = a.has;

        return {};
      }

      // As `worker_start` with pane: true and no machine
      case "startPane": {
        const found = Remote.candidatesOf({
          explicit: undefined,
          placement: placementOf(app),
          online: onlineList(app),
        });

        const pane = (machine: string, directory: string): Worker => ({
          mode: "pane",
          kind: "opencode",
          session: null,
          pane: `w1:p${app.panes.length + 1}`,
          name: null,
          machine: machine === here ? null : machine,
          directory,
          title: "Pane worker",
          state: "working",
        });

        const started = await run(
          Effect.exit(
            Remote.startPane(
              {
                kind: "opencode",
                prompt: "Do it",
                pane: true,
                repo: "owner/repo",
              },
              found,
              {
                here: () =>
                  Effect.sync(() => {
                    app.panes.push(here);

                    return pane(here, "/work/here");
                  }),
                checkout: app.remote.checkout,
                there: (input) =>
                  Effect.sync(() => {
                    const machine = input.machine ?? here;

                    app.panes.push(machine);

                    return pane(machine, input.directory ?? "");
                  }),
              },
            ),
          ),
        );

        return Exit.isSuccess(started)
          ? { landed: [started.value.machine ?? here], none: null }
          : { landed: ["none"], none: Cause.pretty(started.cause) };
      }

      case "start": {
        const picked = Remote.pickMachine({
          explicit: a.explicit ?? undefined,
          placement: placementOf(app),
          online: onlineList(app),
        });

        return {
          landed: [await startAt(app, picked)],
          none: picked.kind === "none" ? picked.message : null,
        };
      }

      case "swarm": {
        const picked = Remote.pickMachine({
          explicit: undefined,
          placement: placementOf(app),
          online: onlineList(app),
        });

        const landed = [await startAt(app, picked), await startAt(app, picked)];

        return {
          landed,
          none: picked.kind === "none" ? picked.message : null,
        };
      }

      case "setRemote": {
        const machine = app.machines.get(a.machine);
        const latest = latestOn(app, a.machine);

        const found =
          latest === null ? undefined : machine?.sessions.get(latest);

        if (machine === undefined || latest === null || found === undefined)
          return {};

        found.state = a.state;
        notify(machine, latest);
        await caughtUp(app);

        return {};
      }

      case "get": {
        const machine = app.machines.get(a.machine);
        const latest = latestOn(app, a.machine);

        if (machine === undefined || latest === null) return {};

        const worker = await run(app.remote.get(a.machine, latest));

        const truth = machine.sessions.get(latest)?.state ?? "gone";

        return {
          state: worker.state,
          truth: truth === "failed" ? "done" : truth,
        };
      }

      // As `worker_focus` on a headless worker there: a pane here over SSH
      case "focus": {
        const latest = latestOn(app, a.machine);

        if (latest === null) return {};

        let focused: { machine: string; directory: string } | null = null;

        await run(
          Effect.exit(
            Remote.focusThere(a.machine, latest, {
              get: app.remote.get,
              focus: (target, about) =>
                Effect.sync(() => {
                  focused = {
                    machine: target.machine ?? here,
                    directory: about?.directory ?? "",
                  };

                  return {
                    mode: "pane" as const,
                    kind: "opencode" as const,
                    session: latest,
                    pane: "w9:p1",
                    name: null,
                    machine: null,
                    directory: about?.directory ?? null,
                    title: about?.title ?? null,
                    state: "unknown" as const,
                  };
                }),
            }),
          ),
        );

        const there = app.machines.get(a.machine)?.sessions.has(latest);

        return {
          focused,
          directory: there === true ? `/work/${a.machine}/${latest}` : null,
        };
      }

      // As `worker_take`: the server links the machine's finished session to the task
      case "take": {
        const session = finishedOn(a.machine);

        if (
          !app.machines.get(a.machine)?.sessions.has(session) ||
          app.links.some((link) => link.session === session)
        )
          return {};

        // The watcher hears of it on its next pass, as from the server
        app.links.push({ machine: a.machine, session });

        return {};
      }

      // As `worker_stop`: taken when an open task links it on its machine
      case "stop": {
        const latest = latestOn(app, a.machine);

        if (
          latest === null ||
          !app.machines.get(a.machine)?.sessions.has(latest)
        )
          return {};

        const stopped = await run(
          Effect.exit(
            app.remote.stop(a.machine, latest, {
              taken: Remote.linkedOn([taskOf(app.links)], a.machine).includes(
                latest,
              ),
            }),
          ),
        );

        // Stopping archives it, which its machine's events say
        const machine = app.machines.get(a.machine);

        if (machine !== undefined) notify(machine, latest, "session.archived");

        await caughtUp(app);

        return {
          stopped: Exit.isSuccess(stopped) ? null : Cause.pretty(stopped.cause),
        };
      }

      case "pass": {
        // The task it started comes first, so the watcher has to tell them apart
        const tasks = [taskOf(app.links), mainTask];

        await run(app.follower.follow(Remote.linkedByMachine(tasks)));
        await caughtUp(app);

        const views = await run(app.follower.views);

        const result = evaluate(
          app.memory,
          app.persisted,
          {
            openCodeUp: true,
            serviceUrl: "http://127.0.0.1:4100",
            coordinators: [
              {
                session: "ses_coord",
                title: "Coordinator",
                directory: "/work",
                working: false,
                outcome: "succeeded",
              },
            ],
            workers: [
              {
                key: sessionKey(caller),
                mode: "headless",
                session: caller,
                pane: null,
                name: null,
                machine: null,
                title: "Live check",
                directory: "/work",
                state: "working",
                outcome: null,
                waitingOn: null,
                task: taskForSession(tasks, caller),
              },
              ...[...views].flatMap(([machine, view]) =>
                view.reachable ? fromRemote(machine, view.workers, tasks) : [],
              ),
            ],
            openCodeSessions: new Map(),
            reachableMachines: new Set([null]),
            turns: [],
            reachableWorkerMachines: new Set(
              [...views].flatMap(([machine, view]) =>
                view.reachable ? [machine] : [],
              ),
            ),
          },
          app.now,
        );

        app.now += 60_000;
        app.memory = result.memory;
        app.persisted = result.persisted;
        app.passes += 1;
        app.lastWakes = result.coordinatorUpdates.map((update) => ({
          key: update.worker.key,
          to: update.to,
        }));
        app.lastNudges = result.nudges.map((nudge) => nudge.key);
        app.lastHandovers = result.handovers.map(
          (handover) =>
            `${handover.worker.key}: ${handover.from} -> ${handover.to}`,
        );
        app.callerTask =
          result.memory.lastWorkers.get(sessionKey(caller))?.task?.id ?? null;

        return {};
      }
    }
  },
  observe: (app) => ({
    online: {
      beta: app.machines.get("beta")?.online ?? false,
      gamma: app.machines.get("gamma")?.online ?? false,
    },
    order: app.order,
    started:
      app.local.length +
      [...app.machines.values()].reduce(
        (sum, machine) => sum + machine.sessions.size,
        0,
      ),
    lastWakes: app.lastWakes,
    lastNudges: app.lastNudges,
    lastHandovers: app.lastHandovers,
    callerTask: app.callerTask,
    checkout: {
      beta: app.machines.get("beta")?.checkouts.has ?? false,
      gamma: app.machines.get("gamma")?.checkouts.has ?? false,
    },
    panes: app.panes.length,
    sessions: app.links.map(({ machine, session }) => ({
      key: remoteSessionKey(machine, session),
      machine,
      state: app.machines.get(machine)?.sessions.get(session)?.state ?? "gone",
    })),
    passes: app.passes,
  }),
  close: (app) => run(Scope.close(app.scope, Exit.void)),
});

const decodeReply = Schema.decodeUnknownOption(
  Schema.Struct({
    landed: Schema.optionalKey(Schema.Array(Schema.String)),
    none: Schema.optionalKey(Schema.NullOr(Schema.String)),
    state: Schema.optionalKey(Schema.String),
    truth: Schema.optionalKey(Schema.String),
    stopped: Schema.optionalKey(Schema.NullOr(Schema.String)),
    focused: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({ machine: Schema.String, directory: Schema.String }),
      ),
    ),
    directory: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);

const wakes = (state: ObservedState) =>
  state === "blocked" || state === "done" || state === "failed";

export default test<
  Act,
  State & { readonly before: Snap | null },
  { remote: typeof remoteApp }
>({
  id: "worker-remote",
  maxSteps: 18,
  hosts: { remote: remoteApp },
  state: () => ({ seen: {}, seeded: false, before: null }),
  choices(): Choice<Act>[] {
    return [
      ...others.flatMap((machine) => [
        choice<Act>({ op: "online", machine, online: false }),
        choice<Act>({ op: "online", machine, online: true }, 2),
        choice<Act>({ op: "setRemote", machine, state: "working" }),
        choice<Act>({ op: "setRemote", machine, state: "blocked" }),
        choice<Act>({ op: "setRemote", machine, state: "done" }),
        choice<Act>({ op: "setRemote", machine, state: "failed" }),
        choice<Act>({ op: "setRemote", machine, state: "idle" }),
        choice<Act>({ op: "get", machine }),
        choice<Act>({ op: "take", machine }, 2),
        choice<Act>({ op: "stop", machine }),
        choice<Act>({ op: "focus", machine }, 2),
        choice<Act>({ op: "checkout", machine, has: false }, 3),
        choice<Act>({ op: "checkout", machine, has: true }),
        choice<Act>({ op: "start", explicit: machine }),
      ]),
      ...orders.map((_, index) => choice<Act>({ op: "order", index })),
      choice<Act>({ op: "start", explicit: null }, 4),
      choice<Act>({ op: "swarm" }),
      choice<Act>({ op: "startPane" }, 5),
      choice<Act>({ op: "pass" }, 6),
    ];
  },
  act(w, a) {
    w.state = { ...w.state, before: w.snapshots.remote ?? null };
    w.hosts.remote.send(a);
  },
  reply(w, sent, reply) {
    const parsed = decodeReply(reply);
    const before = w.state.before;

    if (Option.isNone(parsed) || before === null) return;

    const answer = parsed.value;
    const after = w.snapshots.remote;
    const isOnline = (machine: string) => before.online[machine] === true;

    if (sent.action.op === "start" || sent.action.op === "swarm") {
      const explicit = sent.action.op === "start" ? sent.action.explicit : null;
      const expected = reference(before.order, isOnline, explicit);

      // Each start lands on the first online machine in the order, or the one asked for
      for (const landed of answer.landed ?? [])
        expect(landed, "lands-on-first-online-machine").toEqual(expected);

      if (expected === "none") {
        assert(
          after.started === before.started,
          "nothing-starts-when-none-online",
          `started ${after.started - before.started} with none of ${JSON.stringify(before.order)} online`,
        );
        assert(
          (answer.none ?? "").length > 0,
          "says-none-online",
          "the result didn't say why nothing started",
        );
      }
    }

    // A pane worker lands on the first online machine in the order that can
    // make its worktree, skipping the rest; with none, nothing opens
    if (sent.action.op === "startPane") {
      const expected = reference(
        before.order,
        (machine) => isOnline(machine) && before.checkout[machine] === true,
        null,
      );

      expect(answer.landed ?? [], "pane-lands-on-first-that-can").toEqual([
        expected,
      ]);

      if (expected === "none")
        assert(
          after.panes === before.panes && (answer.none ?? "").length > 0,
          "no-pane-when-none-can",
          `opened a pane, or didn't say why not, with none of ${JSON.stringify(before.order)} able to`,
        );
    }

    // A worker whose machine is offline is unreachable, never gone
    if (
      sent.action.op === "get" &&
      answer.state !== undefined &&
      !isOnline(sent.action.machine)
    )
      expect(answer.state, "offline-is-unreachable").toEqual("unreachable");

    // Started there or taken on, it reads as its own machine has it
    if (
      sent.action.op === "get" &&
      answer.state !== undefined &&
      isOnline(sent.action.machine)
    )
      expect(answer.state, "reads-as-its-machine-has-it").toEqual(
        answer.truth ?? "",
      );

    // Focusing a worker on a machine online opens a pane here over SSH to
    // that machine, in the directory it has for the session; one offline or
    // gone opens nothing
    if (sent.action.op === "focus" && answer.focused !== undefined) {
      const reachable =
        isOnline(sent.action.machine) && (answer.directory ?? null) !== null;

      expect(answer.focused, "focus-opens-over-ssh-there").toEqual(
        reachable
          ? {
              machine: sent.action.machine,
              directory: answer.directory ?? "",
            }
          : null,
      );
    }

    // Upkeep stops one it started, and one taken on, on any machine online
    if (
      sent.action.op === "stop" &&
      answer.stopped !== undefined &&
      isOnline(sent.action.machine)
    )
      expect(answer.stopped, "stops-started-or-taken-on").toEqual(null);

    if (sent.action.op !== "pass") return;

    // A pass: what the watcher should have woken the coordinator about
    const snap = after;
    const seen = { ...w.state.seen };
    const expected: Array<{ key: string; to: ObservedState }> = [];

    for (const session of snap.sessions) {
      if (!snap.online[session.machine]) continue;

      const was = seen[session.key];

      if (w.state.seeded && wakes(session.state) && was !== session.state)
        expected.push({ key: session.key, to: session.state });

      // Stopped on a machine that answered: gone, once, from where it was
      if (
        w.state.seeded &&
        session.state === "gone" &&
        (was === "working" || was === "blocked" || was === "idle")
      )
        expected.push({ key: session.key, to: "gone" });

      seen[session.key] = session.state;
    }

    const sort = (list: ReadonlyArray<{ key: string; to: ObservedState }>) =>
      [...list].toSorted((a, b) => a.key.localeCompare(b.key));

    expect(sort(snap.lastWakes), "wakes-coordinator-for-remote-worker").toEqual(
      sort(expected),
    );

    for (const wake of snap.lastWakes) {
      const machine = snap.sessions.find(
        (each) => each.key === wake.key,
      )?.machine;

      assert(
        !(wake.to === "gone" && machine !== undefined && !snap.online[machine]),
        "offline-never-gone",
        `reported ${wake.key} gone while ${machine} was offline`,
      );
    }

    w.state = { ...w.state, seen, seeded: true };
  },
  check(w) {
    const snap = w.snapshots.remote;

    // Starting workers on another machine for a task of its own doesn't take
    // a worker from its coordinator's task, nor hand it to a worker elsewhere
    expect(snap.lastHandovers, "no-handover-from-starting-workers").toEqual([]);

    if (snap.passes > 0)
      expect(snap.callerTask, "starter-stays-its-coordinators-worker").toEqual(
        mainTask.id,
      );

    // Another machine's watcher nudges its own workers, never this one
    for (const key of w.snapshots.remote.lastNudges)
      assert(
        !others.some((machine) => key.startsWith(`session:${machine}:`)),
        "no-nudge-for-another-machines-worker",
        `nudged ${key} from the coordinator's machine`,
      );
  },
});
