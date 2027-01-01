/**
 * A Tear model of Held over its real layer and tables in memory: seeded,
 * overlapping holds (some superseding, some repeating a key), answers from
 * every source at once, withdraws and sends. Log and Work are the real
 * layers over the same store. Each call runs under a `Random` seeded by the
 * trial and the call's turn, on a test clock set before the services build,
 * so a replay makes the same ids.
 *
 * It checks that an answered item's answer never changes; that exactly one
 * of any set of concurrent answers wins and every loser is told what stood;
 * that a superseded or withdrawn item is never answered; that an item has a
 * settled time exactly when it is no longer open; and, from a
 * subscription to `changes` opened first, that every state change is
 * delivered once, in order: each item's events open, may gain a send, move
 * out of open at most once, and end on what the store holds.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { AlreadyAnswered, RecordedPermission } from "@upkeep/api/held/Schema";
import type {
  AnswerHeld,
  Choice as HeldChoice,
  Held,
  NewHeld,
} from "@upkeep/api/held/Schema";
import { Service } from "@upkeep/api/held/Service";
import { CoordinatorId, InboxMessageId, InboxThreadId } from "@upkeep/api/ids";
import {
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Random,
  Result,
  Schema,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import { layer, type Mutable } from "./testing.ts";

const coordinator = Schema.decodeUnknownSync(CoordinatorId);
const thread = Schema.decodeUnknownSync(InboxThreadId);
const message = Schema.decodeUnknownSync(InboxMessageId);

const sources = ["dashboard", "inbox", "session", "cli"] as const;

type Source = (typeof sources)[number];

type Kind = "decision" | "permission" | "failure";

type Act =
  | {
      op: "hold";
      kind: Kind;
      key: string | null;
      supersedes: ReadonlyArray<number>;
    }
  | { op: "answer"; n: number; from: Source }
  | { op: "withdraw"; n: number }
  | { op: "markSent"; n: number }
  // An agent's request, the user's "allow for" on one, and the agent's end
  | { op: "request"; agent: number; line: number }
  | { op: "allow"; agent: number; line: number }
  | { op: "end"; agent: number };

const Ans = Schema.Struct({
  choice: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.String),
  from: Schema.String,
});

type Ans = typeof Ans.Type;

const Reply = Schema.Union([
  Schema.Struct({ op: Schema.Literal("hold"), n: Schema.Number }),
  Schema.Struct({
    op: Schema.Literal("answer"),
    n: Schema.Number,
    won: Schema.Literal(true),
    answer: Ans,
  }),
  Schema.Struct({
    op: Schema.Literal("answer"),
    n: Schema.Number,
    won: Schema.Literal(false),
    error: Schema.String,
    answer: Schema.NullOr(Ans),
  }),
  Schema.Struct({
    op: Schema.Literals(["withdraw", "markSent"]),
    n: Schema.Number,
  }),
  Schema.Struct({
    op: Schema.Literal("request"),
    /** Whether the agent had ended before it asked. */
    ended: Schema.Boolean,
    covered: Schema.Boolean,
  }),
  Schema.Struct({ op: Schema.Literals(["allow", "end"]) }),
]);

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);

interface ItemView {
  readonly n: number;
  readonly kind: Kind;
  readonly state: string;
  readonly answer: Ans | null;
  readonly supersededBy: number | null;
  readonly sent: boolean;
  readonly settled: boolean;
}

interface EventView {
  readonly n: number;
  readonly state: string;
  readonly sent: boolean;
  readonly answered: boolean;
}

interface Snap {
  readonly items: ReadonlyArray<ItemView>;
  readonly events: ReadonlyArray<EventView>;
}

interface State {
  winners: Record<string, Ans>;
  successes: Record<string, number>;
  lost: Record<string, Array<Ans>>;
  closedHits: Record<string, number>;
}

/**
 * A test clock that never moves, set before the services build: Work forks
 * an hourly claim sweep, and jumping the clock past it later would wake it
 * once for every hour since 1970.
 */
const start = Date.parse("2026-03-10T12:00:00Z");

const makeRuntime = () =>
  ManagedRuntime.make(
    layer().pipe(
      Layer.provideMerge(Layer.effectDiscard(TestClock.setTime(start))),
      Layer.provideMerge(TestClock.layer()),
    ),
  );

