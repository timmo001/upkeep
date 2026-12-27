/**
 * The Requests service over SQL: a thread of messages for each light token and
 * one the user's own pages share (`thread.ts`), a coordinator woken with each
 * new request and the files attached to it (`Files.ts`), and each reply sent
 * back to the person's thread and phones. The user's own, light users' and
 * speakers' all go to the coordinator Settings picks, General when none. A light
 * user's reply is also announced on the speakers Settings names when the person
 * is home between 08:00 and 21:00 in the server's zone; the user's never is. A
 * request spoken to a speaker is
 * different: that speaker waits for the reply and says it, so it's announced
 * there, and only there, when it comes too late for that, in the same hours.
 * Starting from scratch marks what's in a thread as cleared: it's kept, but
 * neither the page nor a coordinator is given it again. A send waits
 * `patience`, so a caller always gets an answer (`handOver`). An open message
 * is sent with where it's got to, and again each time that changes
 * (`tracker.ts`); none of it is stored.
 */
import { CurrentCaller } from "@upkeep/api/auth";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import type { RequestFile } from "@upkeep/api/files";
import { CoordinatorId, RequestId } from "@upkeep/api/ids";
import type { AccessToken } from "@upkeep/api/infra/Schema";
import { Service as Infra } from "@upkeep/api/infra/Service";
import * as Log from "@upkeep/api/log/Service";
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
  Duration,
  Effect,
  Fiber,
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
import { plainWords } from "./speech.ts";
import { envelope } from "./envelope.ts";
import { Files } from "./Files.ts";
import { HomeAssistant } from "./HomeAssistant.ts";
import { spoken } from "./spoken.ts";
import { threadFor, userThread } from "./thread.ts";
import { followStatuses } from "./tracker.ts";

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
  readonly coordinator: string | null;
  readonly spoken: string | null;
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
    ...(row.author !== "person" && {
      coordinator: row.coordinator ?? general,
    }),
    text: row.text,
    at: row.at,
    ...(row.work !== null && { work: row.work }),
    ...(suggestions !== undefined && { suggestions }),
    ...(row.reply_to !== null && { replyTo: row.reply_to }),
    ...(row.interim === 1 && { interim: true }),
    ...(files !== undefined && { files }),
    ...(row.spoken !== null && { spoken: row.spoken }),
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

/** Who every request goes to when Settings picks nobody. */
const general = CoordinatorId.make("general");

/** How much of the thread a coordinator is given with a new request. */
const earlierLimit = 10;

/** How long a send waits for its turn and the handover together. */
const patience = Duration.seconds(20);

