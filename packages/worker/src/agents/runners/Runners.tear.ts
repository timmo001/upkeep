/**
 * A Tear model of the session runners and the relay over an in-memory
 * OpenCode (the same HTTP shapes the client calls, behind the real client)
 * and Held's real `layerSql` over `:memory:`. Seeded actions: starts with new
 * and repeated keys (and one for Herdr, which isn't here), the runners
 * restarting, messages with new and repeated keys (to sessions here and
 * ones OpenCode doesn't have), followers while messages land, compaction,
 * stops, the service going down and back, a permission appearing and being
 * answered in Held or somewhere else, and the relay's passes with the
 * clock moved. Concurrent calls run together; restarts, outages, follows
 * and passes run alone afterwards, in order.
 *
 * It checks that there is one OpenCode session per key across restarts; that
 * a repeated message key prompts once; that a follower sees every message
 * written after it started, in order, once; that a message to a session
 * OpenCode doesn't have fails `NotRunningHere` and one to a service that's
 * down fails `RunnerFailed`, never a defect; that a permission has at most
 * one open held item; that after a pass no held item waits on a prompt that
 * is gone; and that every reply sent to OpenCode is the one his answer maps
 * to.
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
import { FakeOpenCode } from "@upkeep/opencode-client/testing";
import {
  Context,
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
import { type Recording, layer, newRecording } from "./testing.ts";
import { make as makeRelay } from "./Watcher.ts";
import { markingOf } from "./meta.ts";

const keys = ["k0", "k1", "k2"] as const;
const messageKeys = ["m0", "m1", "m2", "m3"] as const;
const choices = ["allow-once", "allow-always", "allow-for", "deny"] as const;

type Act =
  | { op: "start"; key: string; herdr: boolean }
  | { op: "message"; n: number; key: string }
  | { op: "write"; n: number; who: "user" | "assistant" }
  | { op: "compact"; n: number }
  | { op: "stop"; n: number }
  | { op: "ask"; n: number }
  | { op: "dismiss"; n: number }
  | { op: "answer"; n: number; choice: (typeof choices)[number] }
  | { op: "follow"; n: number }
  | { op: "restart" }
  | { op: "down" }
  | { op: "back" }
  | { op: "tick"; seconds: 15 | 30 | 70 };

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
  readonly start: number;
  readonly seen: Array<string>;
  status: "live" | "failed" | "dead";
  fiber: Fiber.Fiber<unknown, unknown> | undefined;
}

interface FollowerView {
  readonly n: number;
  readonly status: string;
  readonly seen: ReadonlyArray<string>;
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
  readonly openHeld: ReadonlyArray<{ readonly n: number }>;
  readonly perKey: Readonly<Record<string, number>>;
  readonly perText: Readonly<Record<string, number>>;
  readonly followers: ReadonlyArray<FollowerView>;
  readonly duplicates: number;
  readonly wrongReplies: number;
  readonly staleHeld: number;
}

interface State {
  ticks: number;
}

const start = Date.parse("2026-03-10T12:00:00Z");

const messagesOf = (fake: FakeOpenCode, session: string) =>
  fake.sessions.get(session)?.messages ?? [];

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (condition: () => boolean, ms = 400) => {
  for (let waited = 0; waited < ms && !condition(); waited += 10)
    await delay(10);
};

interface Relay {
  readonly pass: Effect.Effect<void>;
  readonly listen: Effect.Effect<void>;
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
  readonly followers: Array<Follower>;
  readonly usedKeys: Set<string>;
  listener: Fiber.Fiber<unknown, unknown> | undefined;
  clock: number;
  /** How many times the runners have started; a message key is only remembered within one. */
  generation: number;
}

