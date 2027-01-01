/**
 * A Tear model of the session runners and the relay over an in-memory
 * OpenCode (the same HTTP shapes the client calls, behind the real client)
 * and Held's real `layerSql` over `:memory:`. Seeded actions: starts with new
 * and repeated keys (and one for Herdr, which isn't here), the runners
 * restarting, messages with new and repeated keys (to sessions here and
 * ones OpenCode doesn't have), followers opening at any moment while
 * messages land, are left unfinished and finish, notices and failed reads,
 * followers dropping and following again, compaction,
 * stops, the service going down and back, a permission appearing and being
 * answered in Held or somewhere else, and the relay's passes with the
 * clock moved. Concurrent calls run together; restarts, outages, follows
 * and passes run alone afterwards, in order. Sessions OpenCode has that the
 * server learns of later (made by another tool, or children of a started one
 * that inherit its marking), new or hours old, appear, wake and are learned
 * of at any point, so a pass can miss them first. A restart of OpenCode under
 * every running turn, with the nudge to carry on getting through or failing,
 * runs alone too.
 *
 * It checks that there is one OpenCode session per key across restarts; that
 * a repeated message key prompts once; that a follower holds what the
 * transcript holds, from where it started, reconnects included; that a message to a session
 * OpenCode doesn't have fails `NotRunningHere` and one to a service that's
 * down fails `RunnerFailed`, never a defect; that a permission has at most
 * one open held item; that after a pass no held item waits on a prompt that
 * is gone (one that went without an answer by a later pass, `endingWait`
 * on), and every pending prompt of a session the server knows is held;
 * that every reply sent to OpenCode is the one his answer maps
 * to; that a session the server learns of is observed by a pass while its own
 * time says it's live (updated in the last two minutes, or within five of
 * the server learning of it while updated in the last half hour); that
 * OpenCode is only asked for permissions and questions about sessions the
 * server knows, or to learn how a request on record ended; and that no session
 * is retitled, a child least of all to its parent's title.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the model's fixtures need synchronous real files, outside the service under test */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { RunSession } from "@upkeep/api/channel";
