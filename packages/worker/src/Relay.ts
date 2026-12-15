/**
 * The worker's end of the channel to the server: it answers the server's
 * OpenCode requests from this machine's own OpenCode, reading its
 * registration for each, so the password never leaves the machine and nothing
 * here listens on the network. Requests under `Channel.panesPrefix` are
 * answered from this machine's local Herdr instead, so Claude Code, Pi and
 * Codex panes on this machine can be listed, read and typed into, and those
 * under `Channel.workersPrefix` from this machine's own `Workers`, so a
 * coordinator on another machine can start and follow headless workers here,
 * in worktrees of this machine's checkouts. An answer's
 * head goes first, then its body in chunks as they arrive, so an event stream
 * is relayed as it happens. The channel reconnects with backoff, since the
 * server restarts for upgrades.
 */
import {
  type Agent,
  HerdrSdk,
  herdrSdkLayerFromOptions,
  type IHerdrSdk,
} from "@timmo001/effect-herdr";
import { Channel } from "@upkeep/api";
import {
  Cause,
  Duration,
  Effect,
  Fiber,
  Option,
  Redacted,
  Ref,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { HttpClientRequest } from "effect/http";
import { Socket } from "effect/socket";

const herdrLayer = herdrSdkLayerFromOptions({
  requestTimeout: Duration.seconds(5),
});

const isPaneKind = Schema.is(Channel.PaneAgentKind);

const decodePanePrompt = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Channel.PanePrompt),
);

const toPaneAgent = (agent: Agent): Channel.PaneAgent | null => {
  const kind = Option.getOrNull(agent.agent);

  if (!isPaneKind(kind)) return null;

  return {
    pane: agent.paneId,
    name: Option.getOrNull(agent.name),
    kind,
    directory: Option.getOrNull(agent.cwd),
    title:
      Option.getOrNull(agent.title) ??
      Option.getOrNull(agent.terminalTitleStripped),
    state: agent.status,
  };
};

const squeezeLines = (text: string, lines: number) =>
  text
    .split("\n")
    .filter(
      (line, index, all) => line.trim() !== "" || all[index - 1]?.trim() !== "",
    )
    .slice(-lines)
    .join("\n")
    .trim();

const useHerdr = <A>(
  use: (
    herdr: IHerdrSdk,
  ) => Effect.Effect<A, { readonly _tag: string; readonly message: string }>,
) => HerdrSdk.use(use).pipe(Effect.provide(herdrLayer));

type PaneJsonBody =
  | ReadonlyArray<Channel.PaneAgent>
  | Channel.PaneRead
  | { readonly error: string };

const sendJson = (
  id: string,
  status: number,
  body: PaneJsonBody,
  send: (frame: Channel.FromWorker) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    yield* send(
      Channel.FromWorker.cases.Head.make({
        id,
        status,
        headers: { "content-type": "application/json" },
      }),
    );
    yield* send(
      Channel.FromWorker.cases.Chunk.make({
        id,
        data: JSON.stringify(body),
      }),
    );
    yield* send(Channel.FromWorker.cases.End.make({ id }));
  });

/** Answer a `/_upkeep/panes*` request from this machine's local Herdr. */
const answerPane = Effect.fnUntraced(function* (
  request: Channel.Request,
  send: (frame: Channel.FromWorker) => Effect.Effect<void>,
) {
  const url = new URL(request.path, "http://relay.invalid");
  const rest = url.pathname.slice(Channel.panesPrefix.length);

  if (request.method === "GET" && (rest === "" || rest === "/")) {
    const agents = yield* useHerdr((herdr) => herdr.agents.list()).pipe(
      Effect.map((list) =>
        list.map(toPaneAgent).filter((each) => each !== null),
      ),
      Effect.orElseSucceed((): ReadonlyArray<Channel.PaneAgent> => []),
    );

    return yield* sendJson(request.id, 200, agents, send);
  }

  const readMatch = /^\/([^/]+)\/read$/.exec(rest);

  if (request.method === "GET" && readMatch !== null) {
    const pane = decodeURIComponent(readMatch[1] ?? "");
    const rawLines = Number(url.searchParams.get("lines") ?? "120");

    const lines = Number.isFinite(rawLines)
      ? Math.max(10, Math.min(400, Math.trunc(rawLines)))
      : 120;

    const [agent, read] = yield* Effect.all(
      [
        useHerdr((herdr) => herdr.agents.get({ paneId: pane })).pipe(
          Effect.map(toPaneAgent),
          Effect.orElseSucceed(() => null),
        ),
        useHerdr((herdr) =>
          herdr.agents.read(
            { paneId: pane },
            { source: "recent", lines: Math.min(lines * 4, 1000) },
          ),
        ).pipe(Effect.map((each) => squeezeLines(each.text, lines))),
      ],
      { concurrency: 2 },
    );

    const payload: Channel.PaneRead = { agent, text: read };

    return yield* sendJson(request.id, 200, payload, send);
  }

  const promptMatch = /^\/([^/]+)\/prompt$/.exec(rest);

  if (request.method === "POST" && promptMatch !== null) {
    const pane = decodeURIComponent(promptMatch[1] ?? "");
    const decoded = yield* decodePanePrompt(request.body ?? "{}");

    yield* useHerdr((herdr) =>
      herdr.agents.prompt({ paneId: pane }, { text: decoded.text }),
    );

    yield* send(
      Channel.FromWorker.cases.Head.make({
        id: request.id,
        status: 204,
        headers: {},
      }),
    );

    return yield* send(Channel.FromWorker.cases.End.make({ id: request.id }));
  }

  return yield* sendJson(request.id, 404, { error: "Not found" }, send);
});

