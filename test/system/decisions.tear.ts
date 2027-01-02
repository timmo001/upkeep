/**
 * Proofs 5 and 6 of the trial, decisions, over the real server and two real
 * workers (`fixtures/kit.ts` says how they run), with OpenCode's and the
 * Inbox's stand-ins: a session asks and is answered once in the session and
 * once in the Inbox and carries on each time; the first answer stands and
 * the other side is withdrawn; only what the Inbox is for reaches it; an
 * empty day sends no Daily summary.
 *
 * Each trial runs every scenario once, `emptyDay` first (a day with a push
 * isn't empty) and the rest in an order the seed picks:
 *
 * - `emptyDay`: the Daily summary run by hand on a day with nothing notable
 *   ends with nothing: no agent starts, nothing reaches the Inbox.
 * - `session`: a builder asks an urgent question, which the Inbox door
 *   sends; the plugin answers it from the session. The session is woken once
 *   and the Inbox question is withdrawn, once.
 * - `inbox`: the same, answered in the Inbox instead: the door's watcher
 *   (every 30 seconds) answers the held item and wakes the session once;
 *   the question stands, as he answered it there.
 * - `firstStands`: answered in the dashboard, then again from the session:
 *   the second answer fails `AlreadyAnswered` with the first, and the
 *   session was woken once.
 * - `reach`: a decision, a permission, a review, a failure, a landing report
 *   and an output held without urgency stay out of the Inbox until Send to
 *   Inbox, which sends each once, except the permission, which blocks a
 *   session and goes by itself; an urgent one goes by itself.
 * - `busyDay`: after a push, the same run sends the Inbox one summary of it,
 *   so the quiet day wasn't quiet by accident. The workers read the pushed
 *   commit from a GitHub stand-in.
 *
 * Across the trial: every answer reaches its session at most once, and no
 * Inbox question is withdrawn twice.
 */
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { Service as Automations } from "@upkeep/api/automations/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import type { HeldKind } from "@upkeep/api/held/Schema";
import {
  AutomationId,
  CoordinatorId,
  type HeldId,
  RepoSlug,
  type RunId,
  type SessionId,
  Sha,
} from "@upkeep/api/ids";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Fired, type Queued } from "@upkeep/api/runs/Schema";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { Service as Summary } from "@upkeep/api/summary/Service";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Effect, Predicate, Result, Schema } from "effect";
import {
  type App,
  asPlugin,
  closeApp,
  endOf,
  getHeld,
  newWork,
  on,
  openApp,
  promptsTo,
  questionState,
  sentToInbox,
  startSession,
  withdrawalsOf,
  workerA,
} from "./fixtures/kit.ts";
import { waitFor } from "./local.ts";

const scenarios = [
  "emptyDay",
  "session",
  "inbox",
  "firstStands",
  "reach",
  "busyDay",
] as const;

type Scenario = (typeof scenarios)[number];

type Act = { readonly op: Scenario };

interface State {
  readonly done: Array<Scenario>;
}

const coordinatorId = Schema.decodeSync(CoordinatorId);
const automationId = Schema.decodeSync(AutomationId);

const kestrel = coordinatorId("kestrel");

/** The commit the busy day pushed, and its parent. */
const pushed = Sha.make("a".repeat(40));
const under = "b".repeat(40);

/** GitHub's stand-in: the one commit the busy day pushed, and nothing else. */
const serveGitHub = () =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (incoming) =>
      new URL(incoming.url).pathname === `/repos/acme/busy/commits/${pushed}`
        ? Response.json({
            sha: pushed,
            commit: { message: "Fix a typo" },
            parents: [{ sha: under }],
          })
        : new Response("{}", { status: 404 }),
  });

const heldKinds: ReadonlyArray<HeldKind> = [
  "decision",
  "permission",
  "review",
  "failure",
  "landing",
  "output",
];

