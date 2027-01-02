/**
 * A stand-in worker for the chat's and the column's browser suites. The
 * suites' page talks to the real server, whose sessions live on a machine's
 * worker, and under Tear no worker can dial in (there are no sockets), so
 * the server's `sessions.transcript`, `sessions.follow` and `sessions.say`
 * would only ever answer `NoRunner`. This registers one machine's
 * `WorkerRpcs` client, served in process, on the server's own connection
 * state, as a worker's hello would: the server then reaches it the way it
 * reaches a real one. It keeps each session's transcript, answers the
 * newest page first with a cursor, replays on `follow` what came after the
 * message it's asked to follow from, cuts long tool results when asked for
 * `brief` pages, and takes
 * what he says as a user message, and stops a session it holds when the
 * server ends one. A suite also makes the runner write: a
 * `worker.message` whose key is `write:<role>:<id>` is the runner's own
 * output, put in the transcript under that id and followed live, so the same
 * id written again is a rewrite, as OpenCode streams one.
 *
 * It reaches the server's `Connections` through the system harness: the
 * dashboard package doesn't depend on the server (the server serves the
 * dashboard).
 */
import { NotRunningHere, WorkerRpcs } from "@upkeep/api/channel";
import { MachineId, type SessionId } from "@upkeep/api/ids";
import {
  AfterNotFound,
  MessageNotFound,
  type ModelInfo,
  type ModelRef,
  type TranscriptMessage,
} from "@upkeep/api/sessions/Schema";
import { Connections, type WorkerClient } from "@upkeep/system-test/harness";
import {
  DateTime,
  Effect,
  Option,
  PubSub,
  Ref,
  Schema,
  Scope,
  Stream,
} from "effect";
import { RpcTest } from "effect/rpc";

export const machine = MachineId.make("stand-in");

/** A message a suite seeds a transcript with. */
export interface Line {
  readonly id: string;
  readonly role: TranscriptMessage["role"];
  readonly text: string;
  readonly parts?: TranscriptMessage["parts"];
  /** The sessions its tool calls started. */
  readonly children?: TranscriptMessage["children"];
  /** Whether reading it whole finds nothing, as a message since gone does. */
  readonly lost?: true;
}

/** A result longer than this is cut to its ends when a page is asked for `brief`. */
const longest = 4096;

const Result = Schema.Struct({
  type: Schema.Literal("tool"),
  state: Schema.StructWithRest(
    Schema.Struct({
      content: Schema.Tuple([
        Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
      ]),
    }),
    [Schema.Record(Schema.String, Schema.Json)],
  ),
});

const resultOf = Schema.decodeUnknownOption(Result);

/** The message with its long tool results cut to their ends, as the worker's `brief` does. */
const brief = (message: TranscriptMessage): TranscriptMessage =>
  Array.isArray(message.parts)
    ? Object.assign({}, message, {
        parts: message.parts.map((part: Schema.Json) =>
          Option.match(resultOf(part), {
            onNone: () => part,
            onSome: ({ state }) => {
              const [{ text }] = state.content;

              return text.length <= longest
                ? part
                : Object.assign({}, part, {
                    state: Object.assign({}, state, {
                      content: [
                        {
                          type: "text",
                          text: `${text.slice(0, 1024)}\n…\n${text.slice(-1024)}`,
                          size: text.length,
                        },
                      ],
                    }),
                  });
            },
          }),
        ),
      })
    : message;

const unused = () => Effect.die("not used by the chat suite");

/** What the page said through the server that wasn't the runner's own output, and the sessions it asked to stop the turn of. */
export interface Said {
  readonly session: string;
  readonly key: string;
  readonly text: string;
  readonly files: ReadonlyArray<string>;
  readonly steer: boolean;
}

const said = Ref.makeUnsafe<ReadonlyArray<Said>>([]);
const interrupted = Ref.makeUnsafe<ReadonlyArray<string>>([]);

const switched = Ref.makeUnsafe<
  ReadonlyArray<{ readonly session: string; readonly model: ModelRef }>
>([]);

/** The models the stand-in machine's OpenCode offers, as its worker ranks them: one starred, with variants, one plain. */
export const standInModels: ReadonlyArray<ModelInfo> = [
  {
    providerID: "stand-in",
    providerName: "Stand-in",
    id: "starred",
    name: "Starred model",
    variants: ["low", "high"],
    favorite: true,
    recent: false,
    preferredVariant: "high",
  },
  {
    providerID: "stand-in",
    providerName: "Stand-in",
    id: "plain",
    name: "Plain model",
    variants: [],
    favorite: false,
    recent: false,
    preferredVariant: null,
  },
];