/**
 * Answers a coordinator's call to this machine's headless workers: the
 * operation, from the path after `Channel.workersPrefix`, and its JSON body,
 * answered with JSON. It never fails: a call that can't be done answers why.
 */
export type WorkersAnswer = (op: string, body: string) => Effect.Effect<string>;

/** Answer a `/_upkeep/workers/<op>` request from this machine's own workers. */
const answerWorkers = Effect.fnUntraced(function* (
  request: Channel.Request,
  send: (frame: Channel.FromWorker) => Effect.Effect<void>,
  workers: WorkersAnswer | undefined,
) {
  const op = request.path.slice(Channel.workersPrefix.length + 1);

  if (workers === undefined || request.method !== "POST" || op === "")
    return yield* sendJson(request.id, 404, { error: "Not found" }, send);

  const json = yield* workers(op, request.body ?? "{}");

  yield* send(
    Channel.FromWorker.cases.Head.make({
      id: request.id,
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  yield* Effect.forEach(
    slices(json),
    (data) =>
      send(Channel.FromWorker.cases.Chunk.make({ id: request.id, data })),
    { discard: true },
  );
  yield* send(Channel.FromWorker.cases.End.make({ id: request.id }));
});

/**
 * The longest a chunk is, well under the 16 MB a frame to the server can be,
 * past which it closes the whole channel: a moving checkout's pack can be
 * bigger.
 */
const sliceLength = 1024 * 1024;

/**
 * `text` in pieces of at most `length` UTF-16 units (at least 2), never
 * splitting a surrogate pair, so each piece encodes as it was.
 */
export const slicesOf = (
  text: string,
  length: number,
): ReadonlyArray<string> => {
  const pieces: Array<string> = [];
  let start = 0;

  while (start < text.length) {
    let end = Math.min(start + length, text.length);
    const last = text.charCodeAt(end - 1);

    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;

    pieces.push(text.slice(start, end));
    start = end;
  }

  return pieces.length === 0 ? [""] : pieces;
};

const slices = (text: string) => slicesOf(text, sliceLength);

/** Answer one request, sending its head, its body as chunks, then its end. */
const answer = Effect.fnUntraced(function* (
  request: Channel.Request,
  send: (frame: Channel.FromWorker) => Effect.Effect<void>,
  workers: WorkersAnswer | undefined,
) {
  if (request.path.startsWith(Channel.panesPrefix))
    return yield* answerPane(request, send);

  if (request.path.startsWith(`${Channel.workersPrefix}/`))
    return yield* answerWorkers(request, send, workers);

  const client = yield* Channel.localOpenCode;

  const base = HttpClientRequest.make(request.method)(request.path).pipe(
    HttpClientRequest.setHeaders(request.headers),
  );

  const outgoing =
    request.body === null
      ? base
      : HttpClientRequest.bodyText(
          base,
          request.body,
          request.headers["content-type"] ?? "application/json",
        );

  const response = yield* client.execute(outgoing);

  yield* send(
    Channel.FromWorker.cases.Head.make({
      id: request.id,
      status: response.status,
      headers: { ...response.headers },
    }),
  );

  yield* response.stream.pipe(
    Stream.decodeText(),
    Stream.runForEach((data) =>
      send(Channel.FromWorker.cases.Chunk.make({ id: request.id, data })),
    ),
  );

  yield* send(Channel.FromWorker.cases.End.make({ id: request.id }));
});

/**
 * Serve the server's requests over `socket` until it ends. Each request runs
 * on its own fiber, so a long event stream doesn't hold up the rest, and a
 * `Cancel` stops it. `onOpen` runs once the channel is up. `workers` answers
 * calls to this machine's headless workers; without it they're not found.
 */
export const serve = Effect.fn("Relay.serve")(function* (
  socket: Socket.Socket,
  onOpen: Effect.Effect<void> = Effect.void,
  workers?: WorkersAnswer,
) {
  const pull = yield* Socket.readerString(socket);
  const writer = yield* socket.writer;
  const lock = yield* Semaphore.make(1);
  const running = new Map<string, Fiber.Fiber<void>>();

  const send = (frame: Channel.FromWorker) =>
    Channel.encodeFromWorker(frame).pipe(
      Effect.flatMap((text) => lock.withPermits(1)(writer.write(text))),
      Effect.orDie,
    );

  yield* onOpen;

  const handle = (request: Channel.Request) =>
    answer(request, send, workers).pipe(
      Effect.scoped,
      Effect.catchCause((cause) =>
        send(
          Channel.FromWorker.cases.Failed.make({
            id: request.id,
            message: Cause.pretty(cause),
          }),
        ),
      ),
      Effect.ensuring(Effect.sync(() => running.delete(request.id))),
    );

  yield* pull.pipe(
    Effect.flatMap((messages) =>
      Effect.forEach(
        messages,
        (message) =>
          Channel.decodeToWorker(message).pipe(
            Effect.flatMap((frame) =>
              Channel.ToWorker.match(frame, {
                Request: (request) =>
                  Effect.forkDetach(handle(request)).pipe(
                    Effect.tap((fiber) =>
                      Effect.sync(() => running.set(request.id, fiber)),
                    ),
                  ),
                Cancel: ({ id }) =>
                  Effect.suspend(() => {
                    const fiber = running.get(id);

                    return fiber === undefined
                      ? Effect.void
                      : Fiber.interrupt(fiber);
                  }),
              }),
            ),
            Effect.catchTag("SchemaError", (error) =>
              Effect.logWarning(
                `Ignored a frame from the server: ${error.message}`,
              ),
            ),
          ),
        { discard: true },
      ),
    ),
    Effect.forever,
    Effect.ensuring(
      Effect.suspend(() => Fiber.interruptAll([...running.values()])),
    ),
  );
});

/**
 * Keep a channel to `server` open for the life of the worker, authenticating
 * with `token`. After one that opened, it reconnects after `initial` (two
 * seconds); while it can't open, it waits twice as long each time, up to
 * `longest` (a minute). Nothing here fails, and a server too old
 * to have the channel is simply retried.
 */
export const maintain = (options: {
  readonly server: string;
  readonly token: Redacted.Redacted;
  readonly initial?: Duration.Input;
  readonly longest?: Duration.Input;
  /** Answers calls to this machine's headless workers. */
  readonly workers?: WorkersAnswer;
}) =>
  Effect.gen(function* () {
    const url = `${options.server.replace(/\/+$/, "").replace(/^http/, "ws")}${Channel.channelPath}`;
    const initial = Duration.fromInputUnsafe(options.initial ?? "2 seconds");
    const longest = Duration.fromInputUnsafe(options.longest ?? "1 minute");
    const wait = yield* Ref.make(initial);

    return yield* Effect.gen(function* () {
      const socket = yield* Socket.makeWebSocket(url, {
        headers: {
          authorization: `Bearer ${Redacted.value(options.token)}`,
        },
        openTimeout: "10 seconds",
      });

      yield* serve(
        socket,
        Effect.andThen(
          Ref.set(wait, initial),
          Effect.logInfo("Connected to the server for its OpenCode requests"),
        ),
        options.workers,
      );
    }).pipe(
      Effect.scoped,
      Effect.catchCause((cause) =>
        Effect.logDebug("The server channel closed", cause),
      ),
      Effect.andThen(Ref.get(wait)),
      Effect.flatMap((delay) =>
        Effect.sleep(delay).pipe(
          Effect.andThen(
            Ref.update(wait, (current) =>
              Duration.min(Duration.times(current, 2), longest),
            ),
          ),
        ),
      ),
      Effect.forever,
    );
  });
