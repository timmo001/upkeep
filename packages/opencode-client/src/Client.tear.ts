/**
 * A Tear model of the OpenCode client alone, over the in-memory service:
 * seeded, overlapping creates, prompts, reads, interrupts, archives and
 * calls on sessions that don't exist, with the service going down and back.
 *
 * It checks that every call fails typed, never as a defect: a service that's
 * down is `OpenCodeUnavailable` and a session it hasn't is `SessionGone`; that
 * a call on a session made here succeeds while it's up; and that a session's
 * messages read back are exactly the prompts sent to it, in order.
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
import {
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Option,
  Random,
  Schema,
} from "effect";
import { OpenCode } from "./Client.ts";
import {
  FakeOpenCode,
  layerClient,
  layerPlatform,
  register,
} from "./testing.ts";

type Act =
  | { op: "create" }
  | { op: "prompt"; n: number }
  | { op: "read"; n: number }
  | { op: "archive"; n: number }
  | { op: "interrupt"; n: number }
  | {
      op: "missing";
      call: "get" | "prompt" | "messages" | "interrupt" | "compact";
    }
  | { op: "list" }
  | { op: "down" }
  | { op: "back" };

const Reply = Schema.Struct({
  op: Schema.String,
  result: Schema.String,
  up: Schema.Boolean,
});

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);

interface Snap {
  readonly sessions: ReadonlyArray<number>;
  readonly up: boolean;
  /** Sessions whose messages aren't exactly the prompts sent to them. */
  readonly misread: number;
}

interface App {
  readonly runtime: ManagedRuntime.ManagedRuntime<OpenCode, unknown>;
  readonly fake: FakeOpenCode;
  readonly root: string;
  readonly seed: string;
  readonly calls: { n: number };
  readonly made: Array<{ readonly id: string; readonly sent: Array<string> }>;
  misread: number;
}

const isTagged = Schema.is(Schema.Struct({ _tag: Schema.String }));

const tagOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit)
    ? "ok"
    : Option.match(Exit.findErrorOption(exit), {
        onNone: () => "defect",
        onSome: (error) => (isTagged(error) ? error._tag : "defect"),
      });

const on = <A, E>(app: App, effect: Effect.Effect<A, E, OpenCode>) =>
  app.runtime.runPromiseExit(
    effect.pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
  );

const perform = async (app: App, a: Act): Promise<Reply> => {
  const up = app.fake.up;
  const base = { op: a.op, up };
  const sessionOf = (n: number) => app.made[n];

  switch (a.op) {
    case "create": {
      const exit = await on(
        app,
        Effect.flatMap(OpenCode, (oc) =>
          oc.create({
            title: "t",
            directory: "/d",
            model: { providerID: "p", modelID: "m" },
            variant: "high",
            metadata: { upkeep: { key: "k" } },
          }),
        ),
      );

      if (Exit.isSuccess(exit)) app.made.push({ id: exit.value.id, sent: [] });

      return { ...base, result: tagOf(exit) };
    }

    case "prompt": {
      const target = sessionOf(a.n);

      if (target === undefined) return { ...base, result: "none" };

      const text = `p${target.sent.length}-${a.n}`;

      const exit = await on(
        app,
        Effect.flatMap(OpenCode, (oc) => oc.prompt(target.id, text)),
      );

      if (Exit.isSuccess(exit)) target.sent.push(text);

      return { ...base, result: tagOf(exit) };
    }

    case "read": {
      const target = sessionOf(a.n);

      if (target === undefined) return { ...base, result: "none" };

      const exit = await on(
        app,
        Effect.flatMap(OpenCode, (oc) =>
          oc.messages(target.id, { order: "asc", limit: 100 }),
        ),
      );

      if (Exit.isSuccess(exit)) {
        const texts = exit.value.messages.map((message) => message.text ?? "");

        if (JSON.stringify(texts) !== JSON.stringify(target.sent))
          app.misread += 1;
      }

      return { ...base, result: tagOf(exit) };
    }

    case "archive":
    case "interrupt": {
      const target = sessionOf(a.n);

      if (target === undefined) return { ...base, result: "none" };

      const exit = await on(
        app,
        Effect.flatMap(OpenCode, (oc) =>
          a.op === "archive"
            ? oc.update(target.id, { archived: true })
            : oc.interrupt(target.id),
        ),
      );

      return { ...base, result: tagOf(exit) };
    }

    case "missing": {
      const exit = await on(
        app,
        Effect.flatMap(OpenCode, (oc) => {
          switch (a.call) {
            case "get":
              return oc.get("ses_missing");
            case "prompt":
              return oc.prompt("ses_missing", "hi");
            case "messages":
              return oc.messages("ses_missing");
            case "interrupt":
              return oc.interrupt("ses_missing");
            case "compact":
              return oc.compact("ses_missing");
          }
        }),
      );

      return { ...base, result: `missing:${tagOf(exit)}` };
    }

    case "list": {
      const exit = await on(
        app,
        Effect.flatMap(OpenCode, (oc) => oc.list()),
      );

      return { ...base, result: tagOf(exit) };
    }

    case "down": {
      app.fake.down();

      return { ...base, result: "ok" };
    }

    case "back": {
      app.fake.back();

      return { ...base, up: true, result: "ok" };
    }
  }
};