/** Every model the page switched a session to, oldest first. */
export const switches = Ref.get(switched);

const followed = Ref.makeUnsafe<
  ReadonlyArray<{ readonly session: string; readonly live: boolean }>
>([]);

/** Every follow the page opened, oldest first, with whether it asked for replies as they are written. */
export const follows = Ref.get(followed);

/** Everything said to a session by the page, oldest first. */
export const spoken = Ref.get(said);

/** The sessions whose turn was stopped, one entry for each stop. */
export const stopped = Ref.get(interrupted);

const writing = "write:";

/** The runner's output as the key of a `worker.message` carries it: `write:<role>:<id>`. */
const written = (
  key: string,
):
  | { readonly role: TranscriptMessage["role"]; readonly id: string }
  | undefined => {
  if (!key.startsWith(writing)) return undefined;

  const [role, ...id] = key.slice(writing.length).split(":");

  return role === "assistant" || role === "user" || role === "system"
    ? { role, id: id.join(":") }
    : undefined;
};

/** Registers the stand-in machine, with these sessions' transcripts, oldest message first. */
export const connect = Effect.fnUntraced(function* (
  seeds: ReadonlyArray<readonly [SessionId, ReadonlyArray<Line>]>,
) {
  const connections = yield* Connections;
  const scope = yield* Scope.make();

  yield* Ref.set(said, []);
  yield* Ref.set(interrupted, []);
  yield* Ref.set(switched, []);
  yield* Ref.set(followed, []);
  const now = DateTime.toEpochMillis(yield* DateTime.now);

  const lost = new Set(
    seeds.flatMap(([, lines]) =>
      lines.filter((line) => line.lost === true).map((line) => line.id),
    ),
  );

  const book = yield* Ref.make<
    ReadonlyMap<SessionId, ReadonlyArray<TranscriptMessage>>
  >(
    new Map(
      seeds.map(([session, lines]) => [
        session,
        lines.map((line, index) => ({
          id: line.id,
          role: line.role,
          text: line.text,
          ...(line.parts !== undefined && { parts: line.parts }),
          ...(line.children !== undefined && { children: line.children }),
          at: DateTime.makeUnsafe(now - (lines.length - index) * 1000),
        })),
      ]),
    ),
  );

  const live = yield* PubSub.unbounded<{
    readonly session: SessionId;
    readonly message: TranscriptMessage;
  }>();

  const known = (session: SessionId) =>
    Ref.get(book).pipe(
      Effect.flatMap((all) => {
        const messages = all.get(session);

        return messages === undefined
          ? Effect.fail(new NotRunningHere({ session }))
          : Effect.succeed(messages);
      }),
    );

  const put = Effect.fnUntraced(function* (
    session: SessionId,
    message: TranscriptMessage,
  ) {
    yield* Ref.update(book, (all) => {
      const messages = all.get(session) ?? [];
      const index = messages.findIndex((each) => each.id === message.id);
      const children = messages[index]?.children;

      return new Map(all).set(
        session,
        index === -1
          ? [...messages, message]
          : messages.with(
              index,
              Object.assign(
                {},
                message,
                children === undefined ? {} : { children },
              ),
            ),
      );
    });
    yield* PubSub.publish(live, { session, message });
  });

  const handlers = WorkerRpcs.toLayer({
    "worker.describe": unused,
    "worker.nudge": unused,
    "worker.cancelRun": unused,
    "worker.followRun": () => Stream.die("not used by the chat suite"),
    "worker.startSession": unused,
    "worker.message": ({ key, session, message, files, steer }) =>
      Effect.gen(function* () {
        yield* known(session);

        const output = written(key);
        const at = yield* DateTime.now;

        if (output === undefined)
          yield* Ref.update(said, (all) => [
            ...all,
            {
              session,
              key,
              text: message,
              files: (files ?? []).map((each) => each.name),
              steer: steer === true,
            },
          ]);

        yield* put(session, {
          id: output?.id ?? (key.startsWith("msg_") ? key : `said-${key}`),
          role: output?.role ?? "user",
          text: message,
          // As the worker lists the files that came with a message
          ...(files !== undefined && {
            parts: files.map((each) => ({
              type: "file",
              id: each.id,
              name: each.name,
              mime: each.mime,
              size: `${each.bytes} B`,
            })),
          }),
          at,
        });
      }),
    "worker.transcriptMessage": ({ session, message }) =>
      known(session).pipe(
        Effect.flatMap((messages) => {
          const found = messages.find((each) => each.id === message);

          return found === undefined || lost.has(message)
            ? Effect.fail(new MessageNotFound({ session, message }))
            : Effect.succeed(found);
        }),
      ),
    "worker.transcript": ({ session, before, limit, brief: cut }) =>
      known(session).pipe(
        Effect.map((messages) => {
          const end =
            before === undefined
              ? messages.length
              : messages.findIndex((each) => each.id === before);

          const upto = end === -1 ? messages.length : end;
          const from = Math.max(0, upto - limit);
          const page = messages.slice(from, upto).toReversed();
          const oldest = page.at(-1);

          return {
            session,
            messages: cut === true ? page.map(brief) : page,
            ...(from > 0 && oldest !== undefined && { next: oldest.id }),
          };
        }),
      ),
    "worker.followSession": ({ session, after, brief: cut, live: streaming }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribed before the read, so nothing falls between the two
          const landing = yield* PubSub.subscribe(live);
          const messages = yield* known(session);

          const from =
            after === undefined
              ? messages.length
              : messages.findIndex((each) => each.id === after) + 1;

          if (after !== undefined && from === 0)
            return yield* new AfterNotFound({ session, after });

          yield* Ref.update(followed, (all) => [
            ...all,
            { session, live: streaming === true },
          ]);

          return Stream.fromIterable(messages.slice(from)).pipe(
            Stream.concat(
              Stream.fromSubscription(landing).pipe(
                Stream.filter((each) => each.session === session),
                Stream.map((each) => each.message),
              ),
            ),
            Stream.map((message) => (cut === true ? brief(message) : message)),
          );
        }),
      ),
    "worker.compact": unused,
    "worker.catalog": unused,
    "worker.command": unused,
    "worker.stopSession": () => Effect.succeed(undefined),
    "worker.stopLeft": () => Effect.succeed({}),
    "worker.interruptSession": ({ session }) =>
      known(session).pipe(
        Effect.andThen(Ref.update(interrupted, (all) => [...all, session])),
      ),
    "worker.stopScript": unused,
    "worker.renameSession": unused,
    "worker.focusSession": unused,
    "worker.models": () => Effect.succeed(standInModels),
    "worker.setSessionModel": ({ session, model }) =>
      known(session).pipe(
        Effect.andThen(
          Ref.update(switched, (all) => [...all, { session, model }]),
        ),
      ),
    "worker.checkMove": unused,
    "worker.packSession": unused,
    "worker.unpackSession": unused,
    "worker.notify": unused,
    "worker.inboxSend": unused,
    "worker.inboxWithdraw": unused,
    "worker.selfUpdate": unused,
    "worker.scanRepos": unused,
    "worker.gatherPull": unused,
  } satisfies Parameters<typeof WorkerRpcs.toLayer>[0]);

  const client: WorkerClient = yield* RpcTest.makeClient(WorkerRpcs).pipe(
    Effect.provide(handlers),
    Scope.provide(scope),
  );

  const number = yield* connections.next;

  yield* connections.ready(
    {
      number,
      machine,
      client,
      close: Effect.void,
      isOpen: () => true,
    },
    Effect.void,
  );
});

const worker = Effect.gen(function* () {
  const connections = yield* Connections;

  return yield* connections.get(machine).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.die("the stand-in worker isn't connected"),
        onSome: (connection) => Effect.succeed(connection.client),
      }),
    ),
  );
});

/** The runner writes a message: new when `id` is, a rewrite when it isn't. */
export const write = (
  session: SessionId,
  role: Exclude<TranscriptMessage["role"], "system">,
  id: string,
  text: string,
) =>
  Effect.flatMap(worker, (client) =>
    client["worker.message"]({
      key: `${writing}${role}:${id}`,
      session,
      message: text,
    }),
  );

/** What the stand-in holds for a session, oldest message first. */
export const read = (session: SessionId) =>
  Effect.flatMap(worker, (client) =>
    client["worker.transcript"]({ session, limit: 1000 }),
  ).pipe(Effect.map((page) => page.messages.toReversed()));