type Reply =
  | {
      readonly op: "emptyDay";
      readonly loaded: boolean;
      readonly decision: string;
      readonly result: string | undefined;
      readonly agents: number;
      readonly sent: number;
      /** What the run logged, for a failure to name its cause. */
      readonly log: ReadonlyArray<string>;
    }
  | {
      readonly op: "session";
      readonly from: string | undefined;
      readonly choice: string | undefined;
      readonly delivered: number;
      readonly question: string | undefined;
      readonly notes: ReadonlyArray<string>;
    }
  | {
      readonly op: "inbox";
      readonly from: string | undefined;
      readonly choice: string | undefined;
      readonly delivered: number;
      readonly question: string | undefined;
      readonly notes: ReadonlyArray<string>;
    }
  | {
      readonly op: "firstStands";
      readonly again: string;
      readonly stood: string | undefined;
      readonly standingFrom: string | undefined;
      readonly delivered: number;
      readonly other: number;
      readonly notes: ReadonlyArray<string>;
    }
  | {
      readonly op: "reach";
      readonly kinds: ReadonlyArray<HeldKind>;
      /** Messages sent before anyone pressed Send to Inbox. */
      readonly early: number;
      readonly sentEarly: number;
      /** Messages once each had been pressed. */
      readonly pressed: number;
      readonly repeatedSame: boolean;
      /** Messages after pressing again and the urgent one, less the urgent one. */
      readonly afterRepeat: number;
      readonly urgent: boolean;
    }
  | {
      readonly op: "busyDay";
      readonly decision: string;
      readonly result: string | undefined;
      /** The messages the run sent to the Inbox. */
      readonly sent: ReadonlyArray<string>;
      readonly log: ReadonlyArray<string>;
    };

interface Snap {
  readonly last: Reply | undefined;
  /** How many times each expected answer reached its session. */
  readonly delivered: ReadonlyArray<number>;
  /** How many withdrawals each Inbox message got. */
  readonly withdrawals: Readonly<Record<string, number>>;
}

interface Expected {
  readonly session: SessionId;
  readonly text: string;
}

interface Decisions extends App {
  last: Reply | undefined;
  readonly expected: Array<Expected>;
  readonly github: ReturnType<typeof serveGitHub>;
}

const open = async (ctx: { readonly seed: bigint }): Promise<Decisions> => {
  const github = serveGitHub();

  const app = await openApp(ctx, {
    automations: ["daily-summary"],
    github: github.url.origin,
    pages: { "coordinators/kestrel.md": "# Kestrel coordinator\n\nNotes.\n" },
  });

  return Object.assign(app, { github, last: undefined, expected: [] });
};

const close = async (app: Decisions) => {
  await closeApp(app);
  await app.github.stop(true);
};

const delivered = (app: Decisions, expected: Expected) =>
  promptsTo(app, workerA, expected.session).filter((prompt) =>
    prompt.text.includes(expected.text),
  ).length;

/** A builder under new Kestrel work on `worker-a`, which asks an urgent question the door sends. */
const asking = async (app: Decisions, n: number) => {
  const work = await newWork(app, `Ship change ${n}`, kestrel);

  const session = await startSession(app, {
    title: `Change ${n}`,
    role: "builder",
    why: "Makes a change and asks before shipping it",
    prompt: "Make the change, then ask before shipping it.",
    work: work.id,
    machine: workerA,
  });

  const item = await on(
    app,
    Effect.flatMap(Held, (held) =>
      held.hold({
        kind: "asks-you",
        coordinator: kestrel,
        title: `Ship change ${n}?`,
        summary: "The change is ready.",
        choices: [
          { id: "ship", label: `Ship it ${n}` },
          { id: "wait", label: `Wait ${n}` },
        ],
        recommendation: "ship",
        about: { session: session.id, work: work.id },
        urgent: true,
      }),
    ),
  );

  const sent = await waitFor(
    "the question to reach the Inbox",
    async () => (await getHeld(app, item.id)).sent,
  );

  return { session, item, sent };
};

const expecting = (app: Decisions, session: SessionId, text: string) => {
  const expected = { session, text };

  app.expected.push(expected);

  return expected;
};

const reaches = (app: Decisions, expected: Expected) =>
  waitFor("the answer to reach the session", () =>
    delivered(app, expected) > 0 ? true : undefined,
  );

const withdrawn = (app: Decisions, message: string) =>
  waitFor("the Inbox question to be withdrawn", () =>
    questionState(app, message) === "replaced" ? true : undefined,
  );

const logOf = async (app: Decisions, run: RunId) =>
  (
    await on(
      app,
      Effect.flatMap(Log, (log) => log.read({ run, limit: 20 })),
    )
  ).entries.map((entry) => entry.text);