import { Service as Held } from "@upkeep/api/held/Service";
import { HeldId, SessionId } from "@upkeep/api/ids";
import {
  type FakeSession,
  FakeOpenCode,
} from "@upkeep/opencode-client/testing";
import { textOfParts } from "@upkeep/opencode-client/Client";
import type { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import {
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Option,
  Random,
  Schema,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { SessionRunner } from "../../runtime/Ports.ts";
import { layer as runnersLayer } from "./Runners.ts";
import { endingWait } from "./Permissions.ts";
import { type Recording, layer, newRecording } from "./testing.ts";
import {
  learnWithin,
  liveWithin,
  lookAgainEvery,
  make as makeRelay,
  nudgeText,
} from "./Watcher.ts";
import { markingOf } from "./meta.ts";

const keys = ["k0", "k1", "k2"] as const;
const messageKeys = ["m0", "m1", "m2", "m3"] as const;
const choices = ["allow-once", "allow-always", "allow-for", "deny"] as const;

type Act =
  | { op: "start"; key: string; herdr: boolean }
  | { op: "message"; n: number; key: string }
  | { op: "write"; n: number; who: "user" | "assistant" | "synthetic" }
  | { op: "open"; n: number }
  | { op: "finish"; n: number }
  | { op: "fail"; n: number }
  | { op: "reconnect"; n: number }
  | { op: "compact"; n: number }
  | { op: "stop"; n: number }
  | { op: "ask"; n: number }
  | { op: "dismiss"; n: number }
  | { op: "answer"; n: number; choice: (typeof choices)[number] }
  | { op: "follow"; n: number }
  | { op: "adopt"; old: boolean }
  | { op: "child"; n: number }
  | { op: "learn"; n: number }
  | { op: "wake"; n: number }
  | { op: "restart" }
  | { op: "cutoff"; fail: boolean }
  | { op: "down" }
  | { op: "back" }
  | { op: "tick"; seconds: 15 | 30 | 70 | 600 | 2400 };

const Reply = Schema.Struct({
  op: Schema.String,
  result: Schema.String,
  up: Schema.Boolean,
  fresh: Schema.Boolean,
});

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);
const decodeRun = Schema.decodeUnknownSync(RunSession);
const decodeSession = Schema.decodeUnknownSync(SessionId);
const decodeHeld = Schema.decodeUnknownSync(HeldId);

interface Follower {
  readonly n: number;
  readonly session: string;
  /** The message it must hold everything from: where it started, or the reply then unfinished. */
  readonly start: number;
  /** The ids it was sent, in the order each first arrived. */
  readonly seen: Array<string>;
  /** Each message as it was last sent. */
  readonly held: Map<string, TranscriptMessage>;
  status: "live" | "failed" | "dead";
  fiber: Fiber.Fiber<unknown, unknown> | undefined;
}

interface FollowerView {
  readonly n: number;
  readonly status: string;
  readonly holds: ReadonlyArray<string>;
  readonly expected: ReadonlyArray<string>;
}

interface HeldView {
  readonly id: string;
  readonly state: string;
  readonly session: string;
  readonly permission: string;
  readonly choice: string | null;
}

interface Snap {
  readonly up: boolean;
  readonly started: ReadonlyArray<{ readonly n: number; readonly id: string }>;
  readonly extras: ReadonlyArray<{
    readonly n: number;
    readonly learned: boolean;
  }>;
  readonly openHeld: ReadonlyArray<{ readonly n: number }>;
  readonly perKey: Readonly<Record<string, number>>;
  readonly perText: Readonly<Record<string, number>>;
  readonly followers: ReadonlyArray<FollowerView>;
  readonly duplicates: number;
  readonly wrongReplies: number;
  readonly wrongTitles: number;
  readonly staleHeld: number;
}

interface State {
  ticks: number;
}

const start = Date.parse("2026-03-10T12:00:00Z");

const messagesOf = (fake: FakeOpenCode, session: string) =>
  fake.sessions.get(session)?.messages ?? [];

const line = (id: string, text: string, unfinished: boolean) =>
  `${id} ${text}${unfinished ? " (unfinished)" : ""}`;

/** The session's messages as its transcript should read. */
const transcriptOf = (fake: FakeOpenCode, session: string) => {
  const all = messagesOf(fake, session);

  return all.flatMap((message, index) => {
    if (message.type === "compaction") return [];

    const unfinished =
      message.type === "assistant" &&
      message.completed === undefined &&
      !all.slice(index + 1).some((each) => each.type === "assistant");

    const text =
      message.type === "assistant"
        ? textOfParts(message.content)
        : (message.text ?? "");

    return [{ id: message.id, line: line(message.id, text, unfinished) }];
  });
};

/** What a follower holds from its start on, and anything older it was sent again wrongly, beside what it should. */
const viewOf = (fake: FakeOpenCode, follower: Follower): FollowerView => {
  const all = transcriptOf(fake, follower.session);
  const expected = all.slice(follower.start);

  const holds = follower.seen.flatMap((id) => {
    const held = follower.held.get(id);
    const truth = all.find((each) => each.id === id);

    if (held === undefined) return [];

    const now = line(id, held.text, held.unfinished === true);

    return expected.some((each) => each.id === id) || truth?.line !== now
      ? [now]
      : [];
  });

  return {
    n: follower.n,
    status: follower.status,
    holds,
    expected: expected.map((each) => each.line),
  };
};

const caughtUp = (app: App) =>
  app.followers.every((follower) => {
    if (follower.status !== "live") return true;

    const view = viewOf(app.fake, follower);

    return JSON.stringify(view.holds) === JSON.stringify(view.expected);
  });

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (condition: () => boolean, ms = 400) => {
  for (let waited = 0; waited < ms && !condition(); waited += 10)
    await delay(10);
};

interface Relay {
  readonly pass: Effect.Effect<void>;
  readonly listen: Effect.Effect<void>;
}

/** A session OpenCode has that Upkeep's server learns of later: one made by another tool, or a child of a started one. */
interface Extra {
  readonly id: string;
  readonly title: string;
  readonly child: boolean;
  /** When the server learned of it, in ms of the model's clock. */
  knownAt: number | undefined;
  /** When it was last updated, in ms of the model's clock: what the relay judges it by. */
  updatedAt: number;
}

const Relay = Context.Service<Relay, Relay>("RunnersModel/Relay");

const makeBase = (fake: FakeOpenCode, root: string, recording: Recording) =>
  ManagedRuntime.make(layer(fake, root, recording));

type Base = ReturnType<typeof makeBase>;

const makeRuntime = (context: Awaited<ReturnType<Base["context"]>>) =>
  ManagedRuntime.make(
    Layer.mergeAll(runnersLayer, Layer.effect(Relay, makeRelay)).pipe(
      Layer.provideMerge(Layer.succeedContext(context)),
    ),
  );

type Runtime = ReturnType<typeof makeRuntime>;

interface App {
  runtime: Runtime;
  readonly base: Base;
  readonly context: Awaited<ReturnType<Base["context"]>>;
  readonly fake: FakeOpenCode;
  readonly recording: Recording;
  readonly root: string;
  readonly seed: string;
  readonly calls: { n: number };
  readonly counter: { n: number };
  readonly started: Array<{ readonly n: number; readonly id: string }>;
  readonly extras: Array<Extra>;
  readonly followers: Array<Follower>;
  readonly usedKeys: Set<string>;
  /** The sessions a permission has been asked on. */
  readonly prompted: Set<string>;
  listener: Fiber.Fiber<unknown, unknown> | undefined;
  clock: number;
  /** How many times the runners have started; a message key is only remembered within one. */
  generation: number;
}

const unknownSession = "ses_unknown";

/** Three hours: well past `liveWithin`. */
const oldAge = Duration.toMillis(Duration.hours(3));

/** The fake's session times are counters; the model says when a session was last updated, in ms of its clock. */
const setUpdated = (session: FakeSession, ms: number) =>
  Object.assign(session, { created: ms });

const permissionRoute = "GET api/session/:id/permission";
const formRoute = "GET api/session/:id/form";
const promptRoute = "POST api/session/:id/prompt";

const on = <A, E>(
  app: App,
  effect: Effect.Effect<A, E, SessionRunner | Relay | Held>,
) =>
  app.runtime.runPromiseExit(
    effect.pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
  );

const isTagged = Schema.is(Schema.Struct({ _tag: Schema.String }));

const tagOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return "ok";

  return Option.match(Exit.findErrorOption(exit), {
    onNone: () => "defect",
    onSome: (error) => (isTagged(error) ? error._tag : "defect"),
  });
};

