/**
 * The chat with the general agent, the dashboard's main view. The agent is an
 * OpenCode session whose agent is `coordinator`, on OpenCode's background
 * service on the server's machine, found from the service's registration
 * file. The session is the one `$UPKEEP_COORDINATOR_SESSION` names, else the
 * most recently updated unarchived top-level one with that agent; with none,
 * the first message starts one in the home directory. Messages are sent as
 * prompts, and the service's event stream is followed for that session, so
 * replies show as they arrive.
 */
import { Api } from "@upkeep/api";
import {
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Result,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { Sse } from "effect/encoding";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

/** The agent the general agent's session runs. */
const agent = "coordinator";

/** How many chat messages the chat shows. */
const shown = 100;

/** How many of the agent's own messages are read, each a step of a turn. */
const assistantPage = 200;

/** How many of the person's messages are read. */
const userPage = 60;

/** How many pages of sessions are looked through for the agent's. */
const sessionPages = 5;

/** OpenCode's registration of its background service. */
const Registration = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String,
    password: Schema.optionalKey(Schema.String),
  }),
);

const SessionInfo = Schema.Struct({
  id: Schema.String,
  parentID: Schema.optionalKey(Schema.NullOr(Schema.String)),
  agent: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  time: Schema.optionalKey(
    Schema.Struct({ updated: Schema.optionalKey(Schema.Number) }),
  ),
});

interface SessionInfo extends Schema.Schema.Type<typeof SessionInfo> {}

const SessionPage = Schema.Struct({
  data: Schema.Array(SessionInfo),
  cursor: Schema.optionalKey(
    Schema.Struct({ next: Schema.optionalKey(Schema.String) }),
  ),
});

const OneSession = Schema.Struct({ data: SessionInfo });

const Active = Schema.Struct({
  data: Schema.Record(Schema.String, Schema.Unknown),
});

/** A page of messages, each read on its own so an unknown kind is skipped. */
const MessagePage = Schema.Struct({ data: Schema.Array(Schema.Unknown) });

const Time = Schema.Struct({ created: Schema.Number });

const UserMessage = Schema.Struct({
  type: Schema.Literal("user"),
  id: Schema.String,
  text: Schema.String,
  time: Time,
});

const AssistantMessage = Schema.Struct({
  type: Schema.Literal("assistant"),
  id: Schema.String,
  time: Time,
  content: Schema.Array(Schema.Unknown),
});

const Message = Schema.Union([UserMessage, AssistantMessage]);

type Message = Schema.Schema.Type<typeof Message>;

const decodeMessage = Schema.decodeUnknownOption(Message);

/** A reply's part, of the kinds the chat shows. */
const Part = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("tool"),
    name: Schema.String,
    state: Schema.optionalKey(
      Schema.Struct({
        metadata: Schema.optionalKey(
          Schema.Struct({
            toolCalls: Schema.optionalKey(
              Schema.Array(Schema.Struct({ tool: Schema.String })),
            ),
          }),
        ),
      }),
    ),
  }),
]);

const decodePart = Schema.decodeUnknownOption(Part);

const SessionRef = Schema.Struct({ sessionID: Schema.String });

const MessageRef = Schema.Struct({
  sessionID: Schema.String,
  assistantMessageID: Schema.String,
});

/** The service's events the chat follows, by the `types` it asks for. */
const Incoming = Schema.Union([
  Schema.Struct({ type: Schema.Literal("server.connected") }),
  Schema.Struct({
    type: Schema.Literal("session.text.delta"),
    data: Schema.Struct({
      ...MessageRef.fields,
      ordinal: Schema.Number,
      delta: Schema.String,
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("session.text.ended"),
    data: Schema.Struct({ ...MessageRef.fields, ordinal: Schema.Number }),
  }),
  Schema.Struct({
    type: Schema.Literal("session.tool.input.started"),
    data: Schema.Struct({ ...MessageRef.fields, name: Schema.String }),
  }),
  Schema.Struct({
    type: Schema.Literals([
      "session.execution.started",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.inbox.delivered",
    ]),
    data: SessionRef,
  }),
]);

type Incoming = Schema.Schema.Type<typeof Incoming>;

const decodeIncoming = Schema.decodeUnknownOption(
  Schema.fromJsonString(Incoming),
);

const followed: ReadonlyArray<string> = [
  "session.text.delta",
  "session.text.ended",
  "session.tool.input.started",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.inbox.delivered",
];

/** The tools a tool part used: an `execute`'s own calls, or its name. */
const toolNames = (
  part: Extract<Schema.Schema.Type<typeof Part>, { readonly type: "tool" }>,
) => {
  const calls = part.state?.metadata?.toolCalls ?? [];

  return calls.length === 0 ? [part.name] : calls.map((call) => call.tool);
};

/** A run of tool uses as one short line, such as `*Used tasks, shell ×2*`. */
const toolLine = (names: ReadonlyArray<string>) => {
  const counts = new Map<string, number>();

  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);

  return `*Used ${[...counts]
    .map(([name, count]) => (count === 1 ? name : `${name} ×${count}`))
    .join(", ")}*`;
};

/** A turn of the agent's as it's built: its text parts and runs of tools. */
type Piece =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "tools"; readonly names: Array<string> };

