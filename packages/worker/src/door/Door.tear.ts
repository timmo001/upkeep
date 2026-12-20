/**
 * A Tear model of the Inbox door and its watcher over a Plannotator Inbox
 * held in memory (answered through a stand-in `ChildProcessSpawner`) and a
 * stand-in for the server's Inbox service that de-duplicates `ingest` by
 * message id. Seeded actions: sends with new and repeated keys (new threads
 * and replies into one), withdraws, sessions of the machine posting threads
 * with the Inbox's own tool, outside the door, his replies arriving (some with
 * answered questions, some with a draft he hasn't sent), those sessions
 * writing in their threads again without reading his reply, or reading it
 * first, the Inbox going down
 * and back, the server dropping the ingest of a reply found under a session,
 * the watcher restarting and its
 * passes with the clock moved. Calls run together; restarts, outages and
 * passes run alone afterwards, in order.
 *
 * It checks that a key posts once (a repeat answers the first send, and the
 * Inbox holds one message for it); that every reply he wrote in a thread
 * Upkeep sent into, and the newest in one a live or just ended session posted
 * in that no agent has read, whatever an agent wrote after it, is
 * ingested at least once, as he wrote it, with the session that posted when
 * there is one, and routed exactly once, across restarts (a session that
 * ended is listed every two minutes, a live one every pass, so a reply to an
 * ended one is owed once a listing of it has reached the Inbox since he wrote
 * it, and the listings themselves come at most and at least two minutes
 * apart within a watcher run); and that a down
 * Inbox fails `InboxUnreachable`, never a defect, while one that's up never
 * does.
 */
/* oxlint-disable anti-slop-effect/no-manual-tag-comparison -- the model reads replies by tag */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { KeyedInboxSend } from "@upkeep/api/channel";
import { InboxMessageId, InboxThreadId } from "@upkeep/api/ids";
import {
  Context,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Option,
  Random,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { BunServices } from "@effect/platform-bun";
import { Identity } from "../runtime/Hello.ts";
import { layerOf } from "../runtime/Config.ts";
import { Door } from "../runtime/Ports.ts";
import type { Session } from "@upkeep/api/sessions/Schema";
import { layer as doorLayer } from "./Door.ts";
import { make as makeWatcher } from "./Watcher.ts";
import { FakeInbox, Server, machine, sessionOf } from "./testing.ts";

const start = Date.parse("2026-03-10T12:00:00Z");
const keys = ["s0", "s1", "s2", "s3"] as const;

/** The machine's sessions that post with the Inbox's own tool: two live, one that ended an hour ago. */
const sessions: ReadonlyArray<{
  readonly id: string;
  readonly role: Session["role"];
  readonly state: Session["state"];
  readonly directory: string;
  readonly endedAt?: number;
}> = [
  {
    id: "ses_coordinator",
    role: "coordinator",
    state: "running",
    directory: "/work/coordinator",
  },
  {
    id: "ses_worker",
    role: "builder",
    state: "idle",
    directory: "/work/worker",
  },
  {
    id: "ses_ended",
    role: "coordinator",
    state: "ended",
    directory: "/work/ended",
    endedAt: start - 3_600_000,
  },
];

type Act =
  | { op: "send"; key: string; into: number }
  | { op: "withdraw"; n: number }
  | { op: "post"; who: number }
  | { op: "reply"; thread: number; answered: boolean; draft: boolean }
  | { op: "replyPosted"; n: number }
  | { op: "agentWrites"; n: number }
  | { op: "agentReads"; n: number }
  | { op: "dropIngest" }
  | { op: "down" }
  | { op: "back" }
  | { op: "restart" }
  | { op: "tick" };

const Reply = Schema.Struct({
  op: Schema.String,
  result: Schema.String,
  up: Schema.Boolean,
  detail: Schema.String,
});

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);

interface Watcher {
  readonly pass: Effect.Effect<void>;
}

const Watch = Context.Service<Watcher, Watcher>("DoorModel/Watcher");