const agentsOf = (app: Decisions, run: RunId) =>
  on(
    app,
    Effect.flatMap(Sessions, (sessions) => sessions.list({ run })),
  );

const decisionOf = (queued: Queued) =>
  Predicate.isTagged(queued.decision, "Refused")
    ? `Refused ${queued.decision.reason}`
    : queued.decision._tag;

/** The Daily summary, by hand, as `upkeep run` would. */
const summarise = (app: Decisions) =>
  on(
    app,
    Effect.gen(function* () {
      const automations = yield* Automations;
      const runs = yield* Runs;

      const listed = yield* automations.list({});

      const queued = yield* runs.queue({
        automation: automationId("daily-summary"),
        fired: Fired.cases.ByHand.make({ by: "cli" }),
      });

      return {
        loaded: listed.some(
          (each) => each.definition.id === automationId("daily-summary"),
        ),
        queued,
      };
    }),
  );

const resultOf = (ended: ReturnType<typeof endOf>) =>
  ended !== undefined && Predicate.isTagged(ended, "Ended")
    ? ended.result
    : undefined;

const emptyDay = async (app: Decisions): Promise<Reply> => {
  const before = sentToInbox(app).length;
  const { loaded, queued } = await summarise(app);
  const run = queued.run;

  const ended =
    run === undefined
      ? undefined
      : await waitFor(
          "the empty day's run to end",
          () => endOf(app, run.id),
          45_000,
        );

  return {
    op: "emptyDay",
    loaded,
    decision: decisionOf(queued),
    result: resultOf(ended),
    agents: run === undefined ? 0 : (await agentsOf(app, run.id)).length,
    sent: sentToInbox(app).length - before,
    log: run === undefined ? [] : await logOf(app, run.id),
  };
};

const answeredIn = async (app: Decisions, item: HeldId, message: string) => {
  const answered = await getHeld(app, item);

  return {
    from: answered.answer?.from,
    choice: answered.answer?.choice,
    notes: withdrawalsOf(app, message),
  };
};

const sessionAnswer = async (app: Decisions): Promise<Reply> => {
  const n = ++app.turn;
  const { session, item, sent } = await asking(app, n);
  const expected = expecting(app, session.id, `Ship it ${n}`);

  await asPlugin(app, (client) =>
    client["held.answer"]({ held: item.id, choice: "ship", from: "session" }),
  );

  await reaches(app, expected);
  await withdrawn(app, sent.message);

  return {
    op: "session",
    ...(await answeredIn(app, item.id, sent.message)),
    delivered: delivered(app, expected),
    question: questionState(app, sent.message),
  };
};

const inboxAnswer = async (app: Decisions): Promise<Reply> => {
  const n = ++app.turn;
  const { session, item, sent } = await asking(app, n);
  const label = `Ship it ${n}`;
  const expected = expecting(app, session.id, label);

  app.inbox.now = Date.now();
  app.inbox.person(
    sent.thread,
    label,
    { [`q-${sent.message}`]: label },
    { replyTo: sent.message },
  );

  // The door's watcher looks every 30 seconds
  await waitFor(
    "the item to be answered",
    async () =>
      (await getHeld(app, item.id)).state === "answered" ? true : undefined,
    45_000,
  );

  await reaches(app, expected);

  return {
    op: "inbox",
    ...(await answeredIn(app, item.id, sent.message)),
    delivered: delivered(app, expected),
    question: questionState(app, sent.message),
  };
};

const firstStands = async (app: Decisions): Promise<Reply> => {
  const n = ++app.turn;
  const { session, item, sent } = await asking(app, n);
  const first = expecting(app, session.id, `Wait ${n}`);
  const second = expecting(app, session.id, `Ship it ${n}`);

  await on(
    app,
    Effect.flatMap(Held, (held) =>
      held.answer({ held: item.id, choice: "wait", from: "dashboard" }),
    ),
  );

  await reaches(app, first);
  await withdrawn(app, sent.message);

  const again = await asPlugin(app, (client) =>
    client["held.answer"]({
      held: item.id,
      choice: "ship",
      from: "session",
    }).pipe(Effect.result),
  );

  const standing = Result.isFailure(again)
    ? Predicate.isTagged(again.failure, "AlreadyAnswered")
      ? again.failure.answer
      : undefined
    : undefined;

  return {
    op: "firstStands",
    again: Result.isFailure(again) ? again.failure._tag : "answered again",
    stood: standing?.choice,
    standingFrom: standing?.from,
    delivered: delivered(app, first),
    other: delivered(app, second),
    notes: withdrawalsOf(app, sent.message),
  };
};