interface Turn {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly time: number;
  readonly pieces: Array<Piece>;
}

/**
 * The chat's messages from the session's, oldest first: each of the
 * person's, and each turn of the agent's steps joined into one, its text
 * parts with its tools as short lines between them.
 */
export const chatMessages = (
  messages: ReadonlyArray<Message>,
): ReadonlyArray<Api.ChatMessage> => {
  const turns: Array<Turn> = [];

  for (const message of messages.toSorted(
    (a, b) => a.time.created - b.time.created,
  )) {
    if (message.type === "user") {
      turns.push({
        id: message.id,
        role: "user",
        time: message.time.created,
        pieces: [{ kind: "text", text: message.text }],
      });

      continue;
    }

    const last = turns.at(-1);

    const turn =
      last?.role === "assistant"
        ? last
        : {
            id: message.id,
            role: "assistant" as const,
            time: message.time.created,
            pieces: [],
          };

    if (turn !== last) turns.push(turn);

    for (const raw of message.content) {
      const part = decodePart(raw);

      if (Option.isNone(part)) continue;

      if (part.value.type === "text") {
        if (part.value.text.trim() !== "")
          turn.pieces.push({ kind: "text", text: part.value.text });

        continue;
      }

      const previous = turn.pieces.at(-1);

      if (previous?.kind === "tools")
        previous.names.push(...toolNames(part.value));
      else turn.pieces.push({ kind: "tools", names: toolNames(part.value) });
    }
  }

  return turns
    .filter((turn) => turn.pieces.length > 0)
    .slice(-shown)
    .map((turn) => ({
      id: turn.id,
      role: turn.role,
      time: turn.time,
      text: turn.pieces
        .map((piece) =>
          piece.kind === "text" ? piece.text : toolLine(piece.names),
        )
        .join("\n\n"),
    }));
};

/** What one of the service's events means for the chat, if anything. */
const frameOf = (
  event: Incoming,
  session: Option.Option<string>,
): Option.Option<Api.ChatEvent> => {
  if (event.type === "server.connected")
    return Option.some(Api.ChatChanged.make({}));

  if (Option.isNone(session) || event.data.sessionID !== session.value)
    return Option.none();

  switch (event.type) {
    case "session.text.delta":
      return Option.some(
        Api.ChatDelta.make({
          message: event.data.assistantMessageID,
          part: event.data.ordinal,
          text: event.data.delta,
        }),
      );
    case "session.text.ended":
      return Option.some(
        Api.ChatEnded.make({
          message: event.data.assistantMessageID,
          part: event.data.ordinal,
        }),
      );
    case "session.tool.input.started":
      return Option.some(Api.ChatTool.make({ name: event.data.name }));
    case "session.execution.started":
      return Option.some(Api.ChatWorking.make({ working: true }));
    case "session.inbox.delivered":
      return Option.some(Api.ChatChanged.make({}));
    default:
      return Option.some(Api.ChatWorking.make({ working: false }));
  }
};

/** A request body sent to the service: a session to start, a prompt, or none. */
type RequestBody = Readonly<
  Record<string, string | Readonly<Record<string, string>>>
>;

/** A failure to reach the service, as the chat says it. */
const unreachable = (what: string) => (cause: { readonly message: string }) =>
  new Api.ChatUnavailable({ message: `${what}: ${cause.message}` });

