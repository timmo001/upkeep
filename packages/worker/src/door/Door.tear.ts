/**
 * A Tear model of the Inbox door and its watcher over a Plannotator Inbox
 * held in memory (answered over loopback HTTP, and through a stand-in
 * `ChildProcessSpawner` for what that doesn't answer) and a
 * stand-in for the server's Inbox service that de-duplicates `ingest` by
 * message id. Seeded actions: sends with new and repeated keys (new threads
 * and replies into one), withdraws, sessions of the machine posting threads
 * with the Inbox's own tool, outside the door, his replies arriving (some with
 * answered questions, some with a draft he hasn't sent), those sessions
 * writing in their threads again without reading his reply, or reading it
 * first, the live coordinator posting about a folder that isn't its own, the
 * Inbox going down
 * and back, the server dropping the ingest of a reply found under a session,
 * the watcher restarting and its
 * passes with the clock moved, one at a time or ten minutes of them. Calls run
 * together; restarts, outages and passes run alone afterwards, in order.
 *
 * It checks that a key posts once (a repeat answers the first send, and the
 * Inbox holds one message for it); that every reply he wrote in a thread
 * Upkeep sent into, and the newest in one a live or just ended session posted
 * in that no agent has read, whatever an agent wrote after it, is
 * ingested at least once, as he wrote it, with the session that posted when
 * there is one, and routed exactly once, across restarts (a live session is
 * listed every pass, one that ended every two minutes and a live coordinator in
 * each other folder every ten, so a reply is owed once a listing of its
 * session in its folder has reached the Inbox since he wrote it, and the
 * listings themselves come at most that often, and at least that often, a
 * pass late, within a watcher run, from when the folder was known and the
 * Inbox up); that a thread a withdrawal asked to archive is archived and read,
 * with one closing line for a card even when the archive failed first; that one
 * he archived by hand, before a withdrawal read it or between its read and its
 * closing line, stays archived and gets no line in the first case; that a thread
 * with anything new to him besides cards and their closing lines is never
 * marked read by a withdrawal that leaves it where it is; and that a down
 * Inbox, or a failed archive, fails `InboxUnreachable`, never a defect, while
 * one that's up otherwise never does.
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
import type { FakeMessage } from "./testing.ts";

const start = Date.parse("2026-03-10T12:00:00Z");
const keys = ["ibx_s0", "ibx_s1", "ibx_s2", "ibx_s3"] as const;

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
  | { op: "archiveByHand"; n: number }
  | { op: "archiveDuringWithdraw"; n: number }
  | { op: "failArchive"; how: "refused" | "listed" }
  | { op: "post"; who: number }
  | { op: "postElsewhere" }
  | { op: "reply"; thread: number; answered: boolean; draft: boolean }
  | { op: "replyPosted"; n: number }
  | { op: "agentWrites"; n: number }
  | { op: "agentReads"; n: number }
  | { op: "dropIngest" }
  | { op: "down" }
  | { op: "back" }
  | { op: "restart" }
  | { op: "tick" }
  | { op: "soak" };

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
  /** Cards with more than one closing line. */
  readonly closedTwice: number;
  readonly mismatchedRepeats: number;
  /** Threads whose archiving succeeded for the caller but that the Inbox still has open, with the closing line as their newest message. */
  readonly unarchived: number;
  /** Threads a withdrawal marked read though something else in them was new to him. */
  readonly hidden: number;
  /** Threads he archived by hand that nothing but a closing line was written in since, and that are open again. */
  readonly reopened: number;
  /** Threads he had archived before a withdrawal read them that got a closing line, with nothing of anyone else's in between. */
  readonly linedWhileArchived: number;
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
  /** The threads a withdrawal that asked to archive them succeeded for. */
  readonly archiveAsked: Set<string>;
  /** The threads a withdrawal marked read with something else new to him in them. */
  readonly hidden: Set<string>;
  /** The threads he archived by hand before any withdrawal read them, with how many messages each held then. */
  readonly byHand: Map<string, number>;
  /** The threads he archived by hand while a withdrawal was between its read and its closing line, with how many messages each held then. */
  readonly raced: Map<string, number>;
  /** Messages of his, by id, as he wrote them. */
  readonly wrote: Map<
    string,
    {
      thread: string;
      body: string;
      answers: Record<string, string>;
      /** The session that posted in the thread outside the door, if one did. */
      session: string | undefined;
      /** The folder that session posted it under. */
      root: string | undefined;
      /** The model's clock when he wrote it. */
      at: number;
    }
  >;
  /** The threads sessions posted in with the Inbox's own tool, outside the door. */
  readonly posted: Array<{ thread: string; session: string; root: string }>;
  /** How many dropped ingests the last tick had already accounted for. */
  accounted: number;
  clock: number;
  /** When the current watcher run began, and when the Inbox last came up, on the model's clock. */
  epochStart: number;
  upSince: number;
  /** When each folder first became known to the Inbox. */
  readonly rootSince: Map<string, number>;
}