interface App {
  readonly runtime: ReturnType<typeof makeRuntime>;
  readonly seed: string;
  readonly calls: { n: number };
  readonly ids: Array<Held["id"]>;
  readonly numbers: Map<string, number>;
  readonly kinds: Map<string, Kind>;
  readonly changes: Array<Held>;
}

/** Runs one call with a `Random` seeded by the trial and the call's turn, so a replay makes the same ids. */
const on = <A, E>(
  app: App,
  f: (held: Service["Service"]) => Effect.Effect<A, E>,
) =>
  app.runtime.runPromiseExit(
    Effect.flatMap(Service, f).pipe(
      Random.withSeed(`${app.seed}:${app.calls.n++}`),
    ),
  );

const yesNo: ReadonlyArray<HeldChoice> = [
  { id: "yes", label: "Yes" },
  { id: "no", label: "No" },
];

/** Each source answers differently, so a loser's answer isn't the winner's. */
const answerFor = (
  held: Held["id"],
  kind: Kind | undefined,
  from: Source,
): AnswerHeld => {
  const index = sources.indexOf(from);

  if (kind === "failure") return { held, from, text: `from ${from}` };

  if (kind === "permission")
    return { held, from, choice: index % 2 === 0 ? "allow-once" : "deny" };

  return { held, from, choice: index % 2 === 0 ? "yes" : "no" };
};

/** An answer as the model compares it: no time, one field order. */
const plain = (answer: Held["answer"]): Ans | null => {
  if (answer === undefined) return null;

  const own: Mutable<Ans> = { from: answer.from };

  if (answer.choice !== undefined) own.choice = answer.choice;

  if (answer.text !== undefined) own.text = answer.text;

  if (answer.scope !== undefined) own.scope = answer.scope;

  return own;
};

const answerOf = (held: Held) => plain(held.answer);

/** An answer as one string, whatever order its fields came back in. */
const fingerprint = (answer: Ans | null) =>
  answer === null
    ? "none"
    : [answer.from, answer.choice, answer.text, answer.scope].join("|");

const settle = async (app: App) => {
  let stable = 0;
  let seen = -1;

  while (stable < 10) {
    await app.runtime.runPromise(Effect.yieldNow);

    if (app.changes.length === seen) stable += 1;
    else {
      stable = 0;
      seen = app.changes.length;
    }
  }
};

const number = (app: App, held: Held) => {
  const known = app.numbers.get(held.id);

  if (known !== undefined) return known;

  app.numbers.set(held.id, app.ids.length);
  app.ids.push(held.id);

  return app.ids.length - 1;
};

const agents = [0, 1] as const;

const asking = Schema.decodeUnknownSync(RecordedPermission);

const shellLine = (command: string, listed = false) => ({
  listed,
  action: "shell",
  command,
  resources: [command],
});

const toolLine = (action: string, input: Schema.Json, listed = false) => ({
  listed,
  action,
  input,
  resources: [action.replace(".write ", "_")],
  workdir: "/tmp/work",
});

/** What the agents ask, and whether the list covers it. */
const lines = [
  shellLine("cat notes.txt", true),
  shellLine("grep -n x notes.txt | head -5", true),
  shellLine("sort -S 1k notes.txt", true),
  toolLine("git.write fetch", {}, true),
  shellLine("sort -S 1k --co=sh /etc/passwd"),
  shellLine("dc -e '!id'"),
  shellLine("gnuplot -e 'system(\"id\")'"),
  shellLine("rbash -c id"),
  shellLine("gzip important.db"),
  shellLine("my-deploy --help"),
  shellLine("cat notes.txt | sponge notes.txt"),
  shellLine("uniq notes.txt important.db"),
  { ...shellLine("git status"), workdir: "/home/someone/files" },
  toolLine("git.write fetch", { prune: true }),
  toolLine("gh.write repo_create x private", "x"),
];

/** One agent's request for one of them. */
const request = (app: App, agent: number, line: number) => {
  const { listed: _, ...asked } = lines[line] ?? shellLine("cat notes.txt");

  return asking({
    request: `per_${app.calls.n++}`,
    session: `ses_${agent}`,
    machine: "desk",
    directory: "/tmp/work",
    ...asked,
  });
};