export class Chat extends Context.Service<
  Chat,
  {
    /** The session, whether it's working, and its latest messages. */
    readonly get: Effect.Effect<Api.Chat, Api.ChatUnavailable>;
    /** Send the agent a message, starting its session when there's none. */
    readonly send: (text: string) => Effect.Effect<void, Api.ChatUnavailable>;
    /** Stop what the agent is doing. */
    readonly stop: Effect.Effect<void, Api.ChatUnavailable>;
    /**
     * What happens in the session, until it's interrupted. It reconnects
     * by itself, so it never fails.
     */
    readonly events: Stream.Stream<Api.ChatEvent>;
  }
>()("@upkeep/server/Chat") {
  static readonly layer = Layer.effect(
    Chat,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const http = yield* HttpClient.HttpClient;
      const home = yield* Config.String("HOME").pipe(Config.withDefault(""));

      const stateHome = yield* Config.String("XDG_STATE_HOME").pipe(
        Config.withDefault(path.join(home, ".local", "state")),
      );

      const named = yield* Config.option(
        Config.String("UPKEEP_COORDINATOR_SESSION"),
      );

      const registrationFile = path.join(stateHome, "opencode", "service.json");

      /** The session last found, which the event stream follows. */
      const current = yield* Ref.make(Option.none<string>());

      /**
       * A client for the service as it's registered now, read each time as it
       * moves to another port when it restarts. One listening on every
       * address is called on this machine's own.
       */
      const service = Effect.gen(function* () {
        if (
          !(yield* fs
            .exists(registrationFile)
            .pipe(Effect.orElseSucceed(() => false)))
        )
          return yield* new Api.ChatUnavailable({
            message: "OpenCode's service isn't running here",
          });

        const registration = yield* fs
          .readFileString(registrationFile)
          .pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Registration)),
            Effect.mapError(
              unreachable("OpenCode's service registration can't be read"),
            ),
          );

        const url = new URL(registration.url);

        if (url.hostname === "0.0.0.0" || url.hostname === "[::]")
          url.hostname = "127.0.0.1";

        const base = url.href.replace(/\/$/, "");
        const { password } = registration;

        return http.pipe(
          HttpClient.mapRequest((request) => {
            const based = HttpClientRequest.prependUrl(request, base);

            return password === undefined
              ? based
              : HttpClientRequest.basicAuth(based, "opencode", password);
          }),
          HttpClient.filterStatusOk,
        );
      });

      const getJson = <S extends Schema.Constraint>(
        client: HttpClient.HttpClient,
        schema: S,
        url: string,
        params: ReadonlyArray<readonly [string, string]> = [],
      ) =>
        client
          .get(url, { urlParams: params })
          .pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
            Effect.mapError(unreachable("OpenCode's service didn't answer")),
          );

      const postJson = <S extends Schema.Constraint>(
        client: HttpClient.HttpClient,
        schema: S,
        url: string,
        body: RequestBody,
      ) =>
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.bodyJsonUnsafe(body),
          client.execute,
          Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
          Effect.mapError(unreachable("OpenCode's service didn't answer")),
        );

      /** The newest top-level session with the agent, looked for page by page. */
      const newest = Effect.fnUntraced(function* (
        client: HttpClient.HttpClient,
      ) {
        let cursor: string | undefined;

        for (let page = 0; page < sessionPages; page++) {
          const found: Schema.Schema.Type<typeof SessionPage> = yield* getJson(
            client,
            SessionPage,
            "/api/session",
            cursor === undefined
              ? [
                  ["limit", "100"],
                  ["order", "desc"],
                  ["archived", "false"],
                  ["parentID", "null"],
                ]
              : [["cursor", cursor]],
          );

          const ours = found.data
            .filter(
              (session) =>
                session.agent === agent &&
                (session.parentID === undefined || session.parentID === null),
            )
            .toSorted(
              (a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0),
            )[0];

          if (ours !== undefined) return Option.some(ours);

          cursor = found.cursor?.next;

          if (cursor === undefined || found.data.length === 0) break;
        }

        return Option.none<SessionInfo>();
      });

      /** The agent's session, the named one or the newest, as it is now. */
      const session = Effect.fnUntraced(function* (
        client: HttpClient.HttpClient,
      ) {
        const found = Option.isSome(named)
          ? Option.some(
              (yield* getJson(
                client,
                OneSession,
                `/api/session/${encodeURIComponent(named.value)}`,
              )).data,
            )
          : yield* newest(client);

        yield* Ref.set(
          current,
          Option.map(found, (each) => each.id),
        );

        return found;
      });

      const messages = Effect.fnUntraced(function* (
        client: HttpClient.HttpClient,
        id: string,
      ) {
        const url = `/api/session/${encodeURIComponent(id)}/message`;

        const page = (type: "user" | "assistant", limit: number) =>
          getJson(client, MessagePage, url, [
            ["limit", String(limit)],
            ["order", "desc"],
            ["type", type],
          ]).pipe(
            Effect.map(({ data }) => ({
              full: data.length >= limit,
              messages: data.flatMap((raw) =>
                Option.toArray(decodeMessage(raw)),
              ),
            })),
          );

        const [users, replies] = yield* Effect.all(
          [page("user", userPage), page("assistant", assistantPage)],
          { concurrency: 2 },
        );

        // Where a page ran out, older messages of the other kind would show
        // without what came between, so the chat starts where both have it
        const oldest = (each: typeof users) =>
          each.full
            ? Math.min(...each.messages.map((message) => message.time.created))
            : 0;

        const from = Math.max(oldest(users), oldest(replies));

        return chatMessages(
          [...users.messages, ...replies.messages].filter(
            (message) => message.time.created >= from,
          ),
        );
      });

      const get = Effect.gen(function* () {
        const client = yield* service;
        const found = yield* session(client);

        if (Option.isNone(found))
          return { session: null, working: false, messages: [] };

        const { id, title } = found.value;

        const [active, latest] = yield* Effect.all(
          [
            getJson(client, Active, "/api/session/active"),
            messages(client, id),
          ],
          { concurrency: 2 },
        );

        return {
          session: { id, title: title ?? "General agent" },
          working: Object.hasOwn(active.data, id),
          messages: latest,
        };
      }).pipe(Effect.withSpan("Chat.get"));

      const send = Effect.fn("Chat.send")(function* (text: string) {
        const client = yield* service;
        const found = yield* session(client);

        const id = Option.isSome(found)
          ? found.value.id
          : (yield* postJson(client, OneSession, "/api/session", {
              title: "General agent",
              agent,
              ...(home !== "" && { location: { directory: home } }),
            })).data.id;

        yield* Ref.set(current, Option.some(id));

        yield* postJson(
          client,
          Schema.Unknown,
          `/api/session/${encodeURIComponent(id)}/prompt`,
          { text },
        );
      });

      const stop = Effect.gen(function* () {
        const client = yield* service;
        const found = yield* session(client);

        if (Option.isNone(found)) return;

        yield* postJson(
          client,
          Schema.Unknown,
          `/api/session/${encodeURIComponent(found.value.id)}/interrupt`,
          {},
        );
      }).pipe(Effect.withSpan("Chat.stop"));

      /** One connection to the service's events, ending when it drops. */
      const connection = Stream.unwrap(
        Effect.gen(function* () {
          const client = yield* service;

          if (Option.isNone(yield* Ref.get(current))) yield* session(client);

          const response = yield* client
            .get("/api/event", {
              urlParams: followed.map((type) => ["types", type] as const),
            })
            .pipe(Effect.mapError(unreachable("OpenCode's events stopped")));

          return response.stream.pipe(
            Stream.decodeText(),
            Stream.pipeThroughChannel(Sse.decode()),
            Stream.filterMapEffect((event) =>
              Ref.get(current).pipe(
                Effect.map((session) =>
                  Option.match(
                    Option.flatMap(decodeIncoming(event.data), (incoming) =>
                      frameOf(incoming, session),
                    ),
                    {
                      onNone: () => Result.failVoid,
                      onSome: Result.succeed,
                    },
                  ),
                ),
              ),
            ),
          );
        }),
      ).pipe(
        Stream.catchCause((cause) =>
          Stream.fromEffect(
            Effect.logDebug("The chat's events from OpenCode stopped", cause),
          ).pipe(Stream.drain),
        ),
      );

      const events = connection.pipe(
        Stream.concat(
          Stream.fromEffect(Effect.sleep("3 seconds")).pipe(Stream.drain),
        ),
        Stream.repeat(Schedule.forever),
      );

      return Chat.of({ get, send, stop, events });
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}