const makeRuntime = (parts: {
  readonly inbox: FakeInbox;
  readonly server: Server;
  readonly clock: number;
}) =>
  ManagedRuntime.make(
    Layer.mergeAll(doorLayer, Layer.effect(Watch, makeWatcher)).pipe(
      Layer.provideMerge(parts.server.layer),
      Layer.provideMerge(parts.inbox.layer),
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
 * reads the thread for the rest), that were never ingested. A reply in a
 * thread a session posted in is owed once a listing of that session in that
 * folder has reached the Inbox since he wrote it: the live ones are listed
 * every pass, the ended ones every two minutes, and a live coordinator in
 * every other folder every ten.
 */
const owedAndMissed = (app: App) =>
  [...app.wrote].flatMap(([id, wrote]) => {
    if (app.server.ingested.some((each) => each.reply.message === id))
      return [];

    if (wrote.session === undefined) return [id];

    if (
      !app.inbox.listings.some(
        (listing) =>
          listing.session === wrote.session &&
          listing.root === wrote.root &&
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

/** How often an ended session, and a live coordinator in another folder, is listed, whatever the pass cadence. */
const endedEvery = 120_000;
const wideEvery = 600_000;
const pass = 30_000;

/** The listings of a session in a folder that reached the Inbox in this watcher run. */
const listingsOf = (app: App, session: string, root: string) =>
  app.inbox.listings.filter(
    (listing) =>
      listing.session === session &&
      listing.root === root &&
      listing.up &&
      listing.epoch === app.inbox.epoch,
  );

const tooSoon = (list: ReadonlyArray<{ readonly at: number }>, every: number) =>
  list.some(
    (listing, n) => n > 0 && listing.at - (list[n - 1]?.at ?? 0) < every,
  );

/**
 * Whether the listings of the ended session, and of the live coordinator in
 * the other folders, came too soon after their last, or are overdue: an ended
 * session is listed every two minutes, and a coordinator in each other folder
 * every ten minutes, found at most a pass late from when the folder was known
 * and the Inbox up. A live session is listed in its own folder on every pass.
 */
const cadence = (app: App) => {
  for (const live of sessions)
    if (
      live.state !== "ended" &&
      listingsOf(app, live.id, live.directory).at(-1)?.at !== app.clock
    )
      return "liveStale";

  const ended = listingsOf(app, "ses_ended", "/work/ended");

  if (tooSoon(ended, endedEvery)) return "endedEarly";

  if (ended.length === 0 || app.clock - (ended.at(-1)?.at ?? 0) >= endedEvery)
    return "endedStale";

  for (const root of app.inbox.roots) {
    if (root === "/work/coordinator") continue;

    const list = listingsOf(app, "ses_coordinator", root);

    if (tooSoon(list, wideEvery)) return "wideEarly";

    const since = Math.max(
      app.epochStart,
      app.upSince,
      app.rootSince.get(root) ?? app.clock,
    );

    if (
      app.clock - Math.max(since, list.at(-1)?.at ?? since) >
      wideEvery + pass
    )
      return "wideStale";
  }

  return "ok";
};

/** A message that closes a card, written by a withdrawal. */
const isClosing = (message: FakeMessage) =>
  message.key?.startsWith("withdraw:") === true;

/** He archives a thread in his window, and it's noted how many messages it held. */
const archiveAsHim = (app: App, thread: string, into: Map<string, number>) => {
  app.inbox.archiveByHand(thread);
  into.set(thread, app.inbox.threads.get(thread)?.length ?? 0);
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

      // Every other withdrawal closes its thread's last card
      const archive = target !== undefined && a.n % 2 === 0;

      const faults = () =>
        app.inbox.faulted.filter((thread) => thread === target?.thread).length;

      const before = faults();

      // The rest are of a thread of other work, whose cards are what the door
      // sent into it
      const cards = app.sent
        .filter((each) => each.thread === target?.thread)
        .map((each) => decodeMessage(each.message));

      // New to him, and neither a card nor a line that closed one
      const others =
        target === undefined
          ? []
          : app.inbox
              .unseen(target.thread)
              .filter(
                (message) =>
                  !isClosing(message) &&
                  !cards.some((card) => card === message.id),
              );

      const exit = await on(
        app,
        Effect.flatMap(Door, (door) =>
          door.withdraw({
            thread: decodeThread(target?.thread ?? "thr_gone"),
            message: decodeMessage(target?.message ?? "msg_gone"),
            reason: "No longer needed",
            ...(archive ? { archive } : { read: cards }),
          }),
        ),
      );

      const faulted = faults() > before;

      // Read by a withdrawal that leaves it where it is, not by him writing
      // or by one that puts it away
      if (
        target !== undefined &&
        !archive &&
        others.length > 0 &&
        !app.inbox.unread.has(target.thread) &&
        !app.inbox.archived.has(target.thread) &&
        !app.archiveAsked.has(target.thread) &&
        !app.inbox.threads
          .get(target.thread)
          ?.some(
            (message) =>
              message.author === "person" &&
              others.every((other) => other.stamp < message.stamp),
          )
      )
        app.hidden.add(target.thread);

      if (archive && Exit.isSuccess(exit)) app.archiveAsked.add(target.thread);

      // The server tries a failed one again; until it does, the thread isn't
      // put away
      if (faulted && !Exit.isSuccess(exit) && target !== undefined) {
        app.byHand.delete(target.thread);
        app.raced.delete(target.thread);
      }

      return {
        ...base,
        result: tagOf(exit),
        detail: faulted ? "faulted" : "",
      };
    }

    case "archiveByHand": {
      const target = app.sent[a.n];

      if (target === undefined || !app.inbox.up)
        return { ...base, result: "none" };

      archiveAsHim(app, target.thread, app.byHand);

      return { ...base, result: "ok" };
    }

    case "archiveDuringWithdraw": {
      const target = app.sent[a.n];

      if (target === undefined) return { ...base, result: "none" };

      // He archives it between a withdrawal's read of it and its closing line
      app.inbox.beforeClosing.push(() =>
        archiveAsHim(app, target.thread, app.raced),
      );

      return { ...base, result: "ok" };
    }

    case "failArchive": {
      app.inbox.archiveFaults.push(a.how);

      return { ...base, result: "ok" };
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
          root: undefined,
          at: app.clock,
        });

      return { ...base, result: "ok" };
    }

    case "post":
    case "postElsewhere": {
      // The live coordinator may also post about another folder, which only its wide listing finds
      const who = sessions[a.op === "post" ? a.who % sessions.length : 0];

      if (who === undefined || !app.inbox.up)
        return { ...base, result: "none" };

      app.counter.n += 1;

      const root = a.op === "post" ? who.directory : "/work/elsewhere";

      const thread = app.inbox.postAs(who.id, root, `posted ${app.counter.n}`);

      if (!app.rootSince.has(root)) app.rootSince.set(root, app.clock);

      app.posted.push({ thread, session: who.id, root });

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
          root: target.root,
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
      app.upSince = app.clock;

      return { ...base, up: true, result: "ok" };
    }

    case "restart": {
      await app.runtime.dispose();
      app.inbox.epoch += 1;
      app.epochStart = app.clock;
      app.runtime = makeRuntime(app);

      return { ...base, result: "ok" };
    }

    case "tick":
      return await tick(app, a.op);

    // Ten minutes of passes, the length of a round of the wide scan
    case "soak": {
      for (let n = 0; n < 20; n += 1) {
        const reply = await tick(app, a.op);

        if (reply.result !== "ok") return reply;
      }

      return { ...base, result: "ok" };
    }
  }
};

/** One pass with the clock moved 30 seconds, and what it must have done. */
const tick = async (app: App, op: string): Promise<Reply> => {
  const base = { op, up: app.inbox.up, detail: "" };

  app.clock += pass;
  app.inbox.now = app.clock;

  const exit = await on(
    app,
    Effect.flatMap(Watch, (watch) => watch.pass).pipe(
      Effect.andThen(TestClock.adjust("30 seconds")),
    ),
  );

  if (!Exit.isSuccess(exit) || !app.inbox.up)
    return { ...base, result: tagOf(exit) };

  const late = cadence(app);

  if (late !== "ok") return { ...base, result: late };

  // A reply whose ingest was dropped is looked at again on the next pass
  if (app.server.failures > app.accounted) {
    app.accounted = app.server.failures;

    return { ...base, result: "ok" };
  }

  const missed = owedAndMissed(app);

  return { ...base, result: missed.length > 0 ? "missed" : "ok" };
};

const sequential = new Set([
  "down",
  "back",
  "restart",
  "tick",
  "soak",
  "dropIngest",
  "archiveByHand",
]);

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
      archiveAsked: new Set(),
      hidden: new Set(),
      byHand: new Map(),
      raced: new Map(),
      wrote: new Map(),
      posted: [],
      accounted: 0,
      clock: start,
      epochStart: start,
      upSince: start,
      rootSince: new Map(),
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
    const archivedNow = app.inbox.archived;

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

    const closing = new Map<string, number>();

    for (const list of app.inbox.threads.values())
      for (const message of list)
        if (isClosing(message))
          closing.set(
            message.replyTo ?? "",
            (closing.get(message.replyTo ?? "") ?? 0) + 1,
          );

    return {
      up: app.inbox.up,
      threads: app.threads.map((_, n) => n),
      sent: app.sent.map((each) => each.n),
      posted: app.posted.map((_, n) => n),
      missed,
      altered,
      routedTwice: [...routed.values()].filter((count) => count > 1).length,
      keysPostedTwice: [...perKey.values()].filter((count) => count > 1).length,
      closedTwice: [...closing.values()].filter((count) => count > 1).length,
      mismatchedRepeats: app.mismatches,
      unarchived: [...app.archiveAsked].filter((thread) => {
        const newest = app.inbox.threads.get(thread)?.at(-1);

        // One he archived himself is his to have read or not
        const his = app.byHand.has(thread) || app.raced.has(thread);

        return (
          newest !== undefined &&
          isClosing(newest) &&
          // One archived before is listed as waiting while another card is
          // open, which the server never asks to archive
          !app.inbox.asking(thread) &&
          (!archivedNow.has(thread) || (!his && app.inbox.unread.has(thread)))
        );
      }).length,
      hidden: app.hidden.size,
      reopened: [...app.byHand, ...app.raced].filter(([thread, count]) => {
        const since = app.inbox.threads.get(thread)?.slice(count) ?? [];

        return since.every(isClosing) && !archivedNow.has(thread);
      }).length,
      linedWhileArchived: [...app.byHand].filter(([thread, count]) => {
        const since = app.inbox.threads.get(thread)?.slice(count) ?? [];

        return since.length > 0 && since.every(isClosing);
      }).length,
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
      choice<Act>({ op: "postElsewhere" }, 2),
      choice<Act>({ op: "withdraw", n: -1 }),
      choice<Act>({ op: "failArchive", how: "refused" }),
      choice<Act>({ op: "failArchive", how: "listed" }),
      choice<Act>({ op: "down" }),
      choice<Act>({ op: "back" }),
      choice<Act>({ op: "restart" }),
      choice<Act>({ op: "dropIngest" }),
      choice<Act>({ op: "tick" }, 3),
      choice<Act>({ op: "soak" }, 2),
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
      ...sent.map((n) => choice<Act>({ op: "archiveByHand", n })),
      ...sent.map((n) => choice<Act>({ op: "archiveDuringWithdraw", n })),
    ];

    return [...fixed, ...targeted];
  },
  act(w, a) {
    w.hosts.door.send(a);
  },
  reply(w, _sent, rawReply) {
    const raw = decodeReply(rawReply);

    assert(raw.result !== "defect", "no-call-fails-as-a-defect", raw.op);

    if (raw.op === "tick" || raw.op === "soak") w.state.passes += 1;

    if (raw.op === "send" || raw.op === "withdraw")
      assert(
        raw.up
          ? raw.result === "ok" ||
              (raw.detail === "faulted" && raw.result === "InboxUnreachable")
          : raw.result === "InboxUnreachable",
        "an-Inbox-that-is-down-or-fails-to-archive-fails-InboxUnreachable-and-one-that-is-up-does-not",
        `${raw.op}: ${raw.result}`,
      );

    if (raw.op === "tick" || raw.op === "soak") {
      assert(
        raw.result !== "liveStale",
        "a-live-session-is-listed-in-its-own-folder-on-every-pass",
        raw.result,
      );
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
        raw.result !== "wideEarly",
        "a-coordinator-is-listed-in-each-other-folder-at-most-every-ten-minutes",
        raw.result,
      );
      assert(
        raw.result !== "wideStale",
        "a-coordinator-is-listed-in-each-other-folder-within-ten-minutes-and-a-pass",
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
    expect(snap.closedTwice, "a-card-gets-one-closing-line").toEqual(0);
    expect(
      snap.unarchived,
      "a-thread-a-withdrawal-asked-to-archive-is-archived-and-read",
    ).toEqual(0);
    expect(
      snap.reopened,
      "a-thread-he-archived-stays-archived-whatever-a-withdrawal-wrote-meanwhile",
    ).toEqual(0);
    expect(
      snap.linedWhileArchived,
      "a-withdrawal-writes-no-line-in-a-thread-he-had-archived",
    ).toEqual(0);
    expect(
      snap.hidden,
      "a-thread-with-something-else-new-to-him-is-never-marked-read",
    ).toEqual(0);
    expect(snap.routedTwice, "a-reply-is-routed-exactly-once").toEqual(0);
  },
});