const reach = async (app: Decisions): Promise<Reply> => {
  const n = ++app.turn;
  const before = sentToInbox(app).length;

  const items = await on(
    app,
    Effect.flatMap(Held, (held) =>
      Effect.forEach(heldKinds, (kind) =>
        held.hold({
          kind,
          coordinator: kestrel,
          title: `A ${kind} ${n}`,
          summary: `Holds a ${kind}.`,
          choices: [{ id: "ok", label: "Fine" }],
          about: {},
        }),
      ),
    ),
  );

  // Only the permission blocks a session, so only it goes on its own
  await Bun.sleep(1500);

  const early = sentToInbox(app).length - before;
  const kept = await Promise.all(items.map((item) => getHeld(app, item.id)));

  const pressed = await on(
    app,
    Effect.flatMap(Inbox, (inbox) =>
      Effect.forEach(items, (item) => inbox.sendHeld({ held: item.id })),
    ),
  );

  const sentAll = sentToInbox(app).length - before;

  const repeated = await on(
    app,
    Effect.flatMap(Inbox, (inbox) =>
      Effect.forEach(items, (item) => inbox.sendHeld({ held: item.id })),
    ),
  );

  const loud = await on(
    app,
    Effect.flatMap(Held, (held) =>
      held.hold({
        kind: "failure",
        coordinator: kestrel,
        title: `A failure that breaks others ${n}`,
        summary: "Its coordinator couldn't fix it.",
        choices: [{ id: "ok", label: "Fine" }],
        about: {},
        urgent: true,
      }),
    ),
  );

  const urgent = await waitFor(
    "the urgent failure to reach the Inbox",
    async () => (await getHeld(app, loud.id)).sent,
  );

  return {
    op: "reach",
    kinds: items.map((item) => item.kind),
    early,
    sentEarly: kept.filter((item) => item.sent !== undefined).length,
    pressed: sentAll,
    repeatedSame: repeated.every(
      (each, index) => each.message === pressed[index]?.message,
    ),
    afterRepeat: sentToInbox(app).length - before - 1,
    urgent: urgent.message.length > 0,
  };
};

const busyDay = async (app: Decisions): Promise<Reply> => {
  const before = sentToInbox(app).length;

  // A push inside the last day makes the day worth a summary
  await on(
    app,
    Effect.flatMap(Summary, (summary) =>
      summary.add({
        repo: RepoSlug.make("acme/busy"),
        branch: "main",
        commit: pushed,
        line: "Fixed a typo.",
      }),
    ),
  );

  const { queued } = await summarise(app);
  const run = queued.run;

  const ended =
    run === undefined
      ? undefined
      : await waitFor(
          "the busy day's run to end",
          () => endOf(app, run.id),
          45_000,
        );

  return {
    op: "busyDay",
    decision: decisionOf(queued),
    result: resultOf(ended),
    sent: sentToInbox(app)
      .slice(before)
      .map((message) => message.body),
    log: run === undefined ? [] : await logOf(app, run.id),
  };
};

const scenario: Record<Scenario, (app: Decisions) => Promise<Reply>> = {
  emptyDay,
  session: sessionAnswer,
  inbox: inboxAnswer,
  firstStands,
  reach,
  busyDay,
};

const observe = (app: Decisions): Snap => ({
  last: app.last,
  delivered: app.expected.map((each) => delivered(app, each)),
  withdrawals: Object.fromEntries(
    sentToInbox(app).map((message) => [
      message.id,
      withdrawalsOf(app, message.id).length,
    ]),
  ),
});

const system = host<Decisions, Act, Reply, Snap>({
  open,
  act: async (app, a) => {
    app.last = await scenario[a.op](app);

    return app.last;
  },
  observe: async (app) => observe(app),
  close,
});

