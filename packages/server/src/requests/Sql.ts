/**
 * The Requests service over SQL: a thread of messages per token, General
 * woken with each new request, and each reply sent back to the person's
 * thread and phones. A reply is also announced on the speakers Settings names
 * when the person is home between 08:00 and 21:00 in the server's zone.
 */
import { CurrentCaller } from "@upkeep/api/auth";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { CoordinatorId, RequestId, type WorkId } from "@upkeep/api/ids";
import type { AccessToken } from "@upkeep/api/infra/Schema";
import { Service as Infra } from "@upkeep/api/infra/Service";
import {
  Message,
  NotDelivered,
  type Replied,
  type Reply,
  RequestNotFound,
  type Send,
  type Thread,
} from "@upkeep/api/requests/Schema";
import { Service } from "@upkeep/api/requests/Service";
import {
  DateTime,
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
import { envelope } from "./envelope.ts";
import { HomeAssistant } from "./HomeAssistant.ts";
import { spoken } from "./spoken.ts";

interface Row {
  readonly id: string;
  readonly thread: string;
  readonly author: string;
  readonly text: string;
  readonly at: string;
  readonly work: string | null;
}

const decodeMessage = Schema.decodeUnknownEffect(Message);

const messageOf = (row: Row) =>
  decodeMessage({
    id: row.id,
    thread: row.thread,
    from: row.author,
    text: row.text,
    at: row.at,
    ...(row.work !== null && { work: row.work }),
  }).pipe(Effect.orDie);

/** Replies are announced from this hour, up to but not from `quietFrom`. */
const quietUntil = 8;
const quietFrom = 21;

const pushLimit = 240;

const clipped = (text: string) =>
  text.length <= pushLimit ? text : `${text.slice(0, pushLimit - 1)}…`;

const general = CoordinatorId.make("general");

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

    // Two requests at once must not each start General a session
    const waking = yield* Semaphore.make(1);

    const arrived = yield* Effect.acquireRelease(
      PubSub.unbounded<Message>(),
      PubSub.shutdown,
    );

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

    const read = (thread: string) =>
      sql<Row>`SELECT * FROM requests WHERE thread = ${thread} ORDER BY id`.pipe(
        orDieSql,
        Effect.flatMap(Effect.forEach(messageOf)),
      );

    const write = Effect.fnUntraced(function* (input: {
      readonly thread: string;
      readonly from: Message["from"];
      readonly text: string;
      readonly work?: WorkId;
    }) {
      const id = RequestId.make(yield* newId("req"));
      const at = yield* DateTime.now;

      yield* sql`INSERT INTO requests (id, thread, author, text, at, work)
        VALUES (${id}, ${input.thread}, ${input.from}, ${input.text}, ${DateTime.formatIso(at)}, ${input.work ?? null})`.pipe(
        orDieSql,
      );

      return {
        id,
        thread: input.thread,
        from: input.from,
        text: input.text,
        at,
        ...(input.work !== undefined && { work: input.work }),
      } satisfies Message;
    });

    /** General's session gets the message, started for it when none can take it. */
    const deliver = (message: string) =>
      hooks.wake({ coordinator: general, reason: "ask", message }).pipe(
        Effect.flatMap((woken) =>
          woken
            ? Effect.succeed(true)
            : coordinators
                .freshSession({
                  coordinator: general,
                  reason: "request",
                  handover: message,
                })
                .pipe(Effect.as(true)),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("A request didn't reach General", cause).pipe(
            Effect.as(false),
          ),
        ),
      );

    const list = Effect.fn("Requests.list")(function* (input: Thread) {
      return yield* read(yield* threadOf(input.thread));
    });

    const changes = (input: Thread) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const thread = yield* threadOf(input.thread);
          // Subscribed before the read, so nothing falls between them
          const next = yield* PubSub.subscribe(arrived);
          const held = yield* read(thread);

          return Stream.fromIterable(held).pipe(
            Stream.concat(
              Stream.fromSubscription(next).pipe(
                Stream.filter((message) => message.thread === thread),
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

      const message = yield* write({
        thread,
        from: "person",
        text: input.text,
      });

      const state =
        token.person === undefined
          ? Option.none<string>()
          : yield* home.state(token.person);

      const { ownerName: owner } = yield* infra.settings();

      const delivered = yield* waking.withPermits(1)(
        deliver(
          envelope({
            request: message.id,
            token,
            state,
            text: input.text,
            owner,
          }),
        ),
      );

      if (!delivered) {
        yield* sql`DELETE FROM requests WHERE id = ${message.id}`.pipe(
          orDieSql,
        );

        return yield* new NotDelivered({
          message:
            "Can't reach the server just now. Try again in a few minutes.",
        });
      }

      yield* PubSub.publish(arrived, message);

      return message;
    });

    const announce = Effect.fnUntraced(function* (
      token: AccessToken,
      input: Reply,
    ) {
      if (input.announce === false) return "not-asked";

      if (token.person === undefined) return "no-person";

      const speakers = (yield* infra.settings()).speakers ?? [];

      if (speakers.length === 0) return "no-speaker";

      const { hour } = DateTime.toParts(
        DateTime.setZone(yield* DateTime.now, config.zone),
      );

      if (hour < quietUntil || hour >= quietFrom) return "night";

      if (Option.getOrUndefined(yield* home.state(token.person)) !== "home")
        return "away";

      return (yield* home.announce(spoken(token.name, input.text), speakers))
        ? "announced"
        : "failed";
    });

    const reply = Effect.fn("Requests.reply")(function* (input: Reply) {
      const asked = yield* sql<Row>`SELECT * FROM requests
        WHERE id = ${input.request} AND author = 'person'`.pipe(orDieSql);

      const thread = asked[0]?.thread;

      const token = thread === undefined ? undefined : yield* tokenOf(thread);

      // A revoked token has nobody left to answer
      if (token === undefined)
        return yield* new RequestNotFound({ request: input.request });

      const message = yield* write({
        thread: token.id,
        from: "general",
        text: input.text,
        ...(input.work !== undefined && { work: input.work }),
      });

      yield* PubSub.publish(arrived, message);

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

      const announced: Replied["announced"] = yield* announce(token, input);

      return { message, phones, announced } satisfies Replied;
    });

    return Service.of({
      list,
      changes,
      send,
      reply,
      home: () => home.home,
    });
  }),
);