const unknownSession = "ses_unknown";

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
    const permission = /(?:^|\n)Permission (\S+)\s*$/.exec(item.summary)?.[1];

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
      const made = app.fake.ask(sessionOf(app, a.n), "Run ls");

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

      const follower: Follower = {
        n: app.followers.length,
        session,
        start: messagesOf(app.fake, session).length,
        seen: [],
        status: "live",
        fiber: undefined,
      };

      app.followers.push(follower);

      const events = app.fake.count("GET api/event");
      let tag = "live";

      follower.fiber = app.runtime.runFork(
        Effect.flatMap(SessionRunner, (runner) =>
          runner.follow({ session: decodeSession(session) }).pipe(
            Stream.runForEach((message) =>
              Effect.sync(() => {
                follower.seen.push(message.id);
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

      return {
        ...base,
        result:
          follower.status === "failed"
            ? `${session === unknownSession ? "unknown:" : ""}${tag}`
            : "live",
      };
    }

    case "restart": {
      for (const follower of app.followers) follower.status = "dead";

      await app.runtime.dispose();
      app.generation += 1;
      await openRuntime(app);

      return { ...base, result: "ok" };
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
      await advance(app, a.seconds);

      const exit = await on(
        app,
        Effect.flatMap(Relay, (relay) => relay.pass),
      );

      await waitFor(() => false, 20);

      if (!Exit.isSuccess(exit) || !up) return { ...base, result: tagOf(exit) };

      const stale = viewHeld(await heldItems(app)).filter(
        (item) =>
          item.state === "open" &&
          !(
            app.fake.sessions
              .get(item.session)
              ?.permissions.some((each) => each.id === item.permission) ?? false
          ),
      );

      return { ...base, result: stale.length > 0 ? "stale" : "ok" };
    }
  }
};

const sequential = new Set(["restart", "down", "back", "tick", "follow"]);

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
      followers: [],
      usedKeys: new Set(),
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

    await waitFor(
      () =>
        !up ||
        app.followers.every(
          (follower) =>
            follower.status !== "live" ||
            follower.seen.length >=
              messagesOf(app.fake, follower.session).length - follower.start,
        ),
    );

    const perKey: Record<string, number> = {};

    for (const session of app.fake.sessions.values()) {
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
      openHeld: open.map((_, n) => ({ n })),
      perKey,
      perText,
      followers: app.followers.map((follower) => ({
        n: follower.n,
        status: follower.status,
        seen: [...follower.seen],
        expected: messagesOf(app.fake, follower.session)
          .slice(follower.start)
          .map((message) => message.id),
      })),
      duplicates: [...counts.values()].filter((count) => count > 1).length,
      wrongReplies,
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
      choice<Act>({ op: "down" }),
      choice<Act>({ op: "back" }),
      choice<Act>({ op: "tick", seconds: 15 }, 2),
      choice<Act>({ op: "tick", seconds: 70 }, 2),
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
      choice<Act>({ op: "write", n: each.n, who: "user" }),
      choice<Act>({ op: "compact", n: each.n }),
      choice<Act>({ op: "stop", n: each.n }),
      choice<Act>({ op: "ask", n: each.n }, 2),
      choice<Act>({ op: "dismiss", n: each.n }),
      choice<Act>({ op: "follow", n: each.n }, 2),
    ]);

    const answers = open.flatMap((each) =>
      choices.map((pick) =>
        choice<Act>({ op: "answer", n: each.n, choice: pick }),
      ),
    );

    return [...fixed, ...targeted, ...answers];
  },
  act(w, a) {
    w.hosts.runners.send(a);
  },
  reply(w, _sent, rawReply) {
    const raw = decodeReply(rawReply);

    assert(raw.result !== "defect", "no-call-fails-as-a-defect", raw.op);
    assert(
      raw.result !== "stale",
      "after-a-pass-no-held-item-waits-on-a-prompt-that-is-gone",
      raw.op,
    );

    if (raw.op === "tick") w.state.ticks += 1;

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

    for (const follower of snap.followers) {
      if (follower.status !== "live" || !snap.up) continue;

      assert(
        JSON.stringify(follower.seen) === JSON.stringify(follower.expected),
        "a-follower-sees-every-message-written-after-it-started-in-order-once",
        JSON.stringify(follower),
      );
    }
  },
});