const sessionOf = (app: App, n: number) =>
  n < 0 ? unknownSession : (app.started[n]?.id ?? unknownSession);

const openRuntime = async (app: App) => {
  app.runtime = makeRuntime(app.context);

  app.listener = app.runtime.runFork(
    Effect.flatMap(Relay, (relay) => relay.listen).pipe(
      Random.withSeed(`${app.seed}:listen:${app.calls.n++}`),
    ),
  );

  await delay(30);
};

const advance = async (app: App, seconds: number) => {
  await delay(10);
  await app.base.runPromise(TestClock.adjust(`${seconds} seconds`));
  app.clock += seconds * 1000;
};

/** Gives retried streams time to notice and wake, over a clock that only moves when told. */
const nudge = async (app: App) => {
  for (let round = 0; round < 3; round++) await advance(app, 2);
};

const heldItems = (app: App) =>
  app.base.runPromise(
    Effect.flatMap(Held, (held) =>
      held.list({
        kinds: ["permission"],
        states: ["open", "answered", "withdrawn", "superseded"],
      }),
    ),
  );

const viewHeld = (
  items: Awaited<ReturnType<typeof heldItems>>,
): ReadonlyArray<HeldView> =>
  items.flatMap((item) => {
    const permission =
      item.permission?.id ??
      /(?:^|\n)Permission (\S+)\s*$/.exec(item.summary)?.[1];

    return permission === undefined || item.about.session === undefined
      ? []
      : [
          {
            id: item.id,
            state: item.state,
            session: item.about.session,
            permission,
            choice: item.answer?.choice ?? null,
          },
        ];
  });

const expectedReply = (choice: string | null) =>
  choice === "allow-once"
    ? "once"
    : choice === "allow-always" || choice === "allow-for"
      ? "always"
      : choice === "deny"
        ? "reject"
        : null;

/** Runs a follow for the follower, and answers `live` or how it ended at once. */
const connect = async (
  app: App,
  follower: Follower,
  after: string | undefined,
) => {
  const events = app.fake.count("GET api/event");
  let tag = "live";

  follower.fiber = app.runtime.runFork(
    Effect.flatMap(SessionRunner, (runner) =>
      runner
        .follow({
          session: decodeSession(follower.session),
          ...(after !== undefined && { after }),
        })
        .pipe(
          Stream.runForEach((message) =>
            Effect.sync(() => {
              if (!follower.held.has(message.id))
                follower.seen.push(message.id);

              follower.held.set(message.id, message);
            }),
          ),
        ),
    ).pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          if (follower.status === "dead") return;

          follower.status = "failed";
          tag = tagOf(exit);
        }),
      ),
      Random.withSeed(`${app.seed}:${app.calls.n++}`),
    ),
  );

  await waitFor(
    () => app.fake.count("GET api/event") > events || tag !== "live",
    500,
  );

  return tag;
};

