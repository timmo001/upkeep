/**
 * Upkeep's way into the Plannotator Inbox, by two routes, since Plannotator
 * lets no agent answer for the person. As the general agent it runs
 * `plannotator inbox call` on the server's machine, to read threads, search
 * every project and linked machine, and send messages. As you it pairs with
 * an Inbox as a linked machine, from the link `plannotator inbox link
 * --offer` prints there, and answers through that Inbox's door
 * (`/api/inbox/device/*`) with the token it gave, which stays in the store.
 * Each connected Inbox's event stream is followed, and what it says is
 * announced on the server's own changes, so the dashboard hears of a change
 * there and reads again without a connection of its own. The same line tells
 * which Inboxes are online, so a read of one that isn't answers at once.
 */
import { Api } from "@upkeep/api";
import {
  Context,
  Duration,
  Effect,
  FiberMap,
  Layer,
  Option,
  Predicate,
  Ref,
  Result,
  Schema,
  Stream,
} from "effect";
import { Sse } from "effect/encoding";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Store, type InboxPairingRow } from "./Store";

/** How long a request to a door may take, and its event line to answer. */
const requestTimeout = Duration.seconds(15);

/** A door sends a heartbeat every 15 seconds; this long with nothing means its line is dead. */
const silence = Duration.seconds(45);

/** The longest wait between tries to reach a door that's away. */
const longestWait = Duration.minutes(1);

const doorPath = "/api/inbox/device";

const Status = Schema.fromJsonString(
  Schema.Struct({
    running: Schema.optionalKey(Schema.Boolean),
    port: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    tailnet_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);

const Health = Schema.Struct({ inbox_id: Schema.String });

const Paired = Schema.Struct({
  device: Schema.Struct({ id: Schema.String }),
  token: Schema.String,
  computer: Schema.optionalKey(Schema.Struct({ name: Schema.String })),
});

const Refusal = Schema.Struct({
  error: Schema.String,
  code: Schema.optionalKey(Schema.String),
});

const ThreadRow = Schema.Struct({
  thread_id: Schema.String,
  subject: Schema.optionalKey(Schema.NullOr(Schema.String)),
  thread_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  project: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ name: Schema.String })),
  ),
  section: Schema.optionalKey(Schema.String),
  unread: Schema.optionalKey(Schema.Boolean),
  latest_preview: Schema.optionalKey(Schema.NullOr(Schema.String)),
  last_at: Schema.String,
});

/** A thread list's sections, each row read on its own so one odd row is skipped. */
const ThreadList = Schema.Struct({
  sections: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      threads: Schema.Array(Schema.Unknown),
    }),
  ),
});

const decodeThreadRow = Schema.decodeUnknownOption(ThreadRow);

const QuickAnswerQuestion = Schema.Struct({
  key: Schema.String,
  kind: Schema.String,
  prompt: Schema.String,
  state: Schema.String,
  revision: Schema.optionalKey(Schema.Number),
  message_id: Schema.optionalKey(Schema.String),
});

type QuickAnswerQuestion = Schema.Schema.Type<typeof QuickAnswerQuestion>;

const QuickAnswerMessage = Schema.Struct({
  id: Schema.String,
  author: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ kind: Schema.String })),
  ),
  seq: Schema.optionalKey(Schema.Number),
  questions: Schema.optionalKey(Schema.Array(QuickAnswerQuestion)),
});

const QuickAnswerThreadPayload = Schema.Struct({
  thread: Schema.Struct({
    thread_id: Schema.String,
    messages: Schema.Array(QuickAnswerMessage),
  }),
});

const decodeQuickAnswerThread = Schema.decodeUnknownOption(
  QuickAnswerThreadPayload,
);

/**
 * Build the target message ID and Plannotator `/reply` payload for a
 * notification quick-answer, given the latest thread detail from the door.
 */
