/**
 * A Tear model of the Inbox over its real layer and tables in memory, with
 * the real Log, Work, Held, Coordinators, Machines and Channel, a stand-in
 * Sessions and two in-process doors: seeded, overlapping sends (plain
 * threads, held questions, urgent items and permissions that send themselves,
 * with "Allow for" scopes answered in the Inbox and elsewhere so a late
 * standing rule is met), replies
 * (the same reply id from both doors, and again after a delivery died),
 * dashboard answers and withdraws, door drops and reconnects. Each call runs
 * under a `Random` seeded by the trial and the call's turn, on a test clock
 * set before the services build, so a replay makes the same ids. The clock
 * only moves while a call is in flight, a second at a time, so a send
 * retrying against a dropped link finishes.
 *
 * It checks that every reply is delivered exactly once, to Held, a session or
 * a coordinator, however many doors report it and however often it's retried;
 * that a reply whose delivery died isn't lost (no claim is left behind, and
 * it's delivered when sent again); that Decisions takes at most one inbound
 * answer per item and exactly the ones the Inbox routed to it; and that an
 * Inbox question whose item was answered elsewhere, superseded or withdrawn
 * is withdrawn once, never for an item still open or answered in the Inbox;
 * and that a permission's own thread is asked to be archived once, only when
 * nothing in it is open, and when its last permission is closed.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as Held from "@upkeep/api/held/Service";
import { CoordinatorId, HeldId, SessionId } from "@upkeep/api/ids";
import {
  Routed,
  type IncomingReply,
  type Send,
} from "@upkeep/api/inbox/Schema";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import {
  DateTime,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Option,
  Random,
  Schema,
  Scope,
} from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { serverHooks } from "../machines/testing.ts";
import {
  attachDoor,
  type Door,
  type DoorState,
  layer,
  machineId,
  messageId,
  newDoorState,
  SessionLog,
  threadId,
} from "./testing.ts";

const names = ["a", "b"] as const;

/** A value with its fields writable, to build up field by field. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type Name = (typeof names)[number];

const plainKinds = ["session", "ended", "coord", "bare"] as const;

type PlainKind = (typeof plainKinds)[number];

type Act =
  | { op: "connect"; d: Name }
  | { op: "drop"; d: Name }
  | { op: "primary"; d: Name }
  | { op: "send"; kind: PlainKind }
  | { op: "hold"; kind: "held" | "urgent" | "permission" }
  /** `n` answers that held item's card, else `k` picks what it answers. */
  | { op: "reply"; k: number; v: number; d: Name; n?: number }
  | { op: "dieNext" }
  | { op: "answer"; n: number }
  | { op: "withdraw"; n: number };

const Reply = Schema.Struct({
  op: Schema.String,
  id: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(Schema.String),
});

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);

interface HeldView {
  readonly n: number;
  readonly kind: string;
  readonly state: string;
  readonly answerFrom: string | null;
  readonly message: string | null;
  readonly thread: string | null;
}

interface Snap {
  readonly deliveries: Record<string, number>;
  readonly routed: ReadonlyArray<string>;
  readonly pending: ReadonlyArray<string>;
  readonly helds: ReadonlyArray<HeldView>;
  readonly withdrawals: Record<string, number>;
  /** How many withdrawals asked each thread to be archived. */
  readonly archived: Record<string, number>;
  readonly heldSends: Record<string, number>;
  readonly doors: ReadonlyArray<{
    readonly machine: string;
    readonly primary: boolean;
    readonly reachable: boolean;
  }>;
  readonly connected: ReadonlyArray<string>;
  readonly drops: number;
}

interface State {
  attempts: Record<string, Array<string>>;
}

const start = Date.parse("2026-03-10T12:00:00Z");

const makeRuntime = () =>
  ManagedRuntime.make(
    Layer.unwrap(Effect.map(serverHooks, layer)).pipe(
      Layer.provideMerge(Layer.effectDiscard(TestClock.setTime(start))),
      Layer.provideMerge(TestClock.layer()),
    ),
  );

interface Conn {
  readonly scope: Scope.Closeable;
  readonly door: Door;
}

