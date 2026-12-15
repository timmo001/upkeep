/**
 * A Tear model of a machine's OpenCode channel: the real `OpenCodes` on the
 * server and the worker's real `Relay.maintain`, joined by in-memory
 * WebSockets, against a stand-in OpenCode (a local HTTP server behind a
 * registration file and a password). Under seeded sequences of requests,
 * event streams, dropped channels and a server that stops accepting, it
 * checks that requests and their bodies are relayed, that an event stream
 * arrives event by event and stops at the OpenCode when the reader goes, that
 * a dropped channel comes back by itself, and that while the machine is
 * offline requests fail at once naming it. A coordinator's call to the
 * machine's headless workers goes through the server's real `Machines.call`
 * to the worker's own answer, and while it's offline fails at once as
 * offline, so its workers read as unreachable rather than gone.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { BunServices } from "@effect/platform-bun";
import { Machines, OpenCodes } from "@upkeep/server";
import { Relay } from "@upkeep/worker";
import {
  ConfigProvider,
  Effect,
  Exit,
  FileSystem,
  Fiber,
  Layer,
  ManagedRuntime,
  Option,
  Redacted,
  Cause,
  Schema,
  Stream,
} from "effect";
import { FetchHttpClient, HttpClientRequest } from "effect/http";
import { Socket } from "effect/socket";
import { join } from "node:path";

type Act =
  | { op: "get"; path: "/api/session" | "/api/session/ses_1/message" }
  | { op: "post"; text: string }
  | { op: "workers"; session: string }
  | { op: "stream"; events: number }
  | { op: "drop" }
  | { op: "accept"; accepting: boolean };

interface Reply {
  readonly ok: boolean;
  readonly body: string;
  readonly ms: number;
  readonly online: boolean;
}

const decodeDial = Schema.decodeUnknownOption(
  Schema.Struct({ headers: Schema.Struct({ authorization: Schema.String }) }),
);

const decodeReply = Schema.decodeUnknownOption(
  Schema.Struct({
    ok: Schema.Boolean,
    body: Schema.String,
    ms: Schema.Number,
    online: Schema.Boolean,
  }),
);

interface Snap {
  readonly online: boolean;
  readonly openStreams: number;
}

interface State {
  accepting: boolean;
  linkUp: boolean;
}

/** One end of an in-memory WebSocket; what one sends the other receives, in order. */
class FakeWs implements Socket.WebSocketLike {
  readyState = 1;
  peer: FakeWs | undefined;
  readonly #listeners = new Map<
    string,
    Set<(event: Socket.WebSocketEvent) => void>
  >();

  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: Socket.WebSocketEvent) => void,
  ) {
    const set = this.#listeners.get(type) ?? new Set();

    set.add(listener);
    this.#listeners.set(type, set);
  }

  removeEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (event: Socket.WebSocketEvent) => void,
  ) {
    this.#listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: Socket.WebSocketEvent) {
    for (const listener of this.#listeners.get(type) ?? []) listener(event);
  }

  send(data: string | Uint8Array<ArrayBuffer>) {
    const peer = this.peer;

    queueMicrotask(() => peer?.emit("message", { data }));
  }

  close(code = 1000) {
    if (this.readyState === 3) return;

    this.readyState = 3;

    const peer = this.peer;

    queueMicrotask(() => {
      this.emit("close", { code });

      if (peer !== undefined && peer.readyState !== 3) {
        peer.readyState = 3;
        peer.emit("close", { code });
      }
    });
  }
}

interface App {
  readonly runtime: ManagedRuntime.ManagedRuntime<OpenCodes, unknown>;
  readonly worker: Fiber.Fiber<never, unknown>;
  readonly fake: ReturnType<typeof Bun.serve>;
  readonly dir: string;
  readonly control: {
    accepting: boolean;
    current: FakeWs | undefined;
    dials: number;
    openStreams: number;
    readonly streams: Set<ReadableStreamDefaultController<Uint8Array>>;
  };
}