const perform = async (app: App, a: Act): Promise<Reply> => {
  const up = app.fake.up;
  const base = { op: a.op, up, fresh: true };

  switch (a.op) {
    case "start": {
      const exit = await on(
        app,
        Effect.flatMap(SessionRunner, (runner) =>
          runner.start(
            decodeRun({
              key: a.key,
              spec: {
                title: `Session ${a.key}`,
                role: "builder",
                why: "model",
                prompt: `go ${a.key}`,
                ...(a.herdr && { runner: "herdr" }),
              },
              profile: "p/m#high",
            }),
          ),
        ),
      );

      if (Exit.isSuccess(exit)) {
        const id = exit.value.id;

        app.recording.known.add(id);

        if (!app.started.some((each) => each.id === id))
          app.started.push({ n: app.started.length, id });
      }

      return { ...base, result: tagOf(exit) };
    }

    case "message": {
      const fresh = !app.usedKeys.has(a.key);

      app.usedKeys.add(a.key);

      const session = sessionOf(app, a.n);

      const exit = await on(
        app,
        Effect.flatMap(SessionRunner, (runner) =>
          runner.message({
            key: a.key,
            session: decodeSession(session),
            message: `m:${a.key}:g${app.generation}`,
          }),
        ),
      );

      return {
        ...base,
        fresh,
        result:
          session === unknownSession ? `unknown:${tagOf(exit)}` : tagOf(exit),
      };
    }

    case "write": {
      app.counter.n += 1;
      app.fake.write(sessionOf(app, a.n), a.who, `w${app.counter.n}`);

      return { ...base, result: "ok" };
    }

    case "compact": {
      const session = sessionOf(app, a.n);

      const exit = await on(
        app,
        Effect.flatMap(SessionRunner, (runner) =>
          runner.compact({ session: decodeSession(session) }),
        ),
      );

      return {
        ...base,
        result:
          session === unknownSession ? `unknown:${tagOf(exit)}` : tagOf(exit),
      };
    }

    case "stop": {
      const exit = await on(
        app,
        Effect.flatMap(SessionRunner, (runner) =>
          runner.stop({ session: decodeSession(sessionOf(app, a.n)) }),
        ),
      );

      return { ...base, result: tagOf(exit) };
    }

    case "ask": {
      const session = sessionOf(app, a.n);
      const made = app.fake.ask(session, "Run ls");

      if (made !== undefined) app.prompted.add(session);

      return { ...base, result: made === undefined ? "none" : "ok" };
    }

    case "dismiss": {
      app.fake.dismiss(sessionOf(app, a.n));

      return { ...base, result: "ok" };
    }

    case "answer": {
      const open = viewHeld(await heldItems(app)).filter(
        (item) => item.state === "open",
      );

      const item = open[a.n];

      if (item === undefined) return { ...base, result: "none" };

      const before = app.fake.replies.length;

      const exit = await app.base.runPromiseExit(
        Effect.flatMap(Held, (held) =>
          held.answer({
            held: decodeHeld(item.id),
            choice: a.choice,
            ...(a.choice === "allow-for" && { scope: "these-repos" as const }),
            from: "dashboard",
          }),
        ).pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
      );

      await waitFor(() => app.fake.replies.length > before, 200);

      return { ...base, result: Exit.isSuccess(exit) ? "ok" : "refused" };
    }

    case "follow": {
      const session = sessionOf(app, a.n);
      const all = transcriptOf(app.fake, session);
      const open = all.findIndex((each) => each.line.endsWith("(unfinished)"));

      const follower: Follower = {
        n: app.followers.length,
        session,
        start: open === -1 ? all.length : open,
        seen: [],
        held: new Map(),
        status: "live",
        fiber: undefined,
      };

      app.followers.push(follower);

      const tag = await connect(app, follower, undefined);

      return {
        ...base,
        result:
          follower.status === "failed"
            ? `${session === unknownSession ? "unknown:" : ""}${tag}`
            : "live",
      };
    }

    // A follower drops, misses a message, and follows again from what it holds
    case "reconnect": {
      const follower = app.followers[a.n];

      if (follower?.status !== "live" || follower.fiber === undefined)
        return { ...base, result: "none" };

      follower.status = "dead";
      await app.runtime.runPromise(Fiber.interrupt(follower.fiber));
      follower.status = "live";

      let after: string | undefined;

      for (const [index, each] of transcriptOf(
        app.fake,
        follower.session,
      ).entries()) {
        const held = follower.held.get(each.id);

        if (
          index >= follower.start &&
          (held === undefined || held.unfinished === true)
        )
          break;

        after = each.id;
      }

      if (after !== undefined) {
        app.counter.n += 1;
        app.fake.write(follower.session, "assistant", `w${app.counter.n}`);
      }

      const tag = await connect(app, follower, after);

      return { ...base, result: tag };
    }

    case "open": {
      const session = sessionOf(app, a.n);

      app.counter.n += 1;
      app.fake.write(session, "assistant", `w${app.counter.n}`, { open: true });
      app.fake.emit(session, "session.text.ended");

      return { ...base, result: "ok" };
    }

    case "finish": {
      const session = sessionOf(app, a.n);

      // OpenCode settles a reply as the next one starts, so only the newest
      // can finish
      const found = messagesOf(app.fake, session).findLast(
        (each) => each.type === "assistant",
      );

      if (found === undefined || found.completed !== undefined)
        return { ...base, result: "none" };

      Object.assign(found, {
        content: [
          { type: "text", text: `${textOfParts(found.content)} whole` },
        ],
      });
      app.fake.complete(session, found.id);

      return { ...base, result: "ok" };
    }

    // The read a landed message asks a follower for fails once
    case "fail": {
      const follower = app.followers[a.n];

      if (follower?.status !== "live" || !app.fake.up)
        return { ...base, result: "none" };

      app.counter.n += 1;
      app.fake.failNext("GET api/session/:id/message");
      app.fake.write(follower.session, "assistant", `w${app.counter.n}`);
      await nudge(app);

      return { ...base, result: "ok" };
    }

    case "adopt": {
      const updatedAt = a.old ? app.clock - oldAge : app.clock;

      const made = app.fake.seed({
        title: `Adopted ${app.extras.length}`,
        directory: "/d",
        metadata: {},
      });

      setUpdated(made, updatedAt);
      app.fake.write(made.id, "assistant", "Done.");

      app.extras.push({
        id: made.id,
        title: made.title,
        child: false,
        knownAt: undefined,
        updatedAt,
      });

      return { ...base, result: "ok" };
    }

    case "child": {
      const parent = app.started[a.n];
      const inherited = parent && app.fake.sessions.get(parent.id);

      if (parent === undefined || inherited === undefined)
        return { ...base, result: "none" };

      const made = app.fake.seed({
        title: `Child ${app.extras.length}`,
        directory: "/d",
        metadata: inherited.metadata,
        parentID: parent.id,
      });

      setUpdated(made, app.clock);
      app.fake.write(made.id, "assistant", "Done.");

      app.extras.push({
        id: made.id,
        title: made.title,
        child: true,
        knownAt: undefined,
        updatedAt: app.clock,
      });

      return { ...base, result: "ok" };
    }

    case "wake": {
      const extra = app.extras[a.n];
      const found = extra && app.fake.sessions.get(extra.id);

      if (extra === undefined || found === undefined)
        return { ...base, result: "none" };

      setUpdated(found, app.clock);
      extra.updatedAt = app.clock;

      return { ...base, result: "ok" };
    }

    case "learn": {
      const extra = app.extras[a.n];

      if (extra === undefined || extra.knownAt !== undefined)
        return { ...base, result: "none" };

      app.recording.known.add(extra.id);
      extra.knownAt = app.clock;

      return { ...base, result: "ok" };
    }

    case "restart": {
      for (const follower of app.followers) follower.status = "dead";

      await app.runtime.dispose();
      app.generation += 1;
      await openRuntime(app);

      return { ...base, result: "ok" };
    }

    case "cutoff": {
      // OpenCode restarts under every running turn, and a nudge to carry on
      // may or may not get through
      const pass = Effect.flatMap(Relay, (relay) => relay.pass);

      const looked = async () => {
        await advance(app, 15);
        await on(app, pass);
      };

      if (!app.fake.up) return { ...base, result: "none" };

      await looked();

      const cut = app.started.flatMap((each) => {
        const found = app.fake.sessions.get(each.id);

        return found !== undefined &&
          found.busy &&
          !found.archived &&
          found.permissions.length === 0 &&
          found.forms.length === 0
          ? [found]
          : [];
      });

      if (cut.length === 0) return { ...base, result: "none" };

      const nudges = (session: string) =>
        app.fake.prompts.filter(
          (prompt) => prompt.session === session && prompt.text === nudgeText,
        ).length;

      // A failed nudge is the server's to pass on, to a coordinator or the user
      const reports = (session: string) =>
        app.recording.unnudged.filter((each) => each.session === session)
          .length;

      const before = cut.map((each) => ({
        id: each.id,
        nudges: nudges(each.id),
        reports: reports(each.id),
      }));

      app.fake.down();
      await looked();
      app.fake.back();

      for (const each of cut) each.busy = false;

      if (a.fail) app.fake.failNext(promptRoute, 1_000);

      await looked();
      await looked();

      app.fake.failNext(promptRoute, 0);

      const bad = before.filter(
        (each) =>
          nudges(each.id) - each.nudges !== (a.fail ? 0 : 1) ||
          reports(each.id) - each.reports !== (a.fail ? 1 : 0),
      );

      return {
        ...base,
        result: bad.length === 0 ? "ok" : `cutoff-wrong:${a.fail}`,
      };
    }

    case "down": {
      app.fake.down();

      return { ...base, result: "ok" };
    }

    case "back": {
      app.fake.back();
      await nudge(app);

      return { ...base, up: true, result: "ok" };
    }

    case "tick": {
      // A long jump is only taken while OpenCode is up: a follower's backoff
      // over a long outage is not what this model checks
      await advance(app, app.fake.up ? a.seconds : Math.min(a.seconds, 70));

      const asked = () =>
        app.fake.count(permissionRoute) + app.fake.count(formRoute);

      const askedBefore = asked();

      const exit = await on(
        app,
        Effect.flatMap(Relay, (relay) => relay.pass),
      );

      await waitFor(() => false, 20);

      if (!Exit.isSuccess(exit) || !up) return { ...base, result: tagOf(exit) };

      // What a pass owes, by the session's own time: one updated within the
      // grace window is observed by the first pass after the server learns
      // of it; one still live, within five minutes of that; an old idle one
      // not until it's updated again (or runs)
      const owed = app.extras.filter((extra) => {
        if (
          extra.knownAt === undefined ||
          app.recording.observed.some((each) => each.session === extra.id)
        )
          return false;

        const age = app.clock - extra.updatedAt;

        if (age < Duration.toMillis(learnWithin))
          return app.clock > extra.knownAt;

        return (
          age < Duration.toMillis(liveWithin) &&
          app.clock > extra.knownAt + Duration.toMillis(lookAgainEvery)
        );
      });

      // OpenCode is asked for permissions and questions, twice at most, only
      // about sessions the server knows, however many it doesn't, and once
      // more for a session with a request on record, to learn how that ended
      const wasted =
        asked() - askedBefore >
        2 * app.recording.known.size + app.prompted.size;

      const gone = async () =>
        viewHeld(await heldItems(app)).filter(
          (item) =>
            item.state === "open" &&
            !(
              app.fake.sessions
                .get(item.session)
                ?.permissions.some((each) => each.id === item.permission) ??
              false
            ),
        );

      let stale = await gone();

      // A prompt gone without an answer is settled by a pass `endingWait`
      // after the first to miss it, so OpenCode's own word on it can still
      // arrive
      if (stale.length > 0) {
        const missed = new Set(stale.map((item) => item.permission));

        const again = () =>
          on(
            app,
            Effect.flatMap(Relay, (relay) => relay.pass),
          );

        await again();
        await advance(app, Duration.toSeconds(endingWait) + 1);
        await again();
        await waitFor(() => false, 20);

        stale = app.fake.up
          ? (await gone()).filter((item) => missed.has(item.permission))
          : [];
      }

      // A prompt pending on a session the server knows is held by the first
      // pass that looks, whether or not it has waited
      const items = viewHeld(await heldItems(app));

      const unheld = [...app.fake.sessions.values()].filter(
        (session) =>
          app.recording.known.has(session.id) &&
          !session.archived &&
          session.permissions.some(
            (permission) =>
              !items.some(
                (item) =>
                  item.session === session.id &&
                  item.permission === permission.id,
              ),
          ),
      );

      return {
        ...base,
        result:
          owed.length > 0
            ? "stranded"
            : wasted
              ? "wasted"
              : stale.length > 0
                ? "stale"
                : unheld.length > 0
                  ? "unheld"
                  : "ok",
      };
    }
  }
};