interface Thread {
  readonly thread: string;
  readonly message: string;
  readonly held: number | null;
  readonly permission?: boolean;
}

interface App {
  readonly runtime: ReturnType<typeof makeRuntime>;
  readonly seed: string;
  readonly calls: { n: number };
  readonly states: Record<Name, DoorState>;
  readonly conns: Record<Name, Conn | undefined>;
  readonly helds: Array<string>;
  readonly threads: Array<Thread>;
  readonly scopes: Array<Scope.Closeable>;
  inflight: number;
  drops: number;
}

const yesNo = [
  { id: "yes", label: "Yes" },
  { id: "no", label: "No" },
];

const permissionChoices = [
  { id: "allow-once", label: "Allow once" },
  { id: "allow-always", label: "Allow always" },
  { id: "allow-for", label: "Allow for\u2026" },
  { id: "deny", label: "Deny" },
];

/** What he can pick on a permission's card in the Inbox, from the narrowest to the widest and then Deny. */
const permissionAnswers = [
  "Allow once",
  "Allow always",
  "Allow for these repos",
  "Allow for all repos",
  "Allow for globally",
  "Deny",
];

/** Runs one call under a seeded `Random`, moving the test clock a second at a time while it's in flight. */
const on = <A, E>(
  app: App,
  effect: Effect.Effect<
    A,
    E,
    Layer.Success<ReturnType<typeof layer>> | TestClock.TestClock
  >,
) => {
  const ticker = Effect.gen(function* () {
    for (let tick = 0; tick < 6; tick++) {
      for (let turn = 0; turn < 40; turn++) yield* Effect.yieldNow;

      yield* TestClock.adjust("1 second");
    }

    return yield* Effect.never;
  });

  return app.runtime.runPromiseExit(
    Effect.raceFirst(effect, ticker).pipe(
      Random.withSeed(`${app.seed}:${app.calls.n++}`),
    ),
  );
};

const live = (conn: Conn | undefined) =>
  conn !== undefined && conn.door.link.isOpen();

const settle = async (app: App) => {
  let stable = 0;
  let last = "";

  while (stable < 30) {
    await app.runtime.runPromise(Effect.yieldNow);

    const wakes = await app.runtime.runPromise(
      Effect.flatMap(SessionLog, (log) => Effect.succeed(log.wakes.length)),
    );

    const signature = JSON.stringify([
      app.inflight,
      wakes,
      names.map((name) => [
        app.states[name].sends.length,
        app.states[name].withdrawals.length,
        live(app.conns[name]),
      ]),
    ]);

    if (signature === last && app.inflight === 0) stable += 1;
    else {
      stable = 0;
      last = signature;
    }
  }
};

const heldNumber = (app: App, id: string) => app.helds.indexOf(id);

const plainSend = (kind: PlainKind): Send => {
  const base = { subject: `plain ${kind}`, body: "Question?" };

  switch (kind) {
    case "session":
      return { ...base, session: SessionId.make("ses_a") };
    case "ended":
      return {
        ...base,
        session: SessionId.make("ses_done"),
        coordinator: CoordinatorId.make("home-assistant"),
      };
    case "coord":
      return { ...base, coordinator: CoordinatorId.make("home-assistant") };
    case "bare":
      return base;
  }
};

