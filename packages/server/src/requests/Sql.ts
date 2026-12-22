/**
 * The Requests service over SQL: a thread of messages per token, General
 * woken with each new request and the files attached to it (`Files.ts`), and
 * each reply sent back to the person's thread and phones. A reply is also
 * announced on the speakers Settings names when the person is home between
 * 08:00 and 21:00 in the server's zone. A request spoken to a speaker is
 * different: that speaker waits for the reply and says it, so it's announced
 * there, and only there, when it comes too late for that, in the same hours.
 * Starting from scratch marks what's in a thread as cleared: it's kept, but
 * neither the page nor General is given it again.
 */
import { CurrentCaller } from "@upkeep/api/auth";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { CoordinatorId, RequestId } from "@upkeep/api/ids";
import type { AccessToken } from "@upkeep/api/infra/Schema";
import { Service as Infra } from "@upkeep/api/infra/Service";
import {
  Message,
  NotDelivered,
  type Replied,
  type Reply,
  type RequestFile,
  RequestNotFound,
  type Send,
  type Thread,
} from "@upkeep/api/requests/Schema";
import { Service } from "@upkeep/api/requests/Service";
import { maxAttachmentsBytes } from "@upkeep/api/sessions/Schema";
import {
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  PubSub,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { CoordinatorHooks } from "../coordinators/Hooks.ts";
import { TokenPush } from "../notifier/TokenPush.ts";
import { ServerConfig } from "../store/Config.ts";
import { newId } from "../store/ids.ts";
import { orDieSql } from "../store/Store.ts";
import { envelope, filesFollow } from "./envelope.ts";
import { Files } from "./Files.ts";
import { HomeAssistant } from "./HomeAssistant.ts";
import { spoken } from "./spoken.ts";

interface Row {
  readonly id: string;
  readonly thread: string;
  readonly author: string;
  readonly text: string;
  readonly at: string;
  readonly work: string | null;
  readonly suggestions: string | null;
  readonly reply_to: string | null;
  readonly interim: number;
  readonly satellite: string | null;
  readonly area: string | null;
  readonly conversation: string | null;
}

const decodeMessage = Schema.decodeUnknownEffect(Message);

const Suggestions = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeSuggestions = Schema.decodeUnknownEffect(Suggestions);
const encodeSuggestions = Schema.encodeSync(Suggestions);

const messageOf = Effect.fnUntraced(function* (
  row: Row,
  files?: ReadonlyArray<RequestFile>,
) {
  const suggestions =
    row.suggestions === null
      ? undefined
      : yield* decodeSuggestions(row.suggestions);

  return yield* decodeMessage({
    id: row.id,
    thread: row.thread,
    from: row.author,
    text: row.text,
    at: row.at,
    ...(row.work !== null && { work: row.work }),
    ...(suggestions !== undefined && { suggestions }),
    ...(row.reply_to !== null && { replyTo: row.reply_to }),
    ...(row.interim === 1 && { interim: true }),
    ...(files !== undefined && { files }),
    ...(row.satellite !== null && { satellite: row.satellite }),
    ...(row.area !== null && { area: row.area }),
    ...(row.conversation !== null && { conversation: row.conversation }),
  });
}, Effect.orDie);

/** Replies are announced from this hour, up to but not from `quietFrom`. */
const quietUntil = 8;
const quietFrom = 21;

/** How long a speaker's integration waits for a reply and says it itself. */
const speakerWaits = Duration.minutes(10);

const pushLimit = 240;

const clipped = (text: string) =>
  text.length <= pushLimit ? text : `${text.slice(0, pushLimit - 1)}…`;

const general = CoordinatorId.make("general");

/** How much of the thread General is given with a new request. */
const earlierLimit = 10;

/** A thread's new message, or none when it has started from scratch. */
interface Change {
  readonly thread: string;
  readonly message: Option.Option<Message>;
}

export const layerSql = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const infra = yield* Infra;
    const coordinators = yield* Coordinators;
    const hooks = yield* CoordinatorHooks;
    const push = yield* TokenPush;
    const config = yield* ServerConfig;
    const home = yield* HomeAssistant;
    const files = yield* Files;

    // Two requests at once must not each start General a session
    const waking = yield* Semaphore.make(1);

    const changed = yield* Effect.acquireRelease(
      PubSub.unbounded<Change>(),
      PubSub.shutdown,
    );

    const arrived = (message: Message) =>
      PubSub.publish(changed, {
        thread: message.thread,
        message: Option.some(message),
      });

    const caller = Effect.serviceOption(CurrentCaller).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.die("A request needs a caller"),
          onSome: Effect.succeed,
        }),
      ),
    );

    const threadOf = (asked: string | undefined) =>
      asked === undefined
        ? Effect.map(caller, (found) => found.token)
        : Effect.succeed(asked);

    const tokenOf = (id: string) =>
      Effect.map(infra.tokens(), (tokens): AccessToken | undefined =>
        tokens.find((token) => token.id === id),
      );

    /** The thread since it last started from scratch. */
    const read = (thread: string) =>
      Effect.gen(function* () {
        const rows = yield* sql<Row>`SELECT * FROM requests
          WHERE thread = ${thread} AND cleared = 0 ORDER BY id`.pipe(orDieSql);

        const attached = yield* files.byRequest(thread);

        return yield* Effect.forEach(rows, (row) =>
          messageOf(row, attached.get(row.id)),
        );
      });

    const write = Effect.fnUntraced(function* (
      input: Omit<Message, "id" | "at">,
    ) {
      const id = RequestId.make(yield* newId("req"));
      const at = yield* DateTime.now;
      const { suggestions: given, ...rest } = input;

      const suggestions =
        given === undefined || given.length === 0 ? undefined : given;

      yield* sql`INSERT INTO requests (id, thread, author, text, at, work, suggestions, reply_to, interim, satellite, area, conversation)
        VALUES (${id}, ${input.thread}, ${input.from}, ${input.text}, ${DateTime.formatIso(at)}, ${input.work ?? null}, ${suggestions === undefined ? null : encodeSuggestions(suggestions)}, ${input.replyTo ?? null}, ${input.interim === true ? 1 : 0}, ${input.satellite ?? null}, ${input.area ?? null}, ${input.conversation ?? null})`.pipe(
        orDieSql,
      );

      return {
        ...rest,
        id,
        at,
        ...(suggestions !== undefined && { suggestions }),
      } satisfies Message;
    });

    /** General's session gets the message and its files, started for it when none can take it. */
    const deliver = (
      request: RequestId,
      message: string,
      sent: ReadonlyArray<RequestFile>,
    ) => {
      const ids = sent.length === 0 ? undefined : sent.map((file) => file.id);

      const wake = (text: string) =>
        hooks.wake({
          coordinator: general,
          reason: "ask",
          message: text,
          ...(ids !== undefined && { files: ids }),
        });

      return wake(message).pipe(
        Effect.flatMap((woken) =>
          woken
            ? Effect.succeed(true)
            : coordinators
                .freshSession({
                  coordinator: general,
                  reason: "request",
                  handover: message,
                })
                .pipe(
                  // A start takes only words, so the files follow it
                  Effect.andThen(
                    ids === undefined
                      ? Effect.void
                      : wake(filesFollow(request, sent)),
                  ),
                  Effect.as(true),
                ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("A request didn't reach General", cause).pipe(
            Effect.as(false),
          ),
        ),
      );
    };

    /** Forgets a message that didn't go, leaving its files to go with another. */
    const withdraw = Effect.fnUntraced(function* (request: RequestId) {
      yield* files.unbind(request);
      yield* sql`DELETE FROM requests WHERE id = ${request}`.pipe(orDieSql);
    });

    /** Gives the message the sender's uploads it names, or withdraws it. */
    const bind = Effect.fnUntraced(function* (
      message: Message,
      ids: ReadonlyArray<string>,
    ) {
      if (ids.length === 0) return [];

      const bound = yield* files.bind({
        thread: message.thread,
        request: message.id,
        files: ids,
      });

      if (Option.isNone(bound)) {
        yield* withdraw(message.id);

        return yield* new NotDelivered({
          refused: "no-file",
          message: "A file isn't here any more. Attach it again.",
        });
      }

      const bytes = bound.value.reduce((total, file) => total + file.bytes, 0);

      if (bytes > maxAttachmentsBytes) {
        yield* withdraw(message.id);

        return yield* new NotDelivered({
          refused: "too-big",
          message: `The files are over ${maxAttachmentsBytes / 1024 / 1024} MiB together`,
        });
      }

      return bound.value;
    });

    const list = Effect.fn("Requests.list")(function* (input: Thread) {
      return yield* read(yield* threadOf(input.thread));
    });

    const changes = (input: Thread) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const thread = yield* threadOf(input.thread);
          // Subscribed before the read, so nothing falls between them
          const next = yield* PubSub.subscribe(changed);
          const held = yield* read(thread);

          return Stream.fromIterable(held).pipe(
            Stream.concat(
              // A start from scratch ends the stream, so the page reads the
              // thread again as it is now
              Stream.fromSubscription(next).pipe(
                Stream.filter((change) => change.thread === thread),
                Stream.map((change) => change.message),
                Stream.takeWhile(Option.isSome),
                Stream.map((message) => message.value),
              ),
            ),
          );
        }),
      );

    const send = Effect.fn("Requests.send")(function* (input: Send) {
      const { token: thread } = yield* caller;
      const token = yield* tokenOf(thread);

      if (token === undefined)
        return yield* Effect.die("The caller's token is gone");

      const written = yield* write({
        thread,
        from: "person",
        text: input.text,
        ...(input.satellite !== undefined && { satellite: input.satellite }),
        ...(input.area !== undefined && { area: input.area }),
        ...(input.conversation !== undefined && {
          conversation: input.conversation,
        }),
      });

      const attached = yield* bind(written, input.files ?? []);

      const message: Message =
        attached.length === 0 ? written : { ...written, files: attached };

      const state =
        token.person === undefined
          ? Option.none<string>()
          : yield* home.state(token.person);

      const speaker =
        input.satellite === undefined
          ? undefined
          : {
              satellite: input.satellite,
              area: input.area,
              atHome: yield* home.atHome,
            };

      const { ownerName: owner } = yield* infra.settings();

      // Speakers share one thread, so only their own conversation counts
      const apart = speaker !== undefined || input.conversation !== undefined;

      const earlier = (yield* read(thread))
        .filter(
          (each) =>
            each.id !== message.id &&
            (!apart ||
              (input.conversation !== undefined &&
                each.conversation === input.conversation)),
        )
        .slice(-earlierLimit);

      const delivered = yield* waking.withPermits(1)(
        deliver(
          message.id,
          envelope({
            request: message.id,
            token,
            state,
            text: input.text,
            files: attached,
            owner,
            earlier,
            speaker,
          }),
          attached,
        ),
      );

      if (!delivered) {
        yield* withdraw(message.id);

        return yield* new NotDelivered({
          message:
            "Can't reach the server just now. Try again in a few minutes.",
        });
      }

      // Not onto a screen started from scratch while General was being woken
      if ((yield* read(thread)).some((each) => each.id === message.id))
        yield* arrived(message);

      return message;
    });

    const fresh = Effect.fn("Requests.fresh")(function* () {
      const { token: thread } = yield* caller;

      yield* sql`UPDATE requests SET cleared = 1
        WHERE thread = ${thread} AND cleared = 0`.pipe(orDieSql);

      yield* PubSub.publish(changed, { thread, message: Option.none() });
    });

    const quiet = Effect.map(DateTime.now, (now) => {
      const { hour } = DateTime.toParts(DateTime.setZone(now, config.zone));

      return hour < quietUntil || hour >= quietFrom;
    });

    /** A spoken request's reply: the speaker that's still waiting says it, a later one is announced on it. */
    const announceThere = Effect.fnUntraced(function* (
      satellite: string,
      asked: Message,
      reply: Message,
    ) {
      const waited = DateTime.distance(asked.at, reply.at);

      if (Duration.isLessThanOrEqualTo(waited, speakerWaits))
        return "announced";

      if (yield* quiet) return "night";

      return (yield* home.announce(reply.text, [satellite]))
        ? "announced"
        : "failed";
    });

    const announce = Effect.fnUntraced(function* (
      token: AccessToken,
      asked: Message,
      reply: Message,
    ) {
      if (reply.interim === true) return "not-asked";

      if (asked.satellite !== undefined)
        return yield* announceThere(asked.satellite, asked, reply);

      if (token.person === undefined) return "no-person";

      const speakers = (yield* infra.settings()).speakers ?? [];

      if (speakers.length === 0) return "no-speaker";

      if (yield* quiet) return "night";

      if (Option.getOrUndefined(yield* home.state(token.person)) !== "home")
        return "away";

      return (yield* home.announce(spoken(token.name, reply.text), speakers))
        ? "announced"
        : "failed";
    });

    const reply = Effect.fn("Requests.reply")(function* (input: Reply) {
      const rows = yield* sql<Row>`SELECT * FROM requests
        WHERE id = ${input.request} AND author = 'person'`.pipe(orDieSql);

      const asked =
        rows[0] === undefined ? undefined : yield* messageOf(rows[0]);

      const token =
        asked === undefined ? undefined : yield* tokenOf(asked.thread);

      // A revoked token has nobody left to answer
      if (asked === undefined || token === undefined)
        return yield* new RequestNotFound({ request: input.request });

      const message = yield* write({
        thread: token.id,
        from: "general",
        text: input.text,
        replyTo: asked.id,
        ...(input.announce === false && { interim: true }),
        ...(input.work !== undefined && { work: input.work }),
        ...(input.suggestions !== undefined && {
          suggestions: input.suggestions,
        }),
        ...(asked.satellite !== undefined && { satellite: asked.satellite }),
        ...(asked.area !== undefined && { area: asked.area }),
        ...(asked.conversation !== undefined && {
          conversation: asked.conversation,
        }),
      });

      yield* arrived(message);

      const phones = yield* push.send({
        token: token.id,
        notification: {
          title: token.scope === "light" ? "Reply" : "Upkeep replied",
          body: clipped(input.text),
          url: "./",
          urgent: true,
          active: true,
          key: `request:${message.id}`,
        },
      });

      const announced: Replied["announced"] = yield* announce(
        token,
        asked,
        message,
      );

      return { message, phones, announced } satisfies Replied;
    });

    return Service.of({
      list,
      changes,
      send,
      reply,
      fresh,
      home: () => home.home,
    });
  }),
);