const sequential = new Set([
  "restart",
  "cutoff",
  "down",
  "back",
  "tick",
  "follow",
  "fail",
  "reconnect",
]);

const modelHost = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const root = mkdtempSync(`${tmpdir()}/w2-model-`);
    const fake = new FakeOpenCode();
    const recording = newRecording();
    const base = makeBase(fake, root, recording);
    const context = await base.context();

    const app: App = {
      runtime: makeRuntime(context),
      base,
      context,
      fake,
      recording,
      root,
      seed: ctx.seed.toString(),
      calls: { n: 0 },
      counter: { n: 0 },
      started: [],
      extras: [],
      followers: [],
      usedKeys: new Set(),
      prompted: new Set(),
      listener: undefined,
      clock: start,
      generation: 0,
    };

    await openRuntime(app);

    return app;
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
  observe: async (app): Promise<Snap> => {
    const items = viewHeld(await heldItems(app));
    const up = app.fake.up;

    await waitFor(() => !up || caughtUp(app));

    // A read that failed waits on the clock to be tried again
    for (let round = 0; round < 2 && up && !caughtUp(app); round++) {
      await advance(app, 30);
      await waitFor(() => caughtUp(app), 200);
    }

    const perKey: Record<string, number> = {};

    for (const session of app.fake.sessions.values()) {
      if (session.parentID !== undefined) continue;

      const key = Option.getOrUndefined(markingOf(session.metadata))?.key;

      if (key !== undefined) perKey[key] = (perKey[key] ?? 0) + 1;
    }

    const perText: Record<string, number> = {};

    for (const prompt of app.fake.prompts)
      if (prompt.text.startsWith("m:"))
        perText[prompt.text] = (perText[prompt.text] ?? 0) + 1;

    const open = items.filter((item) => item.state === "open");

    const counts = new Map<string, number>();

    for (const item of open) {
      const key = `${item.session}/${item.permission}`;

      counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    const wrongReplies = app.fake.replies.filter((reply) => {
      const answered = items.find(
        (item) =>
          item.state === "answered" &&
          item.session === reply.session &&
          item.permission === reply.permission,
      );

      return (
        answered === undefined ||
        expectedReply(answered.choice) !== reply.decision
      );
    }).length;

    return {
      up,
      started: app.started,
      extras: app.extras.map((extra, n) => ({
        n,
        learned: extra.knownAt !== undefined,
      })),
      openHeld: open.map((_, n) => ({ n })),
      perKey,
      perText,
      followers: app.followers.map((follower) => viewOf(app.fake, follower)),
      duplicates: [...counts.values()].filter((count) => count > 1).length,
      wrongReplies,
      wrongTitles: app.extras.filter(
        (extra) =>
          app.fake.sessions.get(extra.id)?.title !== extra.title ||
          app.recording.observed.some(
            (each) =>
              each.session === extra.id &&
              (each.title ?? extra.title) !== extra.title,
          ),
      ).length,
      staleHeld: open.filter(
        (item) =>
          !(
            app.fake.sessions
              .get(item.session)
              ?.permissions.some((each) => each.id === item.permission) ?? false
          ),
      ).length,
    };
  },
  close: async (app) => {
    for (const follower of app.followers) follower.status = "dead";

    await app.runtime.dispose();
    await app.base.dispose();
    rmSync(app.root, { recursive: true, force: true });
  },
});