export const buildQuickAnswerReply = (
  rawThread: Schema.Json,
  input: Api.InboxQuickAnswer,
): Option.Option<{
  readonly messageId: string;
  readonly payload: Schema.JsonObject;
}> => {
  const choice = input.choice?.trim() ?? "";
  const text = input.text?.trim() ?? "";

  if (choice === "" && text === "") return Option.none();

  const decoded = decodeQuickAnswerThread(rawThread);
  const messages = Option.isSome(decoded) ? decoded.value.thread.messages : [];

  let seenThroughSeq: number | undefined;

  for (const message of messages) {
    if (
      message.seq !== undefined &&
      (seenThroughSeq === undefined || message.seq > seenThroughSeq)
    ) {
      seenThroughSeq = message.seq;
    }
  }

  const isAnswerable = (question: QuickAnswerQuestion) =>
    question.kind !== "action" &&
    (question.state === "open" || question.state === "picked");

  const wantedMessageId = input.messageId?.trim() ?? "";
  const wantedQuestionKey = input.questionKey?.trim() ?? "";

  let matched:
    | {
        readonly messageId: string;
        readonly question: QuickAnswerQuestion;
      }
    | undefined;

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];

    if (message === undefined) continue;

    if (wantedMessageId !== "" && message.id !== wantedMessageId) continue;

    const questions = message.questions ?? [];

    const question =
      wantedQuestionKey !== ""
        ? questions.find(
            (each) => each.key === wantedQuestionKey && isAnswerable(each),
          )
        : questions.find(isAnswerable);

    if (question !== undefined) {
      matched = {
        messageId: question.message_id ?? message.id,
        question,
      };
      break;
    }
  }

  if (matched !== undefined) {
    const { messageId, question } = matched;

    const kind =
      question.kind === "multi" || question.kind === "text"
        ? question.kind
        : "single";

    const answer: Schema.JsonObject =
      question.kind === "text"
        ? {
            v: 1,
            key: question.key,
            kind,
            prompt: question.prompt.slice(0, 500),
            selected: [],
            text: text !== "" ? text : choice,
          }
        : choice !== ""
          ? {
              v: 1,
              key: question.key,
              kind,
              prompt: question.prompt.slice(0, 500),
              selected: [choice],
              ...(text !== "" && { note: text }),
            }
          : {
              v: 1,
              key: question.key,
              kind,
              prompt: question.prompt.slice(0, 500),
              selected: [],
              other: text,
            };

    return Option.some({
      messageId,
      payload: {
        questions: [
          {
            key: question.key,
            revision: question.revision ?? 0,
            answer,
          },
        ],
        with_thread: true,
        ...(seenThroughSeq !== undefined && {
          seen_through_seq: seenThroughSeq,
        }),
      },
    });
  }

  const words = text !== "" ? text : choice;

  let targetMessageId = wantedMessageId;

  if (targetMessageId === "") {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];

      if (message !== undefined && message.author?.kind === "agent") {
        targetMessageId = message.id;
        break;
      }
    }
  }

  if (targetMessageId === "") {
    targetMessageId = messages.at(-1)?.id ?? input.thread;
  }

  return Option.some({
    messageId: targetMessageId,
    payload: {
      words,
      with_thread: true,
      ...(seenThroughSeq !== undefined && {
        seen_through_seq: seenThroughSeq,
      }),
    },
  });
};

/** The sections a thread waits on the person in, for notifications; New is only news. */
const waitingSections: ReadonlySet<string> = new Set([
  "stopped",
  "holding",
  "waiting",
]);

/** A link code as `plannotator inbox link --offer` prints it. */
interface Offer {
  readonly id: string;
  readonly name: string;
  readonly tailnet: string | null;
  readonly secret: string;
}

/**
 * Read a pasted link code. Its tailnet address is taken only as a
 * `*.ts.net` name, as Plannotator itself does, so the secret never goes off
 * the tailnet.
 */
export const parseOffer = (link: string): Option.Option<Offer> => {
  const url = URL.parse(link.trim());

  if (url === null || url.protocol !== "plannotator:" || url.host !== "link")
    return Option.none();

  const id = url.searchParams.get("id") ?? "";
  const secret = url.searchParams.get("secret") ?? "";
  const tailnet = url.searchParams.get("tailnet");

  if (url.searchParams.get("v") !== "1" || !id.startsWith("ibx_") || !secret)
    return Option.none();

  const door = tailnet === null ? null : URL.parse(`https://${tailnet.trim()}`);

  return Option.some({
    id,
    name: url.searchParams.get("name") ?? id,
    tailnet:
      door !== null && door.hostname.endsWith(".ts.net") ? door.origin : null,
    secret,
  });
};