const encoder = new TextEncoder();

const until = async (done: () => boolean | Promise<boolean>, ms = 3000) => {
  const end = Date.now() + ms;

  while (Date.now() < end) {
    if (await done()) return true;

    await Bun.sleep(5);
  }

  return done();
};

const online = (app: App) =>
  app.runtime.runPromise(OpenCodes.use((opencodes) => opencodes.online));

const isOnline = async (app: App) => (await online(app)).includes("desk");

const failure = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";

const channelHost = host<App, Act, Reply, Snap>({
  open: async () => {
    const files = <A>(
      use: (fs: FileSystem.FileSystem) => Effect.Effect<A, unknown>,
    ) =>
      Effect.runPromise(
        FileSystem.FileSystem.use(use).pipe(Effect.provide(BunServices.layer)),
      );

    const dir = await files((fs) => fs.makeTempDirectory());

    const control: App["control"] = {
      accepting: true,
      current: undefined,
      dials: 0,
      openStreams: 0,
      streams: new Set(),
    };

    const fake = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);

        // OpenCode's own password, which only the worker's machine knows
        if (
          request.headers.get("authorization") !==
          `Basic ${btoa("opencode:secret")}`
        )
          return new Response("no", { status: 401 });

        if (url.pathname === "/api/session")
          return Response.json([{ id: "ses_1" }]);

        if (url.pathname === "/api/session/ses_1/message")
          return Response.json([{ id: "msg_1", text: "hello" }]);

        if (url.pathname === "/api/session/ses_1/prompt")
          return Response.json({
            echo: await request.text(),
            type: request.headers.get("content-type"),
          });

        if (url.pathname === "/api/event") {
          let mine: ReadableStreamDefaultController<Uint8Array> | undefined;

          return new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                mine = controller;
                control.streams.add(controller);
                control.openStreams += 1;
                controller.enqueue(encoder.encode(": open\n\n"));
              },
              cancel: () => {
                if (mine !== undefined) control.streams.delete(mine);

                control.openStreams -= 1;
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }

        return new Response("missing", { status: 404 });
      },
    });

    await files((fs) =>
      fs.makeDirectory(join(dir, "opencode"), { recursive: true }).pipe(
        Effect.andThen(
          fs.writeFileString(
            join(dir, "opencode", "service.json"),
            JSON.stringify({
              url: `http://127.0.0.1:${fake.port}`,
              password: "secret",
            }),
          ),
        ),
      ),
    );

    const runtime = ManagedRuntime.make(
      OpenCodes.layer.pipe(Layer.provide(BunServices.layer)),
    );

    const opencodes = await runtime.runPromise(OpenCodes.use(Effect.succeed));

    // The worker's dial: refused while the server isn't accepting, else
    // joined to the server's end of a new in-memory socket
    const constructor = Layer.succeed(Socket.WebSocketConstructor)((
      _url,
      options,
    ) => {
      const authorised = Option.exists(
        decodeDial(options),
        ({ headers }) => headers.authorization === "Bearer tok",
      );

      const client = new FakeWs();

      if (!control.accepting || !authorised) {
        client.readyState = 0;
        queueMicrotask(() => {
          client.emit("error", {});
          client.readyState = 3;
          client.emit("close", { code: 1006 });
        });

        return client;
      }

      const server = new FakeWs();

      client.peer = server;
      server.peer = client;
      control.current = server;
      control.dials += 1;

      runtime.runFork(
        Effect.flatMap(
          Socket.fromWebSocket(Effect.succeed(server), {
            disableReconnects: true,
          }),
          (socket) => opencodes.attach("desk", socket),
        ),
      );

      return client;
    });

    const worker = Effect.runFork(
      Relay.maintain({
        server: "http://upkeep.test",
        token: Redacted.make("tok"),
        initial: "10 millis",
        longest: "40 millis",
        // The machine's own workers, answering with what they were asked
        workers: (op, body) =>
          Effect.succeed(JSON.stringify({ ok: { op, body } })),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            constructor,
            FetchHttpClient.layer,
            BunServices.layer,
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({ HOME: dir, XDG_STATE_HOME: dir }),
            ),
          ),
        ),
      ),
    );

    const app: App = { runtime, worker, fake, dir, control };

    await until(() => isOnline(app));

    return app;
  },
  act: async (app, a): Promise<Reply> => {
    const started = performance.now();

    const finish = async (exit: Exit.Exit<string, unknown>) => ({
      ok: Exit.isSuccess(exit),
      body: Exit.isSuccess(exit) ? exit.value : failure(exit),
      ms: performance.now() - started,
      online: await isOnline(app),
    });

    const client = OpenCodes.use((opencodes) => opencodes.client("desk"));

    switch (a.op) {
      case "get":
        return finish(
          await app.runtime.runPromiseExit(
            client.pipe(
              Effect.flatMap((each) => each.get(a.path)),
              Effect.flatMap((response) => response.text),
            ),
          ),
        );

      case "post":
        return finish(
          await app.runtime.runPromiseExit(
            client.pipe(
              Effect.flatMap((each) =>
                each.execute(
                  HttpClientRequest.post("/api/session/ses_1/prompt").pipe(
                    HttpClientRequest.bodyText(a.text, "application/json"),
                  ),
                ),
              ),
              Effect.flatMap((response) => response.text),
            ),
          ),
        );

      case "workers": {
        const answer = await app.runtime.runPromise(
          Machines.call(
            "desk",
            "get",
            JSON.stringify({ session: a.session }),
          ).pipe(
            Effect.map((called) => ({ ok: true, body: called.body })),
            Effect.catchTag("MachineUnavailable", (error) =>
              Effect.succeed({
                ok: false,
                body: `${error.offline ? "offline" : "failed"}: ${error.message}`,
              }),
            ),
          ),
        );

        return {
          ...answer,
          ms: performance.now() - started,
          online: await isOnline(app),
        };
      }

      case "stream": {
        const received: Array<string> = [];
        const stop = new AbortController();
        let ended = false;

        const done = app.runtime
          .runPromiseExit(
            client.pipe(
              Effect.flatMap((each) => each.get("/api/event")),
              Effect.flatMap((response) =>
                response.stream.pipe(
                  Stream.decodeText(),
                  Stream.runForEach((text) =>
                    Effect.sync(() => received.push(text)),
                  ),
                ),
              ),
              Effect.scoped,
              Effect.as("streamed"),
            ),
            { signal: stop.signal },
          )
          .then((exit) => {
            ended = true;

            return exit;
          });

        const attached = await until(
          () => ended || app.control.openStreams === 1,
        );

        let seen = 0;

        if (attached && !ended) {
          // Each event has to arrive before the next is sent
          for (let n = 1; n <= a.events; n += 1) {
            for (const controller of app.control.streams)
              controller.enqueue(encoder.encode(`data: {"n":${n}}\n\n`));

            const arrived = await until(
              () => received.join("").includes(`{"n":${n}}`),
              1000,
            );

            if (!arrived) break;

            seen = n;
          }
        }

        const dropped = ended;

        stop.abort();

        const exit = await done;

        const closed = await until(() => app.control.openStreams === 0, 2000);

        return {
          ok: !dropped && seen === a.events && closed,
          body: dropped
            ? failure(exit)
            : `${seen}/${a.events}${closed ? "" : " open"}`,
          ms: performance.now() - started,
          online: await isOnline(app),
        };
      }

      case "drop": {
        const before = app.control.dials;

        app.control.current?.close(1006);

        // A dropped channel is dialled again by the worker, unless refused
        await until(async () =>
          app.control.accepting
            ? app.control.dials > before && (await isOnline(app))
            : !(await isOnline(app)),
        );

        return finish(Exit.succeed("dropped"));
      }

      case "accept": {
        const was = app.control.accepting;

        app.control.accepting = a.accepting;

        if (a.accepting && !was) await until(() => isOnline(app));

        return finish(Exit.succeed("set"));
      }
    }
  },
  observe: async (app) => ({
    online: await isOnline(app),
    openStreams: app.control.openStreams,
  }),
  close: async (app) => {
    await Effect.runPromise(
      Effect.sync(() => app.control.current?.close(1000)),
    );
    await Effect.runPromise(Fiber.interrupt(app.worker));
    await app.fake.stop(true);
    await app.runtime.dispose();
    await Effect.runPromise(
      FileSystem.FileSystem.use((fs) =>
        fs.remove(app.dir, { recursive: true, force: true }),
      ).pipe(Effect.provide(BunServices.layer)),
    );
  },
});