/** The latest scenario's reply, judged once, at the check after it. */
const judge = (reply: Reply) => {
  switch (reply.op) {
    case "emptyDay":
      assert(
        reply.loaded,
        "daily-summary-loaded",
        "the definition isn't there",
      );
      expect(reply.decision, "empty-day-queued").toEqual("Queued");
      assert(
        reply.result === "nothing",
        "empty-day-ends-with-nothing",
        `${reply.result}: ${reply.log.join(" | ")}`,
      );
      expect(reply.agents, "empty-day-starts-no-agent").toEqual(0);
      expect(reply.sent, "empty-day-sends-no-summary").toEqual(0);

      return;
    case "session":
      expect(reply.from, "session-answer-from-session").toEqual("session");
      expect(reply.choice, "session-answer-choice").toEqual("ship");
      expect(reply.delivered, "session-answer-woke-once").toEqual(1);
      expect(reply.question, "session-question-withdrawn").toEqual("replaced");
      expect(reply.notes, "session-withdrawn-once").toEqual([
        "Answered in chat, recorded by an agent",
      ]);

      return;
    case "inbox":
      expect(reply.from, "inbox-answer-from-inbox").toEqual("inbox");
      expect(reply.choice, "inbox-answer-choice").toEqual("ship");
      expect(reply.delivered, "inbox-answer-woke-once").toEqual(1);
      expect(reply.question, "inbox-question-stands").toEqual("closed");
      expect(reply.notes, "inbox-answer-not-withdrawn").toEqual([]);

      return;
    case "firstStands":
      expect(reply.again, "second-answer-refused").toEqual("AlreadyAnswered");
      expect(reply.stood, "first-answer-stands").toEqual("wait");
      expect(reply.standingFrom, "first-answer-from-dashboard").toEqual(
        "dashboard",
      );
      expect(reply.delivered, "first-answer-woke-once").toEqual(1);
      expect(reply.other, "second-answer-never-delivered").toEqual(0);
      expect(reply.notes, "first-stands-withdrawn-once").toEqual([
        "Answered in dashboard",
      ]);

      return;
    case "reach":
      expect(reply.kinds, "every-kind-held").toEqual(heldKinds);
      expect(reply.early, "only-the-permission-goes-unasked").toEqual(1);
      expect(reply.sentEarly, "only-the-permission-marked-sent").toEqual(1);
      expect(reply.pressed, "send-to-inbox-sends-each-once").toEqual(
        heldKinds.length,
      );
      assert(
        reply.repeatedSame,
        "send-to-inbox-twice-is-the-same-message",
        "a second press sent another",
      );
      expect(reply.afterRepeat, "second-press-sends-nothing").toEqual(
        heldKinds.length,
      );
      assert(reply.urgent, "urgent-goes-by-itself", "it didn't");

      return;
    case "busyDay":
      expect(reply.decision, "busy-day-queued").toEqual("Queued");
      assert(
        reply.result === "done",
        "busy-day-ends-done",
        `${reply.result}: ${reply.log.join(" | ")}`,
      );
      expect(reply.sent.length, "busy-day-sends-one-summary").toEqual(1);
      assert(
        reply.sent[0]?.includes("Fixed a typo.") === true,
        "busy-day-summary-lists-the-push",
        reply.sent[0] ?? "",
      );
  }
};

export default test<Act, State, { system: typeof system }>({
  id: "decisions",
  maxSteps: scenarios.length,
  hosts: { system },
  state: () => ({ done: [] }),
  choices(w) {
    // A day with a push isn't empty, so the empty one goes first
    if (!w.state.done.includes("emptyDay"))
      return [choice<Act>({ op: "emptyDay" })];

    return scenarios.flatMap((op) =>
      w.state.done.includes(op) ? [] : [choice<Act>({ op })],
    );
  },
  act(w, a) {
    w.state.done.push(a.op);
    w.hosts.system.send(a);
  },
  check(w) {
    const snap = w.snapshots.system;

    if (snap.last !== undefined) judge(snap.last);

    for (const times of snap.delivered)
      assert(
        times <= 1,
        "an-answer-reaches-its-session-at-most-once",
        `delivered ${times} times`,
      );

    for (const [message, times] of Object.entries(snap.withdrawals))
      assert(
        times <= 1,
        "a-question-is-withdrawn-once",
        `${message} was withdrawn ${times} times`,
      );
  },
});