/** A thread row as the dashboard reads it. */
const threadOf = (
  row: Schema.Schema.Type<typeof ThreadRow>,
  section: string,
): Api.InboxThread => ({
  id: row.thread_id,
  subject: row.thread_name ?? row.subject ?? "(no subject)",
  project: row.project?.name ?? null,
  section,
  unread: row.unread ?? false,
  preview: row.latest_preview ?? null,
  lastAt: Date.parse(row.last_at) || 0,
});

/**
 * An Inbox's thread list cut to the sections that need the person, in the
 * Inbox's own order, so the page isn't sent its Sent and Quiet threads.
 */
export const needingYou = (
  list: Schema.Schema.Type<typeof ThreadList>,
): Api.InboxThreads => ({
  sections: Api.inboxSectionsNeedingYou.flatMap((id) =>
    list.sections
      .filter((section) => section.id === id)
      .map((section) => ({
        id: section.id,
        label: section.label,
        threads: section.threads.flatMap((raw) =>
          Option.toArray(
            Option.map(decodeThreadRow(raw), (row) => threadOf(row, id)),
          ),
        ),
      })),
  ),
});

/** The threads of a cut list that wait on the person, as a worker tells them. */
export const waitingIn = (
  pairing: string,
  list: Api.InboxThreads,
): ReadonlyArray<Api.InboxWaiting> =>
  list.sections
    .filter((section) => waitingSections.has(section.id))
    .flatMap((section) =>
      section.threads.map((thread) => ({
        pairing,
        thread: thread.id,
        subject: thread.subject,
        project: thread.project,
        preview: thread.preview,
        lastAt: thread.lastAt,
      })),
    );

type State = Api.InboxPairing["state"];

/** Why an Inbox that isn't online isn't asked, after its name. */
const away: Record<Exclude<State, "online">, string> = {
  connecting: "is still connecting",
  offline: "is offline",
  revoked: "no longer knows Upkeep: connect it again",
};

export class Inbox extends Context.Service<
  Inbox,
  {
    readonly pairings: Effect.Effect<ReadonlyArray<Api.InboxPairing>>;
    /** Connect to the Inbox a pasted link code names. */
    readonly pair: (
      link: string,
    ) => Effect.Effect<
      Api.InboxPairing,
      Api.InboxLinkInvalid | Api.InboxUnavailable | Api.InboxRefused
    >;
    /** Unlink from an Inbox, telling it when its door answers. */
    readonly unpair: (
      id: string,
    ) => Effect.Effect<{ readonly told: boolean }, Api.InboxPairingNotFound>;
    /**
     * A connected Inbox's threads that need the person, by its own sections.
     * Like `read` and `write`, it answers unavailable at once while the
     * Inbox isn't online.
     */
    readonly threads: (
      id: string,
    ) => Effect.Effect<
      Api.InboxThreads,
      Api.InboxPairingNotFound | Api.InboxUnavailable | Api.InboxRefused
    >;
    /** A GET through a connected Inbox's door, its answer as it is. */
    readonly read: (
      id: string,
      path: string,
    ) => Effect.Effect<
      Schema.Json,
      Api.InboxPairingNotFound | Api.InboxUnavailable | Api.InboxRefused
    >;
    /** A POST through a connected Inbox's door, keyed when it isn't. */
    readonly write: (
      id: string,
      path: string,
      body: Schema.JsonObject,
    ) => Effect.Effect<
      Schema.Json,
      Api.InboxPairingNotFound | Api.InboxUnavailable | Api.InboxRefused
    >;
    /** Answer an open question or reply to a thread in one call. */
    readonly quickAnswer: (
      id: string,
      input: Api.InboxQuickAnswer,
    ) => Effect.Effect<
      Schema.Json,
      Api.InboxPairingNotFound | Api.InboxUnavailable | Api.InboxRefused
    >;
    /** One of the Inbox's agent tools, run on this machine as the general agent. */
    readonly agent: (
      action: typeof Api.InboxAgentAction.Type,
      args: Schema.JsonObject,
    ) => Effect.Effect<Schema.Json, Api.InboxUnavailable | Api.InboxRefused>;
    /**
     * Threads waiting on you across the connected Inboxes that answer, and
     * the pairings that didn't, whose threads are unknown rather than gone.
     */
    readonly waiting: Effect.Effect<{
      readonly threads: ReadonlyArray<Api.InboxWaiting>;
      readonly unanswered: ReadonlySet<string>;
    }>;
  }