interface Snap {
  readonly up: boolean;
  readonly threads: ReadonlyArray<number>;
  readonly sent: ReadonlyArray<number>;
  readonly posted: ReadonlyArray<number>;
  /** Messages he wrote that were never ingested. */
  readonly missed: number;
  /** Ingested as something other than he wrote. */
  readonly altered: number;
  /** Replies routed more than once. */
  readonly routedTwice: number;
  /** Keys with more than one message in the Inbox. */
  readonly keysPostedTwice: number;
  readonly mismatchedRepeats: number;
  readonly caughtUp: boolean;
}

interface State {
  passes: number;
}

interface App {
  runtime: ManagedRuntime.ManagedRuntime<Door | Watcher, unknown>;
  readonly inbox: FakeInbox;
  readonly server: Server;
  readonly seed: string;
  readonly calls: { n: number };
  readonly counter: { n: number };
  readonly threads: Array<string>;
  readonly sent: Array<{
    n: number;
    key: string;
    thread: string;
    message: string;
  }>;
  readonly firsts: Map<string, { thread: string; message: string }>;
  readonly targets: Map<string, { thread: string | undefined; body: string }>;
  mismatches: number;
  /** Messages of his, by id, as he wrote them. */
  readonly wrote: Map<
    string,
    {
      thread: string;
      body: string;
      answers: Record<string, string>;
      /** The session that posted in the thread outside the door, if one did. */
      session: string | undefined;
      /** The model's clock when he wrote it. */
      at: number;
    }
  >;
  /** The threads sessions posted in with the Inbox's own tool, outside the door. */
  readonly posted: Array<{ thread: string; session: string }>;
  /** How many dropped ingests the last tick had already accounted for. */
  accounted: number;
  clock: number;
}

const makeRuntime = (parts: {
  readonly inbox: FakeInbox;
  readonly server: Server;
  readonly clock: number;
}) =>
  ManagedRuntime.make(
    Layer.mergeAll(doorLayer, Layer.effect(Watch, makeWatcher)).pipe(
      Layer.provideMerge(parts.server.layer),
      Layer.provideMerge(parts.inbox.spawner),
      Layer.provideMerge(
        Layer.succeed(Identity, Identity.of({ machine, version: "0" })),
      ),
      Layer.provideMerge(layerOf({})),
      Layer.provideMerge(Layer.effectDiscard(TestClock.setTime(parts.clock))),
      Layer.provideMerge(TestClock.layer()),
      Layer.provideMerge(BunServices.layer),
    ),
  );

const on = <A, E>(app: App, effect: Effect.Effect<A, E, Door | Watcher>) =>
  app.runtime.runPromiseExit(
    effect.pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
  );

const isTagged = Schema.is(Schema.Struct({ _tag: Schema.String }));

const tagOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit)
    ? "ok"
    : Option.match(Exit.findErrorOption(exit), {
        onNone: () => "defect",
        onSome: (error) => (isTagged(error) ? error._tag : "defect"),
      });

const decodeSend = Schema.decodeUnknownSync(KeyedInboxSend);
const decodeThread = Schema.decodeUnknownSync(InboxThreadId);
const decodeMessage = Schema.decodeUnknownSync(InboxMessageId);

const sendFor = (
  key: string,
  body: string,
  thread: string | undefined,
): KeyedInboxSend =>
  decodeSend({
    key,
    send:
      thread === undefined
        ? { subject: `Subject ${key}`, body }
        : { thread, body },
  });

/**
 * The messages of his the door still owes the server: every one in a thread
 * Upkeep sent into, and in a thread a session posted in the newest one that
 * no agent has read (the Inbox lists only that one as unread; a waked agent
 * reads the thread for the rest), that were never ingested. A session that
 * ended is listed only every two minutes, so a reply to one is owed only once
 * a listing of it has reached the Inbox since he wrote it.
 */
const owedAndMissed = (app: App) =>
  [...app.wrote].flatMap(([id, wrote]) => {
    if (app.server.ingested.some((each) => each.reply.message === id))
      return [];

    if (wrote.session === undefined) return [id];

    const ended =
      sessions.find((one) => one.id === wrote.session)?.state === "ended";

    if (
      ended &&
      !app.inbox.listings.some(
        (listing) =>
          listing.session === wrote.session &&
          listing.up &&
          listing.at > wrote.at,
      )
    )
      return [];

    const newest = app.inbox.threads
      .get(wrote.thread)
      ?.findLast((message) => message.author === "person");

    return newest?.id === id && !app.inbox.readBySession.has(wrote.thread)
      ? [id]
      : [];
  });