const clientHost = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const root = mkdtempSync(`${tmpdir()}/oc-model-`);
    const fake = new FakeOpenCode();

    register(root);

    const layer = layerClient(fake).pipe(
      Layer.provideMerge(layerPlatform(root)),
    );

    return {
      runtime: ManagedRuntime.make(layer),
      fake,
      root,
      seed: ctx.seed.toString(),
      calls: { n: 0 },
      made: [],
      misread: 0,
    };
  },
  act: (app, a) => perform(app, a),
  observe: (app): Snap => ({
    sessions: app.made.map((_, n) => n),
    up: app.fake.up,
    misread: app.misread,
  }),
  close: async (app) => {
    await app.runtime.dispose();
    rmSync(app.root, { recursive: true, force: true });
  },
});

export default test<Act, Record<string, never>, { client: typeof clientHost }>({
  id: "client",
  maxSteps: 14,
  hosts: { client: clientHost },
  state: () => ({}),
  choices(w): Array<Choice<Act>> {
    const sessions = w.snapshots.client?.sessions ?? [];

    return [
      choice<Act>({ op: "create" }, 3),
      choice<Act>({ op: "list" }),
      choice<Act>({ op: "down" }),
      choice<Act>({ op: "back" }, 2),
      ...(["get", "prompt", "messages", "interrupt", "compact"] as const).map(
        (call) => choice<Act>({ op: "missing", call }),
      ),
      ...sessions.flatMap((n) => [
        choice<Act>({ op: "prompt", n }, 3),
        choice<Act>({ op: "read", n }, 2),
        choice<Act>({ op: "archive", n }),
        choice<Act>({ op: "interrupt", n }),
      ]),
    ];
  },
  act(w, a) {
    w.hosts.client.send(a);
  },
  reply(_w, _sent, rawReply) {
    const raw = decodeReply(rawReply);

    assert(!raw.result.endsWith("defect"), "no-call-fails-as-a-defect", raw.op);

    if (raw.result === "none" || raw.op === "down" || raw.op === "back") return;

    if (raw.result.startsWith("missing:")) {
      const tag = raw.result.slice("missing:".length);

      assert(
        raw.up ? tag === "SessionGone" : tag === "OpenCodeUnavailable",
        "a-missing-session-is-SessionGone-and-a-down-service-OpenCodeUnavailable",
        `${raw.op}: ${raw.result}`,
      );

      return;
    }

    assert(
      raw.up ? raw.result === "ok" : raw.result === "OpenCodeUnavailable",
      "a-call-succeeds-while-the-service-is-up-and-fails-OpenCodeUnavailable-while-down",
      `${raw.op}: ${raw.result}`,
    );
  },
  check(w) {
    expect(
      w.snapshots.client.misread,
      "a-sessions-messages-are-the-prompts-sent-to-it-in-order",
    ).toEqual(0);
  },
});