>()("@upkeep/server/Inbox") {
  static readonly layer = Layer.effect(
    Inbox,
    Effect.gen(function* () {
      const store = yield* Store;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const http = yield* HttpClient.HttpClient;
      const states = yield* Ref.make(new Map<string, State>());
      const followers = yield* FiberMap.make<string>();

      const changed = (pairing: string | null) =>
        store.announce(
          pairing === null
            ? { topic: "plannotator" }
            : { topic: "plannotator", pairing },
        );

      const setState = (id: string, state: State) =>
        Ref.modify(states, (had) =>
          had.get(id) === state
            ? [false, had]
            : [true, new Map(had).set(id, state)],
        ).pipe(Effect.flatMap((moved) => (moved ? changed(id) : Effect.void)));

      /** Run `plannotator` here, with what it printed and how it ended. */
      const plannotator = (args: ReadonlyArray<string>) =>
        Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make("plannotator", [...args], {
                stdin: "ignore",
                extendEnv: true,
              }),
            );

            const text = <E>(stream: Stream.Stream<Uint8Array, E>) =>
              stream.pipe(Stream.decodeText(), Stream.mkString);

            const [stdout, stderr, exitCode] = yield* Effect.all(
              [text(handle.stdout), text(handle.stderr), handle.exitCode],
              { concurrency: "unbounded" },
            );

            return { stdout, stderr, exitCode: Number(exitCode) };
          }),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new Api.InboxUnavailable({
                message: `plannotator can't be run on the server's machine: is it on the server's PATH? (${cause.message})`,
              }),
          ),
        );

      /** This machine's Inbox: where it listens, its tailnet window, and its id. */
      const localInbox = Effect.gen(function* () {
        const ran = yield* plannotator(["inbox", "status", "--json"]);

        const status = yield* Schema.decodeUnknownEffect(Status)(
          ran.stdout,
        ).pipe(Effect.option);

        const port = Option.flatMap(status, (each) =>
          Option.fromNullishOr(each.port),
        );

        if (ran.exitCode !== 0 || Option.isNone(port)) return Option.none();

        const base = `http://127.0.0.1:${port.value}`;

        const health = yield* http.get(`${base}/api/inbox/health`).pipe(
          Effect.flatMap((response) =>
            response.json.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Health)),
            ),
          ),
          Effect.timeout(requestTimeout),
          Effect.option,
        );

        return Option.map(health, ({ inbox_id }) => ({
          base,
          id: inbox_id,
          window: Option.getOrUndefined(status)?.tailnet_url ?? null,
        }));
      }).pipe(Effect.orElseSucceed(() => Option.none()));

      /** Where a pairing's door is now: this machine's port moves as its Inbox restarts. */
      const baseOf = Effect.fnUntraced(function* (pairing: InboxPairingRow) {
        if (pairing.local) {
          const local = yield* localInbox;

          if (Option.isSome(local) && local.value.id === pairing.id)
            return local.value.base;
        }

        if (pairing.door !== null) return pairing.door;

        return yield* new Api.InboxUnavailable({
          message: "The Inbox on the server's machine isn't running",
        });
      });

      const unreachable =
        (name: string) => (cause: { readonly message: string }) =>
          new Api.InboxUnavailable({
            message: `${name}'s Inbox can't be reached: ${cause.message}`,
          });

      /** A door's answer as JSON, or its refusal in its own words. */
      const answer = (response: HttpClientResponse.HttpClientResponse) =>
        response.json.pipe(
          Effect.orElseSucceed(() => null),
          Effect.flatMap((body) =>
            response.status < 400
              ? Schema.decodeUnknownEffect(Schema.Json)(body).pipe(
                  Effect.orElseSucceed((): Schema.Json => null),
                )
              : Effect.fail(
                  Option.match(Schema.decodeUnknownOption(Refusal)(body), {
                    onNone: () =>
                      new Api.InboxRefused({
                        code: `http_${response.status}`,
                        message: `The Inbox answered ${response.status}`,
                      }),
                    onSome: (refusal) =>
                      new Api.InboxRefused({
                        code: refusal.code ?? `http_${response.status}`,
                        message: refusal.error,
                      }),
                  }),
                ),
          ),
        );

      const pairingRow = Effect.fnUntraced(function* (id: string) {
        const rows = yield* store
          .inboxPairings()
          .pipe(Effect.orElseSucceed((): ReadonlyArray<InboxPairingRow> => []));

        const found = rows.find((row) => row.id === id);

        if (found === undefined)
          return yield* new Api.InboxPairingNotFound({ id });

        return found;
      });

      /** One request to a pairing's door, as Upkeep. */
      const door = Effect.fnUntraced(function* (
        pairing: InboxPairingRow,
        request: HttpClientRequest.HttpClientRequest,
      ) {
        const base = yield* baseOf(pairing);

        const response = yield* http
          .execute(
            request.pipe(
              HttpClientRequest.prependUrl(`${base}${doorPath}`),
              HttpClientRequest.bearerToken(pairing.token),
            ),
          )
          .pipe(
            Effect.timeout(requestTimeout),
            Effect.mapError(unreachable(pairing.name)),
          );

        return yield* answer(response);
      });

      /**
       * A pairing whose event line is online. Any other is answered at once,
       * since its door is away, refused Upkeep or hasn't answered yet, and a
       * request to it would only hold its caller until the timeout.
       */
      const online = Effect.fnUntraced(function* (id: string) {
        const pairing = yield* pairingRow(id);
        const state = (yield* Ref.get(states)).get(id) ?? "connecting";

        if (state === "online") return pairing;

        return yield* new Api.InboxUnavailable({
          message: `${pairing.name}'s Inbox ${away[state]}`,
        });
      });

      const read = Effect.fn("Inbox.read")(function* (
        id: string,
        path: string,
      ) {
        return yield* door(yield* online(id), HttpClientRequest.get(path));
      });

      const write = Effect.fn("Inbox.write")(function* (
        id: string,
        path: string,
        body: Schema.JsonObject,
      ) {
        const pairing = yield* online(id);

        const keyed: Schema.JsonObject = Predicate.isString(
          body["idempotency_key"],
        )
          ? body
          : Object.assign({}, body, {
              idempotency_key: `upkeep-${crypto.randomUUID()}`,
            });

        return yield* door(
          pairing,
          HttpClientRequest.post(path).pipe(
            HttpClientRequest.bodyJsonUnsafe(keyed),
          ),
        );
      });

      /**
       * Follow a pairing's event stream until it's revoked or forgotten,
       * announcing each change. A dropped line is tried again, waiting
       * longer each time it fails up to a minute, from where it left off.
       */
      const follow = Effect.fnUntraced(function* (id: string) {
        let failures = 0;
        let last: string | undefined;

        while (true) {
          const pairing = Option.fromNullishOr(
            (yield* store
              .inboxPairings()
              .pipe(
                Effect.orElseSucceed((): ReadonlyArray<InboxPairingRow> => []),
              )).find((row) => row.id === id),
          );

          if (Option.isNone(pairing)) return;

          const ended = yield* Effect.scoped(
            Effect.gen(function* () {
              const base = yield* baseOf(pairing.value);

              const response = yield* (
                http
                  .execute(
                    HttpClientRequest.get(`${base}${doorPath}/events`).pipe(
                      HttpClientRequest.bearerToken(pairing.value.token),
                      HttpClientRequest.setHeaders(
                        last === undefined ? {} : { "Last-Event-ID": last },
                      ),
                    ),
                  )
                  // A door that's away can leave the connection unanswered for
                  // minutes, which would show it as connecting all that time
                  .pipe(Effect.timeout(requestTimeout))
              );

              if (response.status === 401) return "revoked" as const;

              if (response.status !== 200)
                return yield* Effect.fail(
                  new Api.InboxUnavailable({
                    message: `The door answered ${response.status}`,
                  }),
                );

              failures = 0;
              yield* setState(id, "online");

              yield* response.stream.pipe(
                Stream.timeout(silence),
                Stream.decodeText(),
                // Sse.decode fails on the door's `retry:` line; Upkeep keeps its own pace
                Stream.splitLines,
                Stream.filter((line) => !line.startsWith("retry:")),
                Stream.map((line) => `${line}\n`),
                Stream.pipeThroughChannel(Sse.decode()),
                Stream.tap((event) =>
                  Effect.sync(() => {
                    if (event.id !== undefined) last = event.id;
                  }),
                ),
                Stream.debounce("300 millis"),
                Stream.runForEach(() => changed(id)),
              );

              return "dropped" as const;
            }),
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logDebug(`The Inbox ${id}'s events stopped`, cause).pipe(
                Effect.as("dropped" as const),
              ),
            ),
          );

          if (ended === "revoked") {
            yield* setState(id, "revoked");
            yield* Effect.logWarning(
              `The Inbox ${pairing.value.name} no longer knows Upkeep; connect it again`,
            );

            return;
          }

          yield* setState(id, "offline");
          failures += 1;

          yield* Effect.sleep(
            Duration.min(
              Duration.seconds(2 ** Math.min(failures - 1, 6)),
              longestWait,
            ),
          );
        }
      });

      const start = (id: string) =>
        setState(id, "connecting").pipe(
          Effect.andThen(FiberMap.run(followers, id, follow(id))),
          Effect.asVoid,
        );

      yield* Effect.forEach(
        yield* store
          .inboxPairings()
          .pipe(Effect.orElseSucceed((): ReadonlyArray<InboxPairingRow> => [])),
        (row) => start(row.id),
        { discard: true },
      );

      /** Where each pairing's window is published, for links to its threads. */
      const windows = Effect.gen(function* () {
        const local = yield* localInbox;

        const published = (yield* store
          .agents()
          .pipe(Effect.orElseSucceed(() => []))).flatMap(({ inbox }) =>
          inbox === null ? [] : [inbox],
        );

        return (pairing: InboxPairingRow) => {
          if (
            pairing.local &&
            Option.isSome(local) &&
            local.value.id === pairing.id &&
            local.value.window !== null
          )
            return local.value.window;

          const host =
            pairing.door === null ? null : URL.parse(pairing.door)?.hostname;

          return (
            published.find(
              (inbox) => host != null && URL.parse(inbox)?.hostname === host,
            ) ?? null
          );
        };
      });

      const pairings = Effect.gen(function* () {
        const rows = yield* store
          .inboxPairings()
          .pipe(Effect.orElseSucceed((): ReadonlyArray<InboxPairingRow> => []));

        const known = yield* Ref.get(states);
        const windowOf = yield* windows;

        return rows.map((row): Api.InboxPairing => ({
          id: row.id,
          name: row.name,
          door: row.door,
          local: row.local,
          device: row.device,
          createdAt: row.createdAt,
          state: known.get(row.id) ?? "connecting",
          window: windowOf(row),
        }));
      }).pipe(Effect.withSpan("Inbox.pairings"));

      /** Tell a door to forget Upkeep; whether it heard. */
      const tellUnlinked = (pairing: InboxPairingRow) =>
        door(
          pairing,
          HttpClientRequest.post("/unlink").pipe(
            HttpClientRequest.bodyJsonUnsafe({
              idempotency_key: `upkeep-unlink-${crypto.randomUUID()}`,
            }),
          ),
        ).pipe(
          Effect.as(true),
          // A door that no longer knows the token has forgotten Upkeep already
          Effect.catchTag("InboxRefused", (refused) =>
            Effect.succeed(refused.code.startsWith("device_")),
          ),
          Effect.orElseSucceed(() => false),
        );

      const pair = Effect.fn("Inbox.pair")(function* (link: string) {
        const offer = yield* Option.match(parseOffer(link), {
          onNone: () =>
            Effect.fail(
              new Api.InboxLinkInvalid({
                message:
                  "That isn't an Inbox link code: paste the whole plannotator://link?… line `plannotator inbox link --offer` prints",
              }),
            ),
          onSome: Effect.succeed,
        });

        const local = yield* localInbox;

        const here =
          Option.isSome(local) && local.value.id === offer.id
            ? Option.some(local.value.base)
            : Option.none<string>();

        const doors = [
          ...Option.toArray(here),
          ...(offer.tailnet ? [offer.tailnet] : []),
        ];

        if (doors.length === 0)
          return yield* new Api.InboxLinkInvalid({
            message: `The link carries no tailnet address and isn't for the Inbox on the server's machine: run \`plannotator inbox link --offer --tailscale\` on ${offer.name}`,
          });

        let reached: Option.Option<{
          readonly base: string;
          readonly paired: Schema.Schema.Type<typeof Paired>;
        }> = Option.none();

        let lastError: Api.InboxUnavailable | undefined;

        for (const base of doors) {
          const result = yield* http
            .execute(
              HttpClientRequest.post(`${base}${doorPath}/pair`).pipe(
                HttpClientRequest.bodyJsonUnsafe({
                  name: "Upkeep",
                  platform: "machine",
                  secret: offer.secret,
                }),
              ),
            )
            .pipe(
              Effect.timeout(requestTimeout),
              Effect.mapError(unreachable(offer.name)),
              Effect.flatMap(answer),
              Effect.flatMap((body) =>
                Schema.decodeUnknownEffect(Paired)(body).pipe(
                  Effect.mapError(
                    (cause) =>
                      new Api.InboxRefused({
                        code: "unexpected_answer",
                        message: `The Inbox's answer to pairing couldn't be read: ${cause.message}`,
                      }),
                  ),
                ),
              ),
              Effect.result,
            );

          if (Result.isSuccess(result)) {
            reached = Option.some({ base, paired: result.success });
            break;
          }

          if (!(result.failure instanceof Api.InboxUnavailable))
            return yield* result.failure;

          lastError = result.failure;
        }

        if (Option.isNone(reached))
          return yield* (
            lastError ??
            new Api.InboxUnavailable({
              message: `${offer.name}'s Inbox can't be reached`,
            })
          );

        const { base, paired } = reached.value;

        const row: InboxPairingRow = {
          id: offer.id,
          name: paired.computer?.name ?? offer.name,
          door: offer.tailnet,
          local: Option.isSome(here) && base === here.value,
          device: paired.device.id,
          token: paired.token,
          createdAt: Date.now(),
        };

        // The secret could have reached another Inbox on the same address
        const health = yield* door(row, HttpClientRequest.get("/health")).pipe(
          Effect.flatMap((body) =>
            Schema.decodeUnknownEffect(Health)(body).pipe(Effect.option),
          ),
          Effect.orElseSucceed(() => Option.none()),
        );

        if (Option.isNone(health) || health.value.inbox_id !== offer.id) {
          yield* tellUnlinked(row);

          return yield* new Api.InboxLinkInvalid({
            message: `The Inbox that answered isn't the one the link names (${offer.id})`,
          });
        }

        const before = Option.fromNullishOr(
          (yield* store
            .inboxPairings()
            .pipe(
              Effect.orElseSucceed((): ReadonlyArray<InboxPairingRow> => []),
            )).find((each) => each.id === offer.id),
        );

        yield* FiberMap.remove(followers, offer.id);

        if (Option.isSome(before)) yield* tellUnlinked(before.value);

        yield* store.saveInboxPairing(row).pipe(
          Effect.mapError(
            (cause) =>
              new Api.InboxUnavailable({
                message: `The connection couldn't be kept: ${cause.message}`,
              }),
          ),
        );

        yield* Ref.update(states, (had) => {
          const next = new Map(had);
          next.delete(offer.id);

          return next;
        });

        yield* start(offer.id);
        yield* changed(null);
        yield* Effect.logInfo(`Connected to ${row.name}'s Inbox`);

        const found = (yield* pairings).find((each) => each.id === offer.id);

        return (
          found ?? {
            ...row,
            state: "connecting" as const,
            window: null,
          }
        );
      });

      const unpair = Effect.fn("Inbox.unpair")(function* (id: string) {
        const pairing = yield* pairingRow(id);

        yield* FiberMap.remove(followers, id);

        const told = yield* tellUnlinked(pairing);

        yield* store
          .removeInboxPairing(id)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logError(`Couldn't forget the Inbox ${id}`, cause),
            ),
          );

        yield* Ref.update(states, (had) => {
          const next = new Map(had);
          next.delete(id);

          return next;
        });

        yield* changed(null);
        yield* Effect.logInfo(
          told
            ? `Unlinked from ${pairing.name}'s Inbox`
            : `Forgot ${pairing.name}'s Inbox; its door couldn't be reached to tell it`,
        );

        return { told };
      });

      const threads = Effect.fn("Inbox.threads")(function* (id: string) {
        const body = yield* read(id, "/threads");

        const list = yield* Schema.decodeUnknownEffect(ThreadList)(body).pipe(
          Effect.mapError(
            (cause) =>
              new Api.InboxRefused({
                code: "unexpected_answer",
                message: `The Inbox's thread list couldn't be read: ${cause.message}`,
              }),
          ),
        );

        return needingYou(list);
      });

      const agent = Effect.fn("Inbox.agent")(function* (
        action: typeof Api.InboxAgentAction.Type,
        args: Schema.JsonObject,
      ) {
        const input: Schema.JsonObject =
          action === "search" && args["all_projects"] === undefined
            ? Object.assign({}, args, { all_projects: true })
            : args;

        const ran = yield* plannotator([
          "inbox",
          "call",
          action,
          JSON.stringify(input),
        ]);

        if (ran.exitCode !== 0) {
          const said = ran.stderr.trim();
          const coded = /^([a-z_]+): ([\s\S]*)$/.exec(said);

          return yield* new Api.InboxRefused({
            code: coded?.[1] ?? (ran.exitCode === 2 ? "bad_usage" : "refused"),
            message:
              coded?.[2] ?? (said || `plannotator exited with ${ran.exitCode}`),
          });
        }

        return yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Json),
        )(ran.stdout).pipe(
          Effect.mapError(
            (cause) =>
              new Api.InboxRefused({
                code: "unexpected_answer",
                message: `The Inbox's answer couldn't be read: ${cause.message}`,
              }),
          ),
        );
      });

      const waiting = Effect.gen(function* () {
        const rows = yield* pairings;

        const found = yield* Effect.forEach(
          rows,
          (row) =>
            (row.state === "online"
              ? threads(row.id).pipe(
                  Effect.map((list) => Option.some(waitingIn(row.id, list))),
                  Effect.orElseSucceed(() => Option.none()),
                )
              : Effect.succeed(Option.none())
            ).pipe(Effect.map((list) => ({ id: row.id, list }))),
          { concurrency: 4 },
        );

        return {
          threads: found.flatMap(({ list }) =>
            Option.getOrElse(list, () => []),
          ),
          unanswered: new Set(
            found.filter(({ list }) => Option.isNone(list)).map(({ id }) => id),
          ),
        };
      });

      const quickAnswer = Effect.fn("Inbox.quickAnswer")(function* (
        id: string,
        input: Api.InboxQuickAnswer,
      ) {
        const rawThread = yield* read(
          id,
          `/threads/${encodeURIComponent(input.thread)}`,
        );

        const built = buildQuickAnswerReply(rawThread, input);

        if (Option.isNone(built)) {
          return yield* new Api.InboxRefused({
            code: "empty_reply",
            message: "No answer or reply text was provided",
          });
        }

        return yield* write(
          id,
          `/messages/${encodeURIComponent(built.value.messageId)}/reply`,
          built.value.payload,
        );
      });

      return Inbox.of({
        pairings,
        pair,
        unpair,
        threads,
        read,
        write,
        quickAnswer,
        agent,
        waiting,
      });
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}