/** How often a session that ended is listed, whatever the pass cadence. */
const endedEvery = 120_000;

/**
 * Whether the ended session was listed too soon after its last listing, or has
 * gone without one for too long, by this watcher run's own listings.
 */
const endedCadence = (app: App) => {
  const mine = app.inbox.listings.filter(
    (listing) =>
      listing.session === "ses_ended" && listing.epoch === app.inbox.epoch,
  );

  const last = mine.at(-1);

  if (
    mine.some(
      (listing, n) => n > 0 && listing.at - (mine[n - 1]?.at ?? 0) < endedEvery,
    )
  )
    return "endedEarly";

  return last === undefined || app.clock - last.at >= endedEvery
    ? "endedStale"
    : "ok";
};

const perform = async (app: App, a: Act): Promise<Reply> => {
  const up = app.inbox.up;
  const base = { op: a.op, up, detail: "" };

  switch (a.op) {
    case "send": {
      // A repeat of a key is a retry: the same body and target as its first.
      const fixed = app.targets.get(a.key) ?? {
        thread: a.into < 0 ? undefined : app.threads[a.into],
        body: `body ${app.counter.n++}`,
      };

      app.targets.set(a.key, fixed);

      const exit = await on(
        app,
        Effect.flatMap(Door, (door) =>
          door.send(sendFor(a.key, fixed.body, fixed.thread)),
        ),
      );

      if (Exit.isSuccess(exit)) {
        const got = {
          thread: String(exit.value.thread),
          message: String(exit.value.message),
        };

        const first = app.firsts.get(a.key);

        if (first === undefined) app.firsts.set(a.key, got);
        else if (first.thread !== got.thread || first.message !== got.message)
          app.mismatches += 1;

        if (!app.threads.includes(got.thread)) {
          app.threads.push(got.thread);
          app.server.threads.add(got.thread);
        }

        if (!app.sent.some((each) => each.message === got.message))
          app.sent.push({ n: app.sent.length, key: a.key, ...got });
      }

      return { ...base, result: tagOf(exit) };
    }

    case "withdraw": {
      const target = app.sent[a.n];

      const exit = await on(
        app,
        Effect.flatMap(Door, (door) =>
          door.withdraw({
            thread: decodeThread(target?.thread ?? "thr_gone"),
            message: decodeMessage(target?.message ?? "msg_gone"),
            reason: "No longer needed",
          }),
        ),
      );

      return { ...base, result: tagOf(exit) };
    }

    case "reply": {
      const thread = app.threads[a.thread];

      if (thread === undefined) return { ...base, result: "none" };

      app.counter.n += 1;

      const answers = a.answered
        ? { [`q${app.counter.n}`]: `picked ${app.counter.n}` }
        : {};

      // The question is on the message he replies to, the newest one
      const under = app.inbox.threads.get(thread)?.at(-1)?.id;

      const message = app.inbox.person(
        thread,
        `reply ${app.counter.n}`,
        answers,
        a.draft ? { drafts: { [`d${app.counter.n}`]: "not sent" } } : {},
      );

      if (message !== undefined)
        app.wrote.set(message.id, {
          thread,
          body: message.body,
          answers: Object.fromEntries(
            Object.entries(answers).map(([key, text]) => [
              `${under}/${key}`,
              text,
            ]),
          ),
          session: undefined,
          at: app.clock,
        });

      return { ...base, result: "ok" };
    }

    case "post": {
      const who = sessions[a.who % sessions.length];

      if (who === undefined || !app.inbox.up)
        return { ...base, result: "none" };

      app.counter.n += 1;

      const thread = app.inbox.postAs(
        who.id,
        who.directory,
        `posted ${app.counter.n}`,
      );

      app.posted.push({ thread, session: who.id });

      return { ...base, result: "ok" };
    }

    case "replyPosted": {
      const target = app.posted[a.n];

      if (target === undefined) return { ...base, result: "none" };

      app.counter.n += 1;

      const message = app.inbox.person(target.thread, `reply ${app.counter.n}`);

      if (message !== undefined)
        app.wrote.set(message.id, {
          thread: target.thread,
          body: message.body,
          answers: {},
          session: target.session,
          at: app.clock,
        });

      return { ...base, result: "ok" };
    }

    case "agentWrites": {
      const target = app.posted[a.n];

      if (target === undefined || !app.inbox.up)
        return { ...base, result: "none" };

      app.counter.n += 1;

      // The session posts in its thread for its own reasons, without reading what he wrote
      app.inbox.call(
        "send_message",
        { body: `agent ${app.counter.n}`, reply_to: target.thread },
        target.session,
      );

      return { ...base, result: "ok" };
    }

    case "agentReads": {
      const target = app.posted[a.n];

      if (target === undefined || !app.inbox.up)
        return { ...base, result: "none" };

      app.inbox.call(
        "read_thread",
        { thread_id: target.thread },
        target.session,
      );

      return { ...base, result: "ok" };
    }

    case "dropIngest": {
      app.server.failIngest += 1;

      return { ...base, result: "ok" };
    }

    case "down": {
      app.inbox.up = false;

      return { ...base, result: "ok" };
    }

    case "back": {
      app.inbox.up = true;

      return { ...base, up: true, result: "ok" };
    }

    case "restart": {
      await app.runtime.dispose();
      app.inbox.epoch += 1;
      app.runtime = makeRuntime(app);

      return { ...base, result: "ok" };
    }

    case "tick": {
      app.clock += 30_000;
      app.inbox.now = app.clock;

      const exit = await on(
        app,
        Effect.flatMap(Watch, (watch) => watch.pass).pipe(
          Effect.andThen(TestClock.adjust("30 seconds")),
        ),
      );

      if (!Exit.isSuccess(exit)) return { ...base, result: tagOf(exit) };

      const cadence = endedCadence(app);

      if (cadence !== "ok") return { ...base, result: cadence };

      if (!app.inbox.up) return { ...base, result: "ok" };

      // A reply whose ingest was dropped is looked at again on the next pass
      if (app.server.failures > app.accounted) {
        app.accounted = app.server.failures;

        return { ...base, result: "ok" };
      }

      const missed = owedAndMissed(app);

      return { ...base, result: missed.length > 0 ? "missed" : "ok" };
    }
  }
};