const inboxHost = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const app: App = {
      runtime: makeRuntime(),
      seed: ctx.seed.toString(),
      calls: { n: 0 },
      states: { a: newDoorState(), b: newDoorState() },
      conns: { a: undefined, b: undefined },
      helds: [],
      threads: [],
      scopes: [],
      inflight: 0,
      drops: 0,
    };

    const ready = await app.runtime.runPromiseExit(
      Effect.gen(function* () {
        const sessions = yield* SessionLog;
        const coordinators = yield* Coordinators.Service;

        sessions.ended.add("ses_done");

        yield* coordinators.attachSession({
          coordinator: CoordinatorId.make("home-assistant"),
          session: SessionId.make("ses_ha"),
        });
      }),
    );

    if (!Exit.isSuccess(ready)) throw new Error("open failed");

    await settle(app);

    return app;
  },
  act: async (app, a): Promise<Reply> => {
    app.inflight += 1;

    try {
      switch (a.op) {
        case "connect": {
          const scope = await Effect.runPromise(Scope.make());

          app.scopes.push(scope);

          const exit = await on(
            app,
            attachDoor(machineId(a.d), app.states[a.d]).pipe(
              Scope.provide(scope),
            ),
          );

          if (!Exit.isSuccess(exit)) throw new Error("connect failed");

          app.conns[a.d] = { scope, door: exit.value };

          return { op: "connect" };
        }

        case "drop": {
          const conn = app.conns[a.d];

          if (live(conn)) {
            app.drops += 1;
            await Effect.runPromise(conn?.door.drop ?? Effect.void);
          }

          return { op: "drop" };
        }

        case "primary": {
          const exit = await on(
            app,
            Effect.flatMap(Inbox, (inbox) =>
              inbox.setPrimary({ machine: machineId(a.d) }),
            ).pipe(Effect.ignore),
          );

          if (!Exit.isSuccess(exit)) throw new Error("setPrimary died");

          return { op: "primary" };
        }

        case "send": {
          const exit = await on(
            app,
            Effect.flatMap(Inbox, (inbox) =>
              inbox.send(plainSend(a.kind)),
            ).pipe(Effect.option),
          );

          if (!Exit.isSuccess(exit)) throw new Error("send died");

          if (Option.isSome(exit.value))
            app.threads.push({
              thread: exit.value.value.thread,
              message: exit.value.value.message,
              held: null,
            });

          return { op: "send" };
        }

        case "hold": {
          const exit = await on(
            app,
            Effect.gen(function* () {
              const held = yield* Held.Service;
              const inbox = yield* Inbox;

              const permission = a.kind === "permission";

              const item = yield* held.hold({
                kind: permission ? "permission" : "decision",
                coordinator: CoordinatorId.make(
                  permission ? "home-assistant" : "general",
                ),
                title: `${a.kind} ${app.helds.length}`,
                summary: "",
                recommendation: permission ? "allow-once" : "yes",
                choices: permission ? permissionChoices : yesNo,
                about:
                  a.kind === "urgent"
                    ? {}
                    : { session: SessionId.make("ses_a") },
                urgent: a.kind === "urgent",
              });

              app.helds.push(item.id);

              if (a.kind === "held")
                yield* inbox.sendHeld({ held: item.id }).pipe(Effect.ignore);

              return item.id;
            }),
          );

          if (!Exit.isSuccess(exit)) throw new Error("hold died");

          return { op: "hold" };
        }

        case "reply": {
          const id = `rp_${a.k}_${a.v}`;

          const exit = await on(
            app,
            Effect.gen(function* () {
              const held = yield* Held.Service;
              const inbox = yield* Inbox;

              const targets: Array<Thread> = [...app.threads];

              for (const [n, heldId] of app.helds.entries()) {
                const item = yield* held.get({ held: HeldId.make(heldId) });

                if (item.sent !== undefined)
                  targets.push({
                    thread: item.sent.thread,
                    message: item.sent.message,
                    held: n,
                    permission: item.kind === "permission",
                  });
              }

              const target =
                a.n === undefined
                  ? targets[a.k % (targets.length + 1)]
                  : targets.find((each) => each.held === a.n);

              const reply: Mutable<IncomingReply> = {
                door: machineId(a.d),
                thread: threadId(target?.thread ?? `thr_unknown_${a.k}`),
                message: messageId(id),
                text: `[${id}]`,
                answers:
                  target?.held == null
                    ? {}
                    : {
                        [`${target.message}/q-${id}`]: target.permission
                          ? (permissionAnswers[
                              a.v % permissionAnswers.length
                            ] ?? "Deny")
                          : a.v === 0
                            ? "Yes"
                            : "No",
                      },
                at: yield* DateTime.now,
              };

              // An answer can ride on a reply to another message of its thread,
              // or on one to none
              const under =
                a.v === 3
                  ? targets.find(
                      (each) =>
                        each.thread === target?.thread &&
                        each.message !== target.message,
                    )
                  : a.v % 2 === 0
                    ? target
                    : undefined;

              if (under !== undefined)
                reply.inReplyTo = messageId(under.message);

              const routed = yield* inbox.ingest(reply).pipe(
                Effect.matchCause({
                  onSuccess: (value) =>
                    Effect.succeed(
                      Routed.match(value, {
                        Held: ({ held: id }) =>
                          heldNumber(app, id) === target?.held
                            ? `Held:${target.held}`
                            : `Misplaced:${heldNumber(app, id)}`,
                        Session: () => "Session",
                        Coordinator: () => "Coordinator",
                        Duplicate: () => "Duplicate",
                      }),
                    ),
                  onFailure: () => Effect.succeed("died"),
                }),
                Effect.flatten,
              );

              return routed;
            }),
          );

          if (!Exit.isSuccess(exit)) throw new Error("reply died");

          return { op: "reply", id, outcome: exit.value };
        }

        case "dieNext": {
          const exit = await on(
            app,
            Effect.flatMap(SessionLog, (log) =>
              Effect.sync(() => {
                log.dieNext += 1;
              }),
            ),
          );

          if (!Exit.isSuccess(exit)) throw new Error("dieNext failed");

          return { op: "dieNext" };
        }

        case "answer":
        case "withdraw": {
          const id = app.helds[a.n];

          if (id === undefined) return { op: a.op };

          const exit = await on(
            app,
            Effect.gen(function* () {
              const held = yield* Held.Service;

              const item = yield* held
                .get({ held: HeldId.make(id) })
                .pipe(Effect.option);

              const choice = Option.exists(
                item,
                (found) => found.kind === "permission",
              )
                ? "allow-once"
                : "yes";

              return yield* a.op === "answer"
                ? held
                    .answer({
                      held: HeldId.make(id),
                      choice,
                      from: "dashboard",
                    })
                    .pipe(Effect.ignore)
                : held.withdraw({ held: HeldId.make(id) }).pipe(Effect.ignore);
            }),
          );

          if (!Exit.isSuccess(exit)) throw new Error(`${a.op} died`);

          return { op: a.op };
        }
      }
    } finally {
      app.inflight -= 1;
    }
  },
  observe: async (app): Promise<Snap> => {
    await settle(app);

    const read = await on(
      app,
      Effect.gen(function* () {
        const held = yield* Held.Service;
        const inbox = yield* Inbox;
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionLog;
        const coordinators = yield* Coordinators.Service;

        const items = yield* held.list({
          states: ["open", "answered", "superseded", "withdrawn"],
          area: "all",
        });

        const rows = yield* sql<{
          readonly message: string;
          readonly routed: string;
        }>`SELECT message, routed FROM inbox_routed`.pipe(Effect.orDie);

        const bodies = [
          ...sessions.wakes.map((wake) => wake.message),
          ...(yield* Effect.forEach(
            ["general", "home-assistant"],
            (coordinator) =>
              coordinators.messages({
                coordinator: CoordinatorId.make(coordinator),
              }),
          )).flatMap((messages) => messages.map((message) => message.body)),
        ];

        return { items, rows, bodies, doors: yield* inbox.doors() };
      }),
    );

    if (!Exit.isSuccess(read)) throw new Error("observe failed");

    const { items, rows, bodies, doors } = read.value;

    const deliveries: Record<string, number> = {};

    for (const body of bodies)
      for (const found of body.matchAll(/\[(rp_\d+_\d+)\]/g)) {
        const id = found[1];

        if (id !== undefined) deliveries[id] = (deliveries[id] ?? 0) + 1;
      }

    const sent = [
      ...app.states.a.sends.map((entry) => entry.send),
      ...app.states.b.sends.map((entry) => entry.send),
    ];

    const withdrawals: Record<string, number> = {};
    const archived: Record<string, number> = {};

    for (const entry of [
      ...app.states.a.withdrawals,
      ...app.states.b.withdrawals,
    ]) {
      withdrawals[entry.message] = (withdrawals[entry.message] ?? 0) + 1;

      if (entry.archive === true)
        archived[entry.thread] = (archived[entry.thread] ?? 0) + 1;
    }

    const heldSends: Record<string, number> = {};

    for (const send of sent)
      if (send.held !== undefined)
        heldSends[String(heldNumber(app, send.held))] =
          (heldSends[String(heldNumber(app, send.held))] ?? 0) + 1;

    return {
      deliveries,
      routed: rows.filter((row) => row.routed !== "").map((row) => row.message),
      pending: rows
        .filter((row) => row.routed === "")
        .map((row) => row.message),
      helds: items
        .map((item) => ({
          n: heldNumber(app, item.id),
          kind: item.kind,
          state: item.state,
          answerFrom: item.answer?.from ?? null,
          message: item.sent?.message ?? null,
          thread: item.sent?.thread ?? null,
        }))
        .toSorted((x, y) => x.n - y.n),
      withdrawals,
      archived,
      heldSends,
      doors: doors.map((door) => ({
        machine: door.machine,
        primary: door.primary,
        reachable: door.reachable,
      })),
      connected: names.filter((name) => live(app.conns[name])),
      drops: app.drops,
    };
  },
  close: async (app) => {
    for (const scope of app.scopes)
      await Effect.runPromise(Scope.close(scope, Exit.void));

    await app.runtime.dispose();
  },
});