/** What the thread says when a message that may have arrived didn't. */
const lostText =
  "That didn't get through. Please send it again in a few minutes.";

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
    const log = yield* Log.Service;

    // Two requests at once must not each start a coordinator a session, and a
    // coordinator's queue never holds up another's
    const queues = new Map<CoordinatorId, Semaphore.Semaphore>();

    const queueOf = (coordinator: CoordinatorId) => {
      const found = queues.get(coordinator) ?? Semaphore.makeUnsafe(1);
      queues.set(coordinator, found);

      return found;
    };

    // Retired or unknown choices the Log has been told about
    const told = new Set<CoordinatorId>();

    /** Who answers requests now, the user's own included. */
    const homeCoordinator = Effect.gen(function* () {
      const { homeCoordinator: chosen } = yield* infra.settings();

      if (chosen === undefined) return general;

      const found = (yield* coordinators.list()).find(
        (each) => each.id === chosen,
      );

      if (found?.state === "active") return chosen;

      if (!told.has(chosen)) {
        told.add(chosen);
        yield* log.append({
          kind: "system",
          text: `Requests from home and your messages on Just ask go to General: ${found === undefined ? `there's no coordinator called ${chosen}` : `${found.name} is retired`}. Choose another in Settings.`,
          notable: true,
          level: "warn",
        });
      }

      return general;
    });

    yield* hooks.registerHome(homeCoordinator);

    // What outlives the call that started it
    const service = yield* Effect.scope;

    const changed = yield* Effect.acquireRelease(
      PubSub.unbounded<Change>(),
      PubSub.shutdown,
    );

    const arrived = (message: Message) =>
      PubSub.publish(changed, {
        thread: message.thread,
        message: Option.some(message),
      });

    // Requests whose handover isn't over, so no status sends one early
    const sending = new Set<RequestId>();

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
        ? Effect.map(caller, (found) => threadFor(found))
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

    const tracker = yield* followStatuses({
      sending,
      publish: Effect.fnUntraced(function* (thread, request, status) {
        const found = (yield* read(thread)).find((each) => each.id === request);

        if (found === undefined) return;

        yield* arrived(status === undefined ? found : { ...found, status });
      }),
    });

    const write = Effect.fnUntraced(function* (
      input: Omit<Message, "id" | "at">,
      coordinator: CoordinatorId,
    ) {
      const id = RequestId.make(yield* newId("req"));
      const at = yield* DateTime.now;
      const { suggestions: given, ...rest } = input;

      const suggestions =
        given === undefined || given.length === 0 ? undefined : given;

      yield* sql`INSERT INTO requests (id, thread, author, text, at, work, suggestions, reply_to, interim, satellite, area, conversation, coordinator, spoken)
        VALUES (${id}, ${input.thread}, ${input.from}, ${input.text}, ${DateTime.formatIso(at)}, ${input.work ?? null}, ${suggestions === undefined ? null : encodeSuggestions(suggestions)}, ${input.replyTo ?? null}, ${input.interim === true ? 1 : 0}, ${input.satellite ?? null}, ${input.area ?? null}, ${input.conversation ?? null}, ${coordinator}, ${input.spoken ?? null})`.pipe(
        orDieSql,
      );

      return {
        ...rest,
        id,
        at,
        ...(suggestions !== undefined && { suggestions }),
      } satisfies Message;
    });

    /** The coordinator's session gets the message and its files, started for it when none can take it. */
    const deliver = (
      coordinator: CoordinatorId,
      message: string,
      sent: ReadonlyArray<RequestFile>,
    ) => {
      const files =
        sent.length === 0 ? {} : { files: sent.map((file) => file.id) };

      return hooks
        .wake({
          coordinator,
          reason: "ask",
          message,
          startsFresh: true,
          ...files,
        })
        .pipe(
          Effect.flatMap((woken) =>
            woken
              ? Effect.succeed(true)
              : coordinators
                  .freshSession({
                    coordinator,
                    reason: "request",
                    handover: message,
                    ...files,
                  })
                  .pipe(Effect.as(true)),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning(
              `A request didn't reach ${coordinator}`,
              cause,
            ).pipe(Effect.as(false)),
          ),
        );
    };

    /** Forgets a message that didn't go, leaving its files to go with another. */
    const withdraw = Effect.fnUntraced(function* (request: RequestId) {
      yield* files.unbind(request);
      yield* sql`DELETE FROM requests WHERE id = ${request}`.pipe(orDieSql);
    });

    /** Says on the thread that a message it kept never reached its coordinator. */
    const sayLost = Effect.fnUntraced(function* (
      asked: Message,
      coordinator: CoordinatorId,
    ) {
      yield* arrived(
        yield* write(
          {
            thread: asked.thread,
            from: "general",
            coordinator,
            text: lostText,
            replyTo: asked.id,
            ...(asked.satellite !== undefined && {
              satellite: asked.satellite,
            }),
            ...(asked.area !== undefined && { area: asked.area }),
            ...(asked.conversation !== undefined && {
              conversation: asked.conversation,
            }),
          },
          coordinator,
        ),
      );
    });

    /**
     * Whether a kept message stands after its turn and the handover. Out of
     * time before its turn, the coordinator never gets it. Out of time once it
     * was being handed over, it may have arrived, so it stands, the handover
     * carries on, and if that fails the thread is told.
     */
    const handOver = Effect.fnUntraced(function* (
      asked: Message,
      coordinator: CoordinatorId,
      handover: Effect.Effect<boolean>,
    ) {
      let turn: "waiting" | "begun" | "missed" = "waiting";

      const handing = yield* queueOf(coordinator)
        .withPermits(1)(
          Effect.suspend(() => {
            if (turn === "missed") return Effect.succeed(false);

            turn = "begun";

            return handover;
          }),
        )
        .pipe(Effect.forkIn(service));

      const inTime = yield* Fiber.join(handing).pipe(
        Effect.timeoutOption(patience),
      );

      if (Option.isSome(inTime)) return inTime.value;

      if (turn === "waiting") {
        turn = "missed";
        yield* Fiber.interrupt(handing);

        return false;
      }

      yield* Fiber.join(handing).pipe(
        Effect.flatMap((delivered) =>
          delivered ? Effect.void : sayLost(asked, coordinator),
        ),
        Effect.forkIn(service),
      );

      return true;
    });

    const list = Effect.fn("Requests.list")(function* (input: Thread) {
      return yield* tracker.attach(yield* read(yield* threadOf(input.thread)));
    });

    const changes = (input: Thread) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const thread = yield* threadOf(input.thread);
          // Subscribed before the read, so nothing falls between them
          const next = yield* PubSub.subscribe(changed);
          const held = yield* tracker.attach(yield* read(thread));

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

    const keepAndDeliver = Effect.fnUntraced(function* (
      thread: string,
      token: AccessToken,
      input: Send,
    ) {
      const to = yield* homeCoordinator;

      const written = yield* write(
        {
          thread,
          from: "person",
          text: input.text,
          ...(input.satellite !== undefined && { satellite: input.satellite }),
          ...(input.area !== undefined && { area: input.area }),
          ...(input.conversation !== undefined && {
            conversation: input.conversation,
          }),
        },
        to,
      );

      sending.add(written.id);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => sending.delete(written.id)),
      );

      const attached = yield* files
        .bind({ thread, to: written.id, files: input.files ?? [] })
        .pipe(Effect.tapError(() => withdraw(written.id)));

      const message: Message =
        attached.length === 0 ? written : { ...written, files: attached };

      const { ownerName: owner, ownerPerson } = yield* infra.settings();

      // A full token is the user, whoever it was first paired for
      const person =
        token.scope !== "light" &&
        token.scope !== "home-assistant" &&
        input.satellite === undefined
          ? ownerPerson
          : token.person;

      const state =
        person === undefined
          ? Option.none<string>()
          : yield* home.state(person);

      const speaker =
        input.satellite === undefined
          ? undefined
          : {
              satellite: input.satellite,
              area: input.area,
              atHome: yield* home.atHome,
            };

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

      const delivered = yield* handOver(
        message,
        to,
        deliver(
          to,
          envelope({
            request: message.id,
            token,
            state,
            text: input.text,
            files: attached,
            owner,
            ownerPerson,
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

      sending.delete(message.id);
      yield* tracker.refresh;

      const [shown = message] = yield* tracker.attach([message]);

      // Not onto a screen started from scratch while the handover ran. The pass
      // above has sent one with a status already
      if (
        shown.status === undefined &&
        (yield* read(thread)).some((each) => each.id === message.id)
      )
        yield* arrived(shown);

      yield* tracker.poke;

      return shown;
    });

    const send = Effect.fn("Requests.send")(function* (input: Send) {
      const from = yield* caller;
      const thread = threadFor(from, input.satellite !== undefined);
      const token = yield* tokenOf(from.token);

      if (token === undefined)
        return yield* Effect.die("The caller's token is gone");

      // On its own fiber, so a caller that hangs up can't leave it half sent
      const sending = yield* keepAndDeliver(thread, token, input).pipe(
        Effect.scoped,
        Effect.forkIn(service),
      );

      return yield* Fiber.join(sending);
    });

    const fresh = Effect.fn("Requests.fresh")(function* () {
      const thread = threadFor(yield* caller);

      yield* sql`UPDATE requests SET cleared = 1
        WHERE thread = ${thread} AND cleared = 0`.pipe(orDieSql);

      yield* PubSub.publish(changed, { thread, message: Option.none() });
      yield* tracker.poke;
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

      return (yield* home.announce(reply.spoken ?? reply.text, [satellite]))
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

      // A token made full again keeps its person, and the user's isn't said aloud
      if (token.scope !== "light") return "not-asked";

      if (token.person === undefined) return "no-person";

      const speakers = (yield* infra.settings()).speakers ?? [];

      if (speakers.length === 0) return "no-speaker";

      if (yield* quiet) return "night";

      if (Option.getOrUndefined(yield* home.state(token.person)) !== "home")
        return "away";

      return (yield* home.announce(
        spoken(token.name, reply.spoken ?? reply.text),
        speakers,
      ))
        ? "announced"
        : "failed";
    });

    const reply = Effect.fn("Requests.reply")(function* (input: Reply) {
      const rows = yield* sql<Row>`SELECT * FROM requests
        WHERE id = ${input.request} AND author = 'person'`.pipe(orDieSql);

      const asked =
        rows[0] === undefined ? undefined : yield* messageOf(rows[0]);

      // The user's thread belongs to no one token
      const token =
        asked === undefined || asked.thread === userThread
          ? undefined
          : yield* tokenOf(asked.thread);

      // A revoked token has nobody left to answer
      if (
        asked === undefined ||
        (asked.thread !== userThread && token === undefined)
      )
        return yield* new RequestNotFound({ request: input.request });

      const coordinator = CoordinatorId.make(rows[0]?.coordinator ?? general);
      const ids = [...new Set(input.files ?? [])];

      // Sent again after a lost answer: say it went, rather than that it's gone
      const already =
        ids.length === 0
          ? undefined
          : (yield* read(asked.thread)).find(
              (each) =>
                each.replyTo === asked.id &&
                each.files?.some((file) => ids.includes(file.id)),
            );

      if (already !== undefined)
        return yield* new NotDelivered({
          refused: "no-file",
          message: `These files already went with your reply ${already.id} to this request, so nothing more was sent`,
        });

      // Made once, so the speakers and the phones say the same
      const words = plainWords({
        text: input.text,
        spoken: input.spoken,
        files: yield* files.refs(ids),
      });

      // The reply and its files together, or neither
      const message = yield* Effect.gen(function* () {
        const written = yield* write(
          {
            thread: asked.thread,
            from: "general",
            coordinator,
            text: input.text,
            ...(words !== input.text && { spoken: words }),
            replyTo: asked.id,
            ...(input.announce === false && { interim: true }),
            ...(input.work !== undefined && { work: input.work }),
            ...(input.suggestions !== undefined && {
              suggestions: input.suggestions,
            }),
            ...(asked.satellite !== undefined && {
              satellite: asked.satellite,
            }),
            ...(asked.area !== undefined && { area: asked.area }),
            ...(asked.conversation !== undefined && {
              conversation: asked.conversation,
            }),
          },
          coordinator,
        );

        if (ids.length === 0) return written;

        const bound = yield* files.bind({
          thread: (yield* caller).token,
          to: written.id,
          files: ids,
          moveTo: asked.thread,
        });

        return { ...written, files: bound };
      }).pipe(sql.withTransaction, Effect.catchTag("SqlError", Effect.die));

      yield* arrived(message);
      // The message it answers is sent again with its new status, or none
      yield* tracker.poke;

      const notification = {
        title: token?.scope === "light" ? "Reply" : "Upkeep replied",
        body: clipped(words),
        url: token === undefined ? "./?view=simple" : "./",
        urgent: true,
        active: true,
        key: `request:${message.id}`,
      };

      const phones =
        token === undefined
          ? yield* push.sendToUser({ notification })
          : yield* push.send({ token: token.id, notification });

      const announced: Replied["announced"] =
        token === undefined
          ? "not-asked"
          : yield* announce(token, asked, message);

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