export default test<Act, State, { runners: typeof modelHost }>({
  id: "runners",
  maxSteps: 14,
  concurrency: 3,
  hosts: { runners: modelHost },
  state: () => ({ ticks: 0 }),
  choices(w): Array<Choice<Act>> {
    const snap = w.snapshots.runners;
    const started = snap?.started ?? [];
    const open = snap?.openHeld ?? [];

    const fixed: Array<Choice<Act>> = [
      ...keys.map((key) => choice<Act>({ op: "start", key, herdr: false }, 3)),
      choice<Act>({ op: "start", key: "k0", herdr: true }),
      choice<Act>({ op: "restart" }),
      choice<Act>({ op: "cutoff", fail: false }),
      choice<Act>({ op: "cutoff", fail: true }),
      choice<Act>({ op: "down" }),
      choice<Act>({ op: "back" }),
      choice<Act>({ op: "tick", seconds: 15 }, 2),
      choice<Act>({ op: "tick", seconds: 70 }, 2),
      choice<Act>({ op: "tick", seconds: 600 }),
      choice<Act>({ op: "tick", seconds: 2400 }),
      choice<Act>({ op: "adopt", old: false }),
      choice<Act>({ op: "adopt", old: true }, 2),
      choice<Act>({ op: "message", n: -1, key: "m0" }),
      choice<Act>({ op: "message", n: -1, key: "m3" }),
      choice<Act>({ op: "compact", n: -1 }),
      choice<Act>({ op: "stop", n: -1 }),
      choice<Act>({ op: "follow", n: -1 }),
    ];

    const targeted = started.flatMap((each): Array<Choice<Act>> => [
      ...messageKeys.map((key) =>
        choice<Act>({ op: "message", n: each.n, key }, 2),
      ),
      choice<Act>({ op: "write", n: each.n, who: "assistant" }, 2),
      choice<Act>({ op: "write", n: each.n, who: "user" }, 2),
      choice<Act>({ op: "write", n: each.n, who: "synthetic" }),
      choice<Act>({ op: "open", n: each.n }, 2),
      choice<Act>({ op: "finish", n: each.n }, 2),
      choice<Act>({ op: "compact", n: each.n }),
      choice<Act>({ op: "stop", n: each.n }),
      choice<Act>({ op: "ask", n: each.n }, 2),
      choice<Act>({ op: "dismiss", n: each.n }),
      choice<Act>({ op: "follow", n: each.n }, 2),
      choice<Act>({ op: "child", n: each.n }),
    ]);

    const learning = (snap?.extras ?? []).flatMap((each) => [
      ...(each.learned ? [] : [choice<Act>({ op: "learn", n: each.n }, 3)]),
      choice<Act>({ op: "wake", n: each.n }),
    ]);

    const answers = open.flatMap((each) =>
      choices.map((pick) =>
        choice<Act>({ op: "answer", n: each.n, choice: pick }),
      ),
    );

    const reconnects = (snap?.followers ?? []).flatMap((each) =>
      each.status === "live"
        ? [
            choice<Act>({ op: "reconnect", n: each.n }, 2),
            choice<Act>({ op: "fail", n: each.n }),
          ]
        : [],
    );

    return [...fixed, ...targeted, ...learning, ...answers, ...reconnects];
  },
  act(w, a) {
    w.hosts.runners.send(a);
  },
  reply(w, _sent, rawReply) {
    const raw = decodeReply(rawReply);

    assert(raw.result !== "defect", "no-call-fails-as-a-defect", raw.op);
    assert(
      raw.result !== "stranded",
      "a-session-the-server-learns-of-is-observed-by-a-pass-while-its-own-time-says-it-is-live",
      raw.op,
    );
    assert(
      raw.result !== "wasted",
      "opencode-is-asked-about-permissions-only-for-sessions-the-server-knows",
      raw.op,
    );
    assert(
      raw.result !== "stale",
      "after-a-pass-no-held-item-waits-on-a-prompt-that-is-gone",
      raw.op,
    );
    assert(
      raw.result !== "unheld",
      "after-a-pass-every-pending-prompt-of-a-known-session-is-held",
      raw.op,
    );

    if (raw.op === "tick") w.state.ticks += 1;

    assert(
      !raw.result.startsWith("cutoff-wrong"),
      "a-turn-OpenCodes-restart-cut-off-is-nudged-once-and-a-failed-nudge-is-reported-once",
      raw.result,
    );

    if (raw.op === "start") {
      assert(
        raw.result === "ok" || raw.result === "RunnerFailed",
        "a-start-succeeds-or-fails-as-RunnerFailed",
        raw.result,
      );

      if (raw.up)
        assert(
          raw.result === "ok" ||
            (_sent.action.op === "start" && _sent.action.herdr),
          "a-start-with-the-service-up-succeeds",
          raw.result,
        );
    }

    if (raw.result.startsWith("unknown:")) {
      const tag = raw.result.slice("unknown:".length);

      if (raw.op === "stop") return;

      if (raw.fresh)
        assert(
          raw.up ? tag === "NotRunningHere" : tag === "RunnerFailed",
          "a-call-on-a-session-OpenCode-hasnt-fails-as-NotRunningHere-or-RunnerFailed",
          `${raw.op}: ${raw.result}`,
        );
    }

    if (raw.op === "follow" && raw.result !== "live")
      assert(
        raw.result === "RunnerFailed" ||
          raw.result === "unknown:NotRunningHere" ||
          raw.result === "unknown:RunnerFailed",
        "a-follow-fails-typed",
        raw.result,
      );
  },
  check(w) {
    const snap = w.snapshots.runners;

    for (const [key, count] of Object.entries(snap.perKey))
      expect(count, `one-OpenCode-session-per-key (${key})`).toEqual(1);

    for (const [text, count] of Object.entries(snap.perText))
      expect(count, `a-repeated-message-key-prompts-once (${text})`).toEqual(1);

    expect(
      snap.duplicates,
      "a-permission-has-at-most-one-open-held-item",
    ).toEqual(0);
    expect(
      snap.wrongReplies,
      "every-reply-is-the-one-his-answer-maps-to",
    ).toEqual(0);
    expect(
      snap.wrongTitles,
      "a-session-keeps-its-own-title-and-a-child-is-never-given-its-parents",
    ).toEqual(0);

    for (const follower of snap.followers) {
      if (follower.status !== "live" || !snap.up) continue;

      assert(
        JSON.stringify(follower.holds) === JSON.stringify(follower.expected),
        "a-follower-holds-what-the-transcript-holds",
        JSON.stringify(follower),
      );
    }
  },
});