export default test<Act, State, { channel: typeof channelHost }>({
  id: "machine-channel",
  maxSteps: 16,
  hosts: { channel: channelHost },
  state: () => ({ accepting: true, linkUp: true }),
  choices(w): Choice<Act>[] {
    return [
      choice<Act>({ op: "get", path: "/api/session" }, 3),
      choice<Act>({ op: "get", path: "/api/session/ses_1/message" }, 2),
      choice<Act>(
        { op: "post", text: `{"text":"héllo ${w.state.linkUp}"}` },
        2,
      ),
      choice<Act>({ op: "workers", session: "ses_worker" }, 2),
      choice<Act>({ op: "stream", events: 3 }, 2),
      choice<Act>({ op: "drop" }, 2),
      choice<Act>({ op: "accept", accepting: !w.state.accepting }, 2),
    ];
  },
  act(w, a) {
    if (a.op === "drop" && w.state.linkUp) w.state.linkUp = w.state.accepting;

    if (a.op === "accept") {
      if (a.accepting && !w.state.accepting) w.state.linkUp = true;

      w.state.accepting = a.accepting;
    }

    w.hosts.channel.send(a);
  },
  reply(w, sent, raw) {
    const action = sent.action;
    const decoded = decodeReply(raw);

    assert(Option.isSome(decoded), "reply-shape", "the host replied oddly");

    if (Option.isNone(decoded)) return;

    const reply = decoded.value;

    if (action.op === "drop" || action.op === "accept") return;

    if (!w.state.linkUp) {
      assert(!reply.ok, "offline-fails", "a request got through while offline");

      if (action.op === "workers")
        assert(
          reply.body.startsWith("offline:"),
          "workers-offline-is-unreachable",
          `a worker call to an offline machine didn't fail as offline: ${reply.body}`,
        );
      assert(
        reply.body.includes("desk"),
        "offline-names-machine",
        `the failure doesn't name the machine: ${reply.body}`,
      );
      assert(
        reply.ms < 250,
        "offline-fails-fast",
        `an offline request took ${reply.ms}ms`,
      );

      return;
    }

    assert(
      reply.ok,
      "online-answers",
      `a request failed while online: ${reply.body}`,
    );

    if (action.op === "get")
      assert(
        reply.body.includes(
          action.path.endsWith("message") ? "hello" : "ses_1",
        ),
        "get-relayed",
        `unexpected body ${reply.body}`,
      );

    if (action.op === "workers")
      expect(reply.body, "workers-call-relayed").toEqual(
        JSON.stringify({
          ok: { op: "get", body: JSON.stringify({ session: action.session }) },
        }),
      );

    if (action.op === "post")
      assert(
        reply.body.includes(action.text.replaceAll('"', '\\"')) &&
          reply.body.includes("application/json"),
        "body-relayed",
        `the request body didn't arrive as sent: ${reply.body}`,
      );
  },
  check(w) {
    const snap = w.snapshots.channel;

    expect(snap.online, "online-matches-link").toEqual(w.state.linkUp);
    expect(snap.openStreams, "streams-end-at-opencode").toEqual(0);
  },
});