const sequential = new Set(["down", "back", "restart", "tick", "dropIngest"]);

const modelHost = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const inbox = new FakeInbox();
    const server = new Server();

    inbox.now = start;

    server.sessions = sessions.map((one) => sessionOf(one.id, one));

    return {
      runtime: makeRuntime({ inbox, server, clock: start }),
      inbox,
      server,
      seed: ctx.seed.toString(),
      calls: { n: 0 },
      counter: { n: 0 },
      threads: [],
      sent: [],
      firsts: new Map(),
      targets: new Map(),
      mismatches: 0,
      wrote: new Map(),
      posted: [],
      accounted: 0,
      clock: start,
    };
  },
  act: (app, a) => perform(app, a),
  round: async (app, actions) => {
    const replies: Array<Reply> = [];

    const run = async (index: number) => {
      const action = actions[index];

      if (action !== undefined) replies[index] = await perform(app, action);
    };

    await Promise.all(
      actions.flatMap((action, index) =>
        sequential.has(action.op) ? [] : [run(index)],
      ),
    );

    for (const [index, action] of actions.entries())
      if (sequential.has(action.op)) await run(index);

    return replies;
  },
  observe: (app): Snap => {
    const ingested = app.server.ingested;

    const missed = owedAndMissed(app).length;

    const altered = ingested.filter((each) => {
      const wrote = app.wrote.get(each.reply.message);

      return (
        wrote !== undefined &&
        (wrote.body !== each.reply.text ||
          wrote.thread !== each.reply.thread ||
          each.reply.door !== machine ||
          wrote.session !== each.reply.session ||
          JSON.stringify(wrote.answers) !== JSON.stringify(each.reply.answers))
      );
    }).length;

    const routed = new Map<string, number>();

    for (const each of ingested)
      if (each.routed._tag !== "Duplicate")
        routed.set(
          each.reply.message,
          (routed.get(each.reply.message) ?? 0) + 1,
        );

    const perKey = new Map<string, number>();

    for (const list of app.inbox.threads.values())
      for (const message of list)
        if (message.key !== undefined)
          perKey.set(message.key, (perKey.get(message.key) ?? 0) + 1);

    return {
      up: app.inbox.up,
      threads: app.threads.map((_, n) => n),
      sent: app.sent.map((each) => each.n),
      posted: app.posted.map((_, n) => n),
      missed,
      altered,
      routedTwice: [...routed.values()].filter((count) => count > 1).length,
      keysPostedTwice: [...perKey.values()].filter((count) => count > 1).length,
      mismatchedRepeats: app.mismatches,
      caughtUp: true,
    };
  },
  close: async (app) => {
    await app.runtime.dispose();
  },
});