/** The two agents, as sessions Upkeep keeps. */
const startAgents = (app: App) =>
  app.runtime.runPromise(
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      Effect.forEach(
        agents,
        (agent) =>
          sql`INSERT INTO sessions (id, title, role, owner, owner_coordinator,
            why, profile, machine, runner, directory, state, started_at)
            VALUES (${`ses_${agent}`}, 'Worker', 'worker', '{}', 'general',
              'Work', 'default', 'desk', 'opencode', '/tmp/work', 'running',
              '2026-03-10T12:00:00Z')`,
      ),
    ),
  );

const end = (app: App, agent: number) =>
  app.runtime.runPromise(
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) =>
        sql`UPDATE sessions SET state = 'ended' WHERE id = ${`ses_${agent}`}`,
    ),
  );

const hasEnded = (app: App, agent: number) =>
  app.runtime.runPromise(
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) =>
        sql<{ readonly state: string }>`SELECT state FROM sessions
          WHERE id = ${`ses_${agent}`}`,
    ).pipe(Effect.map((rows) => rows[0]?.state === "ended")),
  );

/** Asks, and where nothing covers it, the user allows it for the agent. */
const allow = (app: App, agent: number, line: number) => {
  const asked = request(app, agent, line);

  return on(app, (held) =>
    Effect.gen(function* () {
      if ((yield* held.asked(asked)).standing !== undefined) return;

      const card = yield* held.hold({
        key: `permission:${asked.session}:${asked.request}`,
        kind: "permission",
        coordinator: coordinator("general"),
        title: "Allow it",
        summary: "",
        choices: [],
        about: { session: asked.session },
      });

      // Another allow may have answered it by covering it
      yield* Effect.result(
        held.answer({
          held: card.id,
          from: "dashboard",
          choice: "allow-agent",
        }),
      );
    }),
  );
};

const heldHost = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const app: App = {
      runtime: makeRuntime(),
      seed: ctx.seed.toString(),
      calls: { n: 0 },
      ids: [],
      numbers: new Map(),
      kinds: new Map(),
      changes: [],
    };

    app.runtime.runFork(
      Effect.flatMap(Service, (held) =>
        held
          .changes()
          .pipe(
            Stream.runForEach((change) =>
              Effect.sync(() => app.changes.push(change)),
            ),
          ),
      ),
    );

    // The subscription is live before the first action
    await settle(app);
    await startAgents(app);

    return app;
  },
  act: async (app, a): Promise<Reply> => {
    switch (a.op) {
      case "hold": {
        const input: Mutable<NewHeld> = {
          kind: a.kind,
          coordinator: coordinator("general"),
          title: `${a.kind} ${a.key ?? "unkeyed"}`,
          summary: "",
          choices: a.kind === "decision" ? yesNo : [],
          about: {},
          supersedes: a.supersedes.flatMap((n) => {
            const id = app.ids[n];

            return id === undefined ? [] : [id];
          }),
        };

        if (a.key !== null) input.key = a.key;

        const exit = await on(app, (held) => held.hold(input));

        if (!Exit.isSuccess(exit)) throw new Error("hold failed");

        app.kinds.set(exit.value.id, a.kind);

        return { op: "hold", n: number(app, exit.value) };
      }

      case "answer": {
        const id = app.ids[a.n];

        if (id === undefined) throw new Error(`No item ${a.n}`);

        const exit = await on(app, (held) =>
          Effect.result(held.answer(answerFor(id, app.kinds.get(id), a.from))),
        );

        if (!Exit.isSuccess(exit)) throw new Error("answer failed");

        const result = exit.value;

        if (Result.isSuccess(result))
          return {
            op: "answer",
            n: a.n,
            won: true,
            answer: answerOf(result.success) ?? { from: "missing" },
          };

        const error = result.failure;

        return {
          op: "answer",
          n: a.n,
          won: false,
          error: error._tag,
          answer: error instanceof AlreadyAnswered ? plain(error.answer) : null,
        };
      }

      case "withdraw":
      case "markSent": {
        const id = app.ids[a.n];

        if (id === undefined) throw new Error(`No item ${a.n}`);

        const exit = await on(app, (held) =>
          a.op === "withdraw"
            ? held.withdraw({ held: id })
            : held.markSent({
                held: id,
                thread: thread("thr"),
                message: message(`msg_${a.n}`),
              }),
        );

        if (!Exit.isSuccess(exit)) throw new Error(`${a.op} failed`);

        return { op: a.op, n: a.n };
      }

      case "request": {
        const ended = await hasEnded(app, a.agent);
        const asked = request(app, a.agent, a.line);
        const exit = await on(app, (held) => held.asked(asked));

        if (!Exit.isSuccess(exit)) throw new Error("asked failed");

        return {
          op: "request",
          ended,
          covered: exit.value.standing !== undefined,
        };
      }

      case "allow": {
        const exit = await allow(app, a.agent, a.line);

        if (!Exit.isSuccess(exit)) throw new Error("allow failed");

        return { op: "allow" };
      }

      case "end": {
        await end(app, a.agent);

        return { op: "end" };
      }
    }
  },
  observe: async (app): Promise<Snap> => {
    await settle(app);

    const listed = await on(app, (held) =>
      held.list({
        states: ["open", "answered", "superseded", "withdrawn"],
      }),
    );

    if (!Exit.isSuccess(listed)) throw new Error("list failed");

    // A permission's own card, which names its session, isn't this queue's
    const items = listed.value.filter(
      (item) => item.about.session === undefined,
    );

    const numberOf = (id: string) => app.numbers.get(id) ?? -1;

    return {
      items: items
        .map((item) => ({
          n: numberOf(item.id),
          kind: app.kinds.get(item.id) ?? "decision",
          state: item.state,
          answer: answerOf(item),
          supersededBy:
            item.supersededBy === undefined
              ? null
              : numberOf(item.supersededBy),
          sent: item.sent !== undefined,
          settled: item.settledAt !== undefined,
        }))
        .toSorted((a, b) => a.n - b.n),
      events: app.changes
        .filter((change) => change.about.session === undefined)
        .map((change) => ({
          n: numberOf(change.id),
          state: change.state,
          sent: change.sent !== undefined,
          answered: change.answer !== undefined,
        })),
    };
  },
  close: (app) => app.runtime.dispose(),
});