const doorChoices = (): Array<Choice<Act>> =>
  names.flatMap((d): Array<Choice<Act>> => [
    choice<Act>({ op: "connect", d }, 2),
    choice<Act>({ op: "drop", d }),
    choice<Act>({ op: "primary", d }),
  ]);

export default test<Act, State, { inbox: typeof inboxHost }>({
  id: "inbox",
  maxSteps: 18,
  concurrency: 3,
  hosts: { inbox: inboxHost },
  state: () => ({ attempts: {} }),
  choices(w): Array<Choice<Act>> {
    const helds = w.snapshots.inbox?.helds ?? [];

    const open = helds.filter(
      (item) => item.kind === "permission" && item.state === "open",
    );

    // Permissions settled outside the Inbox beside one still open in their
    // thread: an answer to one of these must not reach the open one
    const late = helds.filter(
      (item) =>
        item.state !== "open" &&
        item.answerFrom !== "inbox" &&
        item.thread !== null &&
        open.some((other) => other.thread === item.thread),
    );

    return [
      ...late.flatMap((item): Array<Choice<Act>> =>
        [1, 2, 3].map((v) =>
          choice<Act>(
            { op: "reply", k: 100 + item.n, v, d: "a", n: item.n },
            20,
          ),
        ),
      ),
      ...(open.length === 1
        ? [choice<Act>({ op: "hold", kind: "permission" }, 30)]
        : []),
      ...doorChoices(),
      ...plainKinds.map((kind) => choice<Act>({ op: "send", kind }, 2)),
      choice<Act>({ op: "hold", kind: "held" }, 3),
      choice<Act>({ op: "hold", kind: "urgent" }),
      choice<Act>({ op: "hold", kind: "permission" }, 2),
      ...[0, 1, 2, 3].flatMap((k): Array<Choice<Act>> =>
        [0, 1, 2, 3, 4, 5].flatMap((v) =>
          names.map((d) =>
            choice<Act>({ op: "reply", k, v, d }, v < 2 ? 2 : 1),
          ),
        ),
      ),
      choice<Act>({ op: "dieNext" }),
      ...helds
        .slice(-4)
        .flatMap((item): Array<Choice<Act>> => [
          choice<Act>({ op: "answer", n: item.n }),
          choice<Act>({ op: "withdraw", n: item.n }),
        ]),
    ];
  },
  act(w, a) {
    w.hosts.inbox.send(a);
  },
  reply(w, _sent, rawReply) {
    const raw = decodeReply(rawReply);

    if (raw.op !== "reply" || raw.id === undefined || raw.outcome === undefined)
      return;

    (w.state.attempts[raw.id] ??= []).push(raw.outcome);
  },
  check(w) {
    const snap = w.snapshots.inbox;

    assert(
      snap.pending.length === 0,
      "no-claim-is-left-behind",
      String(snap.pending),
    );

    for (const [id, outcomes] of Object.entries(w.state.attempts)) {
      assert(
        !outcomes.some((outcome) => outcome.startsWith("Misplaced:")),
        "an-answer-settles-only-the-item-it-was-for",
        `${id}: ${outcomes.join(",")}`,
      );

      const taken = outcomes.filter(
        (outcome) => outcome !== "Duplicate" && outcome !== "died",
      );

      assert(
        taken.length <= 1,
        "a-reply-is-delivered-at-most-once",
        `${id}: ${outcomes.join(",")}`,
      );

      expect(
        snap.deliveries[id] ?? 0,
        `${id}-delivery-effects-match-its-route`,
      ).toEqual(
        taken.filter(
          (outcome) => outcome === "Session" || outcome === "Coordinator",
        ).length,
      );

      assert(
        taken.length === 1 || outcomes.includes("died"),
        "no-reply-is-lost",
        `${id}: ${outcomes.join(",")}`,
      );

      expect(
        snap.routed.includes(id),
        `${id}-is-routed-exactly-when-it-was-delivered`,
      ).toEqual(taken.length === 1);
    }

    for (const id of snap.routed)
      assert(
        w.state.attempts[id] !== undefined,
        "only-replies-sent-are-routed",
        id,
      );

    for (const item of snap.helds) {
      const viaHeld = Object.values(w.state.attempts).filter((outcomes) =>
        outcomes.includes(`Held:${item.n}`),
      ).length;

      expect(
        viaHeld,
        `item-${item.n}-is-answered-by-the-inbox-once-or-never`,
      ).toEqual(item.answerFrom === "inbox" ? 1 : 0);

      if (item.message === null) continue;

      const withdrawals = snap.withdrawals[item.message] ?? 0;

      assert(
        withdrawals <= 1,
        "a-question-is-withdrawn-at-most-once",
        `item ${item.n}: ${withdrawals}`,
      );

      // A permission's card is closed with a line when it's answered in the
      // Inbox too; other kinds are not
      if (
        item.state === "open" ||
        (item.answerFrom === "inbox" && item.kind !== "permission")
      )
        expect(
          withdrawals,
          `item-${item.n}-isn't-withdrawn-needlessly`,
        ).toEqual(0);
      else if (snap.drops === 0)
        expect(
          withdrawals,
          `item-${item.n}-is-withdrawn-once-when-the-doors-stayed-up`,
        ).toEqual(1);
    }

    // A permission's own thread is asked to be archived once, and only when
    // nothing in it is left open; when the doors stayed up, once its
    // permissions have all been closed, it is
    for (const [thread, count] of Object.entries(snap.archived)) {
      assert(
        count <= 1,
        "a-thread-is-archived-at-most-once",
        `${thread}: ${count}`,
      );

      const open = snap.helds.filter(
        (item) => item.thread === thread && item.state === "open",
      );

      assert(
        open.length === 0,
        "a-thread-is-archived-only-when-nothing-in-it-is-open",
        `${thread}: ${open.map((item) => item.n).join(",")}`,
      );
    }

    if (snap.drops === 0) {
      const threads = new Set(
        snap.helds.flatMap((item) =>
          item.kind === "permission" && item.thread !== null
            ? [item.thread]
            : [],
        ),
      );

      for (const thread of threads) {
        const inside = snap.helds.filter((item) => item.thread === thread);

        if (inside.some((item) => item.state === "open")) continue;

        expect(
          snap.archived[thread] ?? 0,
          `thread-${thread}-is-archived-once-its-last-permission-is-closed-when-the-doors-stayed-up`,
        ).toEqual(1);
      }
    }

    if (snap.drops === 0)
      for (const [n, count] of Object.entries(snap.heldSends))
        assert(
          count <= 1,
          "send-to-inbox-sends-once",
          `item ${n} was sent ${count} times`,
        );

    assert(
      snap.doors.filter((door) => door.primary).length <= 1,
      "one-primary-door",
      JSON.stringify(snap.doors),
    );

    for (const name of names) {
      const entry = snap.doors.find((door) => door.machine === name);

      if (snap.connected.includes(name))
        assert(
          entry?.reachable === true,
          "a-connected-door-is-reachable",
          `${name}: ${JSON.stringify(snap.doors)}`,
        );
      else
        assert(
          entry === undefined || !entry.reachable,
          "a-dropped-door-is-unreachable",
          `${name}: ${JSON.stringify(snap.doors)}`,
        );
    }
  },
});