export default test<Act, State, { door: typeof modelHost }>({
  id: "door",
  maxSteps: 14,
  concurrency: 3,
  hosts: { door: modelHost },
  state: () => ({ passes: 0 }),
  choices(w): Array<Choice<Act>> {
    const snap = w.snapshots.door;
    const threads = snap?.threads ?? [];
    const sent = snap?.sent ?? [];

    const posted = snap?.posted ?? [];

    const fixed: Array<Choice<Act>> = [
      ...keys.map((key) => choice<Act>({ op: "send", key, into: -1 }, 3)),
      ...sessions.map((_, who) => choice<Act>({ op: "post", who }, 2)),
      choice<Act>({ op: "withdraw", n: -1 }),
      choice<Act>({ op: "down" }),
      choice<Act>({ op: "back" }),
      choice<Act>({ op: "restart" }),
      choice<Act>({ op: "dropIngest" }),
      choice<Act>({ op: "tick" }, 3),
    ];

    const targeted = [
      ...threads.flatMap((thread) => [
        choice<Act>({ op: "reply", thread, answered: false, draft: false }, 2),
        choice<Act>({ op: "reply", thread, answered: true, draft: false }),
        choice<Act>({ op: "reply", thread, answered: true, draft: true }),
        choice<Act>({ op: "reply", thread, answered: false, draft: true }),
        ...keys.map((key) => choice<Act>({ op: "send", key, into: thread })),
      ]),
      ...posted.map((n) => choice<Act>({ op: "replyPosted", n }, 2)),
      ...posted.map((n) => choice<Act>({ op: "agentWrites", n }, 2)),
      ...posted.map((n) => choice<Act>({ op: "agentReads", n })),
      ...sent.map((n) => choice<Act>({ op: "withdraw", n })),
    ];

    return [...fixed, ...targeted];
  },
  act(w, a) {
    w.hosts.door.send(a);
  },
  reply(w, _sent, rawReply) {
    const raw = decodeReply(rawReply);

    assert(raw.result !== "defect", "no-call-fails-as-a-defect", raw.op);

    if (raw.op === "tick") w.state.passes += 1;

    if (raw.op === "send" || raw.op === "withdraw")
      assert(
        raw.up ? raw.result === "ok" : raw.result === "InboxUnreachable",
        "an-Inbox-that-is-down-fails-InboxUnreachable-and-one-that-is-up-does-not",
        `${raw.op}: ${raw.result}`,
      );

    if (raw.op === "tick") {
      assert(
        raw.result !== "endedEarly",
        "a-session-that-ended-is-listed-at-most-every-two-minutes",
        raw.result,
      );
      assert(
        raw.result !== "endedStale",
        "a-session-that-ended-is-listed-at-least-every-two-minutes",
        raw.result,
      );
      assert(
        raw.result === "ok",
        "a-pass-never-fails-and-ingests-every-reply-he-wrote",
        raw.result,
      );
    }
  },
  check(w) {
    const snap = w.snapshots.door;

    expect(snap.keysPostedTwice, "a-key-posts-once").toEqual(0);
    expect(
      snap.mismatchedRepeats,
      "a-repeated-key-answers-the-first-send",
    ).toEqual(0);
    expect(snap.altered, "a-reply-is-ingested-as-he-wrote-it").toEqual(0);
    expect(snap.routedTwice, "a-reply-is-routed-exactly-once").toEqual(0);
  },
});