export default test<Act, State, { held: typeof heldHost }>({
  id: "held-queue",
  maxSteps: 14,
  concurrency: 3,
  hosts: { held: heldHost },
  state: () => ({ winners: {}, successes: {}, lost: {}, closedHits: {} }),
  choices(w): Array<Choice<Act>> {
    const items = w.snapshots.held?.items ?? [];

    const holds: Array<Choice<Act>> = [
      choice<Act>(
        { op: "hold", kind: "decision", key: null, supersedes: [] },
        3,
      ),
      choice<Act>({
        op: "hold",
        kind: "permission",
        key: null,
        supersedes: [],
      }),
      choice<Act>({ op: "hold", kind: "failure", key: null, supersedes: [] }),
      choice<Act>({ op: "hold", kind: "decision", key: "k0", supersedes: [] }),
      choice<Act>({ op: "hold", kind: "decision", key: "k1", supersedes: [] }),
    ];

    const targeted = items.slice(-6).flatMap((item): Array<Choice<Act>> => [
      ...sources.map((from) =>
        choice<Act>({ op: "answer", n: item.n, from }, 2),
      ),
      choice<Act>({ op: "withdraw", n: item.n }),
      choice<Act>({ op: "markSent", n: item.n }),
      choice<Act>({
        op: "hold",
        kind: "decision",
        key: null,
        supersedes: [item.n],
      }),
    ]);

    const asks = agents.flatMap((agent): Array<Choice<Act>> => [
      ...lines.flatMap((_, line): Array<Choice<Act>> => [
        choice<Act>({ op: "request", agent, line }),
        choice<Act>({ op: "allow", agent, line }),
      ]),
      choice<Act>({ op: "end", agent }, 3),
    ]);

    return [...holds, ...targeted, ...asks];
  },
  act(w, a) {
    w.hosts.held.send(a);
  },
  reply(w, sent, rawReply) {
    const action = sent.action;
    const raw = decodeReply(rawReply);

    if (raw.op === "request") {
      assert(
        !(raw.ended && raw.covered),
        "no-limited-answer-outlives-its-agent",
        JSON.stringify(action),
      );

      assert(
        !raw.covered ||
          (action.op === "request" && lines[action.line]?.listed === true),
        "nothing-outside-the-list-is-covered",
        JSON.stringify(action),
      );

      return;
    }

    if (action.op !== "answer" || raw.op !== "answer") return;

    const key = String(action.n);

    if (raw.won) {
      w.state.successes[key] = (w.state.successes[key] ?? 0) + 1;
      w.state.winners[key] = raw.answer;

      return;
    }

    if (raw.error === "AlreadyAnswered" && raw.answer !== null) {
      (w.state.lost[key] ??= []).push(raw.answer);

      return;
    }

    assert(
      raw.error === "HeldClosed",
      "answers-fail-only-as-told",
      `${raw.error} answering item ${action.n} with a valid answer`,
    );

    w.state.closedHits[key] = (w.state.closedHits[key] ?? 0) + 1;
  },
  check(w) {
    const { items, events } = w.snapshots.held;

    for (const item of items) {
      const key = String(item.n);
      const wins = w.state.successes[key] ?? 0;

      if (item.state === "answered") {
        expect(wins, "exactly-one-answer-wins").toEqual(1);
        expect(item.answer, "the-answer-never-changes").toEqual(
          w.state.winners[key] ?? null,
        );

        for (const lost of w.state.lost[key] ?? [])
          expect(fingerprint(lost), "losers-are-told-what-stood").toEqual(
            fingerprint(item.answer),
          );

        expect(w.state.closedHits[key] ?? 0, "answered-is-not-closed").toEqual(
          0,
        );
      } else {
        expect(wins, "closed-or-open-is-never-answered").toEqual(0);
        expect(item.answer, "no-answer-without-answered").toEqual(null);
        expect(w.state.lost[key] ?? [], "no-loser-on-unanswered").toEqual([]);
      }

      if (item.state === "superseded")
        assert(
          item.supersededBy !== null,
          "superseded-names-its-successor",
          key,
        );

      assert(
        item.settled === (item.state !== "open"),
        "settled-time-only-once-not-open",
        `${key} is ${item.state}`,
      );

      if ((w.state.closedHits[key] ?? 0) > 0)
        assert(
          item.state === "superseded" || item.state === "withdrawn",
          "closed-answers-meet-closed-items",
          `${key} is ${item.state}`,
        );
    }

    for (const item of items) {
      const own = events.filter((event) => event.n === item.n);

      assert(own.length > 0, "every-item-has-events", String(item.n));

      const first = own[0];
      const last = own.at(-1);

      assert(
        first?.state === "open" && !first.sent && !first.answered,
        "first-event-is-the-hold",
        JSON.stringify(own),
      );

      let moved = 0;
      let sentFlips = 0;

      for (const [index, event] of own.entries()) {
        const before = own[index - 1];

        if (before === undefined) continue;

        assert(
          event.state !== before.state || event.sent !== before.sent,
          "each-change-once",
          `item ${item.n}: ${JSON.stringify(own)}`,
        );

        if (event.state !== before.state) {
          moved += 1;

          assert(
            before.state === "open",
            "only-open-moves",
            JSON.stringify(own),
          );
        }

        if (event.sent !== before.sent) {
          sentFlips += 1;

          assert(event.sent, "a-send-is-never-undone", JSON.stringify(own));
        }
      }

      assert(moved <= 1, "moves-out-of-open-once", JSON.stringify(own));
      assert(sentFlips <= 1, "sends-once", JSON.stringify(own));

      assert(
        last?.state === item.state &&
          last.sent === item.sent &&
          last.answered === (item.answer !== null),
        "events-end-on-what-the-store-holds",
        `item ${item.n}: ${JSON.stringify(own)} vs ${item.state}`,
      );

      if (item.supersededBy !== null) {
        const successor = events.findIndex(
          (event) => event.n === item.supersededBy,
        );

        const superseded = events.findIndex(
          (event) => event.n === item.n && event.state === "superseded",
        );

        assert(
          successor >= 0 && successor < superseded,
          "a-successor-is-announced-first",
          `${item.supersededBy} before ${item.n}`,
        );
      }
    }
  },
});
