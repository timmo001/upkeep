/**
 * The `Door` port's implementation: sending and withdrawing through this
 * machine's Plannotator Inbox with `plannotator inbox call`. A send posts with
 * its key as the `idempotency_key`, so one repeated after a dropped link posts
 * once, and a reply into a thread goes under the thread's first message (its
 * id), the same on every retry, which the Inbox needs to accept a repeated key. A
 * new thread for a coordinator, not about one session, is filed under the
 * folder of the coordinator's current session (its scratch project) when that
 * session is on this machine, else the worker's own. A
 * withdraw is a one-line reply with the reason that supersedes the message's
 * open questions, including one he has picked on but not sent (the refusal's
 * `<message id>/<key>@<n>` ids replace the picks, sent instead of the message
 * id along with the plain `<message id>/<key>` of the questions still open,
 * and a changed pick takes the old id's place); a thread or message the
 * Inbox no longer has is success. A thread he archived by hand gets no line
 * (it is read first), and one he archives between that read and the line is
 * archived again, as the line brings it back, while the line is still its
 * newest message. When the withdraw closes its thread's last card the thread
 * is marked read and archived after the line (`plannotator inbox threads read`
 * and `archive`; `resolve_message` in an Inbox without them), and only an
 * answer of `archived` counts: anything else is logged and tried again,
 * without a second line. A thread of other work is marked read and stays
 * (`read`, the thread's permission cards) when the closing line is its newest
 * message and the agents' messages new to him, as the window's thread route
 * counts them (`GET /api/inbox/threads/<id>`), are all those cards and the
 * lines that closed them; a route that doesn't answer leaves it unread. A
 * thread where a question or action item waits on him, other than the card
 * being closed in its own thread, is neither archived nor marked read. A line
 * already there is only taken as written when it's Upkeep's and the card is no
 * longer open. The command missing, failing or the Inbox not running is
 * `InboxUnreachable`.
 *
 * A send for a held review item that has a saved diff goes as a guided
 * review (`submit_guide`, `review: true`) of that diff instead, under the same
 * key and place; the card is sent when the Inbox refuses the guide.
 *
 * Since Plannotator 0.29.48 a question already asked in its thread isn't
 * posted (`posted: false`, kind `repeat`). When that earlier card is still
 * open the send returns its message, so the held item is marked sent with it
 * and one answer settles every item sharing it; when it was answered the
 * question goes again into a new thread. A held-back `look` fails the send.
 */
import type {
  InboxSent,
  InboxWithdraw,
  KeyedInboxSend,
} from "@upkeep/api/channel";
import { InboxSent as InboxSentSchema } from "@upkeep/api/channel";
import { InboxUnreachable } from "@upkeep/api/inbox/Schema";
import type { CoordinatorId, HeldId } from "@upkeep/api/ids";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
import {
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Schema,
} from "effect";
import { folder as stateFolder } from "../cutoff/Guard.ts";
import { WorkerConfig } from "../runtime/Config.ts";
import { Identity } from "../runtime/Hello.ts";
import { Door } from "../runtime/Ports.ts";
import { guideOf } from "./Guide.ts";
import { make as makePlannotator, PlannotatorFailed } from "./Plannotator.ts";

export const DoorConfig = Schema.Struct({
  /** The folder the Inbox files Upkeep's threads under; the worker's own by default. */
  project: Schema.optionalKey(Schema.NonEmptyString),
});

const Sent = Schema.Struct({
  message_id: Schema.String,
  thread_id: Schema.String,
  url: Schema.optionalKey(Schema.String),
});

/** A question the Inbox held back as one already asked in its thread (`kind: "repeat"`), or a merge after a look he approved (`"look"`): nothing was posted. */
const HeldBack = Schema.Struct({
  posted: Schema.Literal(false),
  thread_id: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.String),
  asked_before: Schema.optionalKey(Schema.Array(Schema.String)),
});

const Posted = Schema.Union([Sent, HeldBack]);

/** The cards of a thread with the state of each question, the ones outside the window listed on the thread with the message that asked them. */
const Cards = Schema.Struct({
  thread: Schema.Struct({
    messages: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        questions: Schema.optionalKey(
          Schema.Array(
            Schema.Struct({ key: Schema.String, state: Schema.String }),
          ),
        ),
      }),
    ),
    questions: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          message_id: Schema.optionalKey(Schema.String),
          key: Schema.String,
          state: Schema.String,
        }),
      ),
    ),
  }),
});

/** A draft he hasn't sent is still open. */
const openStates = new Set(["open", "picked"]);

const subjectOf = (body: string) => {
  const line = body
    .split("\n")
    .map((each) => each.replace(/^#+\s*/, "").trim())
    .find((each) => each !== "");

  return (line ?? "Question").slice(0, 100);
};

const Done = Schema.Json;

const decodeSent = Schema.decodeUnknownEffect(InboxSentSchema);

const Questions = Schema.Array(
  Schema.Struct({
    state: Schema.String,
    message_id: Schema.optionalKey(Schema.String),
  }),
);

/** A thread as a read of its newest messages shows it: when he archived it, those messages, and the questions still open on older ones. */
const Thread = Schema.Struct({
  thread: Schema.Struct({
    resolved_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
    open_questions: Schema.optionalKey(Questions),
    messages: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        created_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
        author: Schema.optionalKey(
          Schema.Struct({
            kind: Schema.String,
            name: Schema.optionalKey(Schema.NullOr(Schema.String)),
          }),
        ),
        questions: Schema.optionalKey(Questions),
        reply_to: Schema.optionalKey(Schema.NullOr(Schema.String)),
        body: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  }),
});

/** How many of a thread's newest messages are read, enough to find a closing line written on an earlier try. */
const recent = 20;

interface ThreadState {
  /** When it was archived, if it has been. */
  readonly resolvedAt: number | undefined;
  /** Its newest messages, oldest first. */
  readonly messages: ReadonlyArray<{
    readonly id: string;
    readonly at: number;
    readonly person: boolean;
    /** Who the Inbox says wrote it. */
    readonly name: string | undefined;
    readonly replyTo: string | undefined;
    readonly body: string | undefined;
  }>;
  /** The messages with a question, or an action item, that waits on him. */
  readonly open: ReadonlyArray<string>;
}

/** Whether something in the thread waits on him, in any message but `card`. */
const waits = ({ open }: ThreadState, card?: string) =>
  open.some((id) => id !== card);

/** Whether nothing was written since it was archived. */
const archived = ({ resolvedAt, messages }: ThreadState) =>
  resolvedAt !== undefined && resolvedAt >= (messages.at(-1)?.at ?? NaN);

/** Whether it was archived just before this line was written, which brought it back, and nothing is newer than the line. */
const broughtBack = ({ resolvedAt, messages }: ThreadState, line: string) => {
  const before = messages.at(-2);
  const written = messages.at(-1);

  return (
    resolvedAt !== undefined &&
    before !== undefined &&
    written?.id === line &&
    resolvedAt >= before.at &&
    resolvedAt < written.at
  );
};

/** What `inbox threads read` and `archive` answer, as far as the door reads it. */
const Changed = Schema.Struct({
  thread: Schema.Struct({ state: Schema.String }),
});

/** A thread as the Inbox's window shows it: how many of the agents' newest messages are new to him, and the messages. */
const Shown = Schema.Struct({
  row: Schema.Struct({ unseen: Schema.Int }),
  thread: Schema.Struct({
    messages: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        seq: Schema.Int,
        author: Schema.Struct({ kind: Schema.String }),
        idempotency_key: Schema.optionalKey(Schema.NullOr(Schema.String)),
        /** Set while the Inbox doesn't count it as new yet. */
        alert_held_until: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  }),
});

type ShownMessage = (typeof Shown.Type)["thread"]["messages"][number];

/** Whether it's one of these permission cards, or a line that closed one. */
const ofCards = (cards: ReadonlyArray<string>) => (message: ShownMessage) => {
  const [kind, closed = ""] = (message.idempotency_key ?? "").split(":");

  return (
    cards.includes(message.id) ||
    (kind === "withdraw" && cards.includes(closed))
  );
};

/** What an Inbox from before `inbox threads` says to it. */
const noThreadCommands = /Unknown (inbox option|threads command)/;

/** What the Inbox says when the thread or message isn't there to write to. */
const missing =
  /not[ _]?found|no such|unknown (thread|message)|does(n't| not) exist|invalid_supersedes/i;

const gone = (error: PlannotatorFailed) =>
  missing.test(`${error.code ?? ""} ${error.message}`);

/** Every `<message id>/<key>@<n>` id that Plannotator's refusal of a card he has picked on gives for replacing a pick on purpose. */
const revisionIds = /\["([^"\]]+\/[^"\]]+@\d+)"\]/g;

/** The `<message id>/<key>` of a question, from either form of its id. */
const questionOf = (id: string) => id.split("@")[0] ?? id;

/** Who the Inbox says a message is from when no one else is named; without it, "Script". */
const sender = "Upkeep";

/** How many refusals of one picked card a withdrawal follows. */
const maxTries = 12;

/** What a guided review's message says about answering it. */
const guideNote =
  "Approve to go ahead, or Send feedback to send it back with your comments. To drop it, use Decisions in the dashboard.";

export const layer = Layer.effect(
  Door,
  Effect.gen(function* () {
    const identity = yield* Identity;
    const config = yield* WorkerConfig;
    const coordinators = yield* Coordinators.Service;
    const sessions = yield* Sessions.Service;
    const held = yield* Held;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { project } = yield* config.section("door", DoorConfig);
    const { call, command, shown } = yield* makePlannotator(project);

    const unreachable = (error: PlannotatorFailed) =>
      new InboxUnreachable({ door: identity.machine, message: error.message });

    /** A send's page as a file on this machine, for the Inbox to attach. */
    const attached = (page: NonNullable<KeyedInboxSend["send"]["page"]>) =>
      Effect.gen(function* () {
        const directory = path.join(yield* stateFolder, "reports");
        const file = path.join(directory, page.name);

        // Loaded only for a page: run from source, its assets are read by a
        // macro as it loads, which never finishes in a Tear host
        const { render } = yield* Effect.promise(
          () => import("@upkeep/report-page"),
        );

        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(
          file,
          render({
            id: page.name,
            title: page.title,
            markdown: page.markdown,
          }),
        );

        return file;
      }).pipe(
        Effect.provideService(Path.Path, path),
        Effect.mapError(
          (error) =>
            new InboxUnreachable({
              door: identity.machine,
              message: `The page ${page.name} couldn't be written: ${error.message}`,
            }),
        ),
      );

    const stateOf = (thread: string) =>
      call("read_thread", { thread_id: thread, limit: recent }, Thread).pipe(
        Effect.map(({ thread: found }): ThreadState => ({
          resolvedAt:
            found.resolved_at == null
              ? undefined
              : Date.parse(found.resolved_at),
          messages: found.messages.map((each) => ({
            id: each.id,
            at: Date.parse(each.created_at ?? ""),
            person: each.author?.kind === "person",
            name: each.author?.name ?? undefined,
            replyTo: each.reply_to ?? undefined,
            body: each.body?.trim(),
          })),
          open: [
            ...found.messages.flatMap((each) =>
              (each.questions ?? []).map(({ state }) => ({
                state,
                message_id: each.id,
              })),
            ),
            ...(found.open_questions ?? []),
          ].flatMap((question) =>
            openStates.has(question.state) ? [question.message_id ?? ""] : [],
          ),
        })),
      );

    /** Where the coordinator is working now: the folder its threads are filed under. Nothing when it has no session, the session is on another machine (its folder isn't one here) or the server can't say. */
    const homeOf = (coordinator: CoordinatorId) =>
      coordinators.get({ coordinator }).pipe(
        Effect.flatMap(({ session }) =>
          session === undefined
            ? Effect.succeed(undefined)
            : sessions
                .get({ session })
                .pipe(
                  Effect.map((found) =>
                    found.machine === identity.machine
                      ? found.directory
                      : undefined,
                  ),
                ),
        ),
        Effect.orElseSucceed(() => undefined),
      );

    const base = (input: KeyedInboxSend) => ({
      body: input.send.body,
      idempotency_key: input.key,
      agent_name: input.send.agentName ?? sender,
    });

    /** The guided review of a held review item's change, when it has a saved diff and this machine's Inbox takes it. */
    const guided = (id: HeldId) =>
      Effect.gen(function* () {
        const [item, detail] = yield* Effect.all([
          held.get({ held: id }),
          held.detail({ held: id }),
        ]);

        if (item.kind !== "review" || detail === null) return undefined;

        const made = guideOf(detail, item.title);

        return made === undefined
          ? undefined
          : {
              ...made,
              body:
                detail.explained?.message ??
                `${item.summary}\n\n${guideNote}`.trim(),
            };
      }).pipe(Effect.orElseSucceed(() => undefined));

    const send = (
      input: KeyedInboxSend,
    ): Effect.Effect<InboxSent, InboxUnreachable> =>
      Effect.gen(function* () {
        const target = input.send;

        // A new thread for a coordinator that isn't about one session is
        // filed under the coordinator's own folder, not this worker's
        const home =
          "subject" in target &&
          target.coordinator !== undefined &&
          target.session === undefined
            ? yield* homeOf(target.coordinator)
            : undefined;

        // The thread's id is its first message's, and the Inbox refuses a
        // key reused with another `reply_to`, so a reply into a thread goes
        // under that message: the same on every retry, whatever has been
        // posted since.
        const where =
          "subject" in target
            ? {
                subject: target.subject,
                ...(target.replyTo !== undefined && {
                  reply_to: target.replyTo,
                }),
                ...(home !== undefined && { project_path: home }),
              }
            : { reply_to: target.replyTo ?? target.thread };

        const guide =
          target.held === undefined ? undefined : yield* guided(target.held);

        const files =
          target.page === undefined
            ? {}
            : { attachments: [yield* attached(target.page)] };

        // The Inbox holds back a question already asked in its thread. A
        // card still open there is shared: this send's message is that one,
        // and one answer settles both items. One already answered is asked
        // again in a thread of its own.
        const plain = Effect.gen(function* () {
          const answer = yield* call(
            "send_message",
            { ...base(input), ...where, ...files },
            Posted,
          );

          if ("message_id" in answer) return answer;

          const thread =
            answer.thread_id ?? ("thread" in target ? target.thread : "");

          const before = answer.asked_before ?? [];

          const refuse = (why: string) =>
            new PlannotatorFailed({
              message: `plannotator inbox call send_message held the question back as asked already (${answer.kind ?? "repeat"}): ${why}`,
              code: "asked_before",
            });

          if (answer.kind !== "repeat" || thread === "" || before.length === 0)
            return yield* refuse(before.join(", ") || "no earlier card named");

          const read = yield* call(
            "read_thread",
            { thread_id: thread, limit: 100, include_resolved: true },
            Cards,
          );

          const states = before.flatMap((id) => {
            const [message = "", key = ""] = id.split("/");

            const state =
              read.thread.messages
                .find((each) => each.id === message)
                ?.questions?.find((each) => each.key === key)?.state ??
              read.thread.questions?.find(
                (each) => each.message_id === message && each.key === key,
              )?.state;

            return state === undefined ? [] : [{ message, state }];
          });

          if (states.length === 0)
            return yield* refuse(`${before.join(", ")} isn't in the thread`);

          const open = states.find((each) => openStates.has(each.state));

          if (open !== undefined)
            return { message_id: open.message, thread_id: thread };

          return yield* call(
            "send_message",
            {
              body: target.body,
              idempotency_key: `${input.key}:again`,
              subject: subjectOf(target.body),
              agent_name: target.agentName ?? sender,
            },
            Sent,
          );
        });

        // A guided review's verdict comes back as the reply that answers the
        // item; the card is the way when the Inbox refuses the guide
        const sent =
          guide === undefined
            ? yield* plain
            : yield* call(
                "submit_guide",
                {
                  guide: guide.guide,
                  patch: guide.patch,
                  review: true,
                  body: guide.body,
                  idempotency_key: input.key,
                  agent_name: target.agentName ?? sender,
                  ...where,
                },
                Sent,
              ).pipe(
                Effect.catchIf(
                  (error) =>
                    error.code === "invalid_guide" ||
                    error.code === "validation_error",
                  () => plain,
                ),
              );

        return yield* decodeSent({
          thread: sent.thread_id,
          message: sent.message_id,
          ...("url" in sent && sent.url !== undefined && { url: sent.url }),
        }).pipe(Effect.orDie);
      }).pipe(
        Effect.mapError((error) => {
          if (Predicate.isTagged(error, "InboxUnreachable")) return error;

          return "thread" in input.send && gone(error)
            ? new InboxUnreachable({
                door: identity.machine,
                message: error.message,
                threadMissing: true,
              })
            : unreachable(error);
        }),
      );

    const withdraw = (
      input: InboxWithdraw,
    ): Effect.Effect<void, InboxUnreachable> => {
      const note = {
        body: input.reason.trim() === "" ? "No longer needed." : input.reason,
        reply_to: input.message,
        agent_name: sender,
      };

      // The Inbox refuses a key reused with other parameters, so the
      // reply without `supersedes` has a key of its own.
      const attempt = (extra: {
        idempotency_key: string;
        supersedes?: Array<string>;
      }) => call("send_message", { ...note, ...extra }, Sent);

      // A card he has picked on but not sent is refused with the
      // `<message>/<key>@<n>` ids that replace each picked question on
      // purpose, which is what a withdrawal is: his pick is then never sent,
      // and the line says why. The message's own id is refused while any
      // question is picked, so the message goes again with the id of every
      // question the refusal names instead: the `@<n>` one for a picked
      // question, the plain `<message>/<key>` for one still open. A refusal
      // giving a newer id for a question already named, because he changed his
      // pick meanwhile, takes the old id's place.
      const named = (current: ReadonlyArray<string>, refusal: string) => {
        const next = new Map(current.map((id) => [questionOf(id), id]));

        const own = new RegExp(`${input.message}/([\\w-]+)`, "g");

        for (const [whole] of refusal.matchAll(own))
          if (!next.has(whole)) next.set(whole, whole);

        for (const [, id = ""] of refusal.matchAll(revisionIds))
          if (id.startsWith(`${input.message}/`)) next.set(questionOf(id), id);

        const ids = [...next.values()];

        return ids.length === current.length &&
          ids.every((id, at) => id === current[at])
          ? undefined
          : ids;
      };

      const replacing = (
        ids: ReadonlyArray<string>,
        tries: number,
      ): Effect.Effect<typeof Sent.Type, PlannotatorFailed> =>
        attempt({
          idempotency_key: `withdraw:${input.message}:${ids.join(",")}`,
          supersedes: [...ids],
        }).pipe(
          Effect.catchIf(
            (error) =>
              error.code === "invalid_supersedes" &&
              tries < maxTries &&
              named(ids, error.message) !== undefined,
            (error) => replacing(named(ids, error.message) ?? ids, tries + 1),
          ),
        );

      const resolve = (resolved: boolean) =>
        call(
          "resolve_message",
          { message_id: input.thread, resolved },
          Done,
        ).pipe(Effect.asVoid);

      // An Inbox without `inbox threads` archives with `resolve_message`, and
      // only once: one already archived is reopened first
      const resolveAway = (again: boolean) =>
        (again
          ? resolve(false).pipe(Effect.andThen(resolve(true)))
          : resolve(true)
        ).pipe(Effect.catchIf(gone, () => Effect.void));

      const change = (verb: "read" | "unread" | "archive") =>
        command(
          `inbox threads ${verb}`,
          ["inbox", "threads", verb, input.thread, "--json"],
          Changed,
        );

      // A failure is logged: the server tries the withdrawal again and says
      // nothing
      const tried = <A>(
        what: string,
        attempted: Effect.Effect<A, PlannotatorFailed>,
      ) =>
        attempted.pipe(
          Effect.catchIf(
            (error) => error.code === "thread_not_found",
            () => Effect.void,
          ),
          Effect.tapError((error) =>
            Effect.logWarning(
              `The Inbox thread ${input.thread} wasn't ${what}, and will be tried again: ${error.message}`,
            ),
          ),
          Effect.mapError(unreachable),
        );

      // Marked read and archived, done only when the answer says so
      const putAway = (again: boolean): Effect.Effect<void, InboxUnreachable> =>
        tried(
          "archived",
          change("read").pipe(
            // An archived thread with nothing new refuses a read
            Effect.catchIf(
              (error) => error.code === "thread_resolved",
              () => Effect.void,
            ),
            Effect.andThen(change("archive")),
            Effect.flatMap(({ thread }) =>
              thread.state === "archived"
                ? Effect.void
                : Effect.fail(
                    new PlannotatorFailed({
                      message: `plannotator inbox threads archive left the thread ${thread.state}`,
                    }),
                  ),
            ),
            Effect.catchIf(
              (error) => noThreadCommands.test(error.message),
              () => resolveAway(again),
            ),
          ),
        );

      // A thread of other work is marked read, and stays, only when the closing
      // line is its newest message and all that's new to him is these cards
      // and the lines that closed them. Anything it can't tell leaves it unread
      const readOver = (cards: ReadonlyArray<string>, closing: string) =>
        Effect.gen(function* () {
          const before = yield* shown(input.thread, Shown);

          if (Option.isNone(before)) return;

          const { row, thread } = before.value;

          const messages = thread.messages.toSorted(
            (left, right) => left.seq - right.seq,
          );

          const newest = messages.at(-1);

          const counted = messages.filter(
            (each) =>
              each.author.kind === "agent" && each.alert_held_until == null,
          );

          if (
            newest?.id !== closing ||
            row.unseen === 0 ||
            row.unseen > counted.length ||
            !counted.slice(-row.unseen).every(ofCards(cards))
          )
            return;

          yield* change("read");

          // One written in between was marked read with them
          const after = yield* shown(input.thread, Shown);

          if (
            Option.isSome(after) &&
            after.value.thread.messages.some(
              (each) => each.author.kind === "agent" && each.seq > newest.seq,
            )
          )
            yield* change("unread");
        }).pipe(
          // An older Inbox has nothing that only marks read, and one he
          // archived refuses it
          Effect.catchIf(
            (error) =>
              noThreadCommands.test(error.message) ||
              error.code === "thread_resolved",
            () => Effect.void,
          ),
        );

      // The thread was the last card's: it's archived after the line that
      // closes it. One of other work stays where it is, marked read when
      // there's nothing else new in it, unless he archived it between the read
      // and the line, which then brings it back. A question still waiting on
      // him keeps either as it is, unread
      const settle = (
        closing: string,
      ): Effect.Effect<void, InboxUnreachable | PlannotatorFailed> =>
        stateOf(input.thread).pipe(
          Effect.flatMap((now) => {
            const again = now.resolvedAt !== undefined;

            const own = input.archive === true;

            // The card being closed may not stop its own thread going away
            if (waits(now, own ? input.message : undefined)) return Effect.void;

            if (own) return archived(now) ? Effect.void : putAway(again);

            if (broughtBack(now, closing)) return putAway(again);

            return input.read === undefined
              ? Effect.void
              : tried("marked read", readOver(input.read, closing));
          }),
        );

      const close = attempt({
        idempotency_key: `withdraw:${input.message}`,
        supersedes: [input.message],
      }).pipe(
        Effect.catchIf(
          (error) =>
            error.code === "invalid_supersedes" &&
            named([], error.message) !== undefined,
          (error) => replacing(named([], error.message) ?? [], 1),
        ),
        // Nothing more can be superseded: say what happened in a line of its
        // own, as the card is left for him to answer
        Effect.catchIf(
          (error) => error.code === "invalid_supersedes",
          () => attempt({ idempotency_key: `withdraw:${input.message}:plain` }),
        ),
        Effect.flatMap(({ message_id }) => settle(message_id)),
      );

      // A thread he archived by hand stays archived: it gets no line, as its
      // questions are closed already, and nothing is archived again. A line
      // written on an earlier try isn't written twice: after a picked card its
      // key was another, and the Inbox would post this one as new. It's only
      // taken as written when it's Upkeep's and the card is no longer open
      return stateOf(input.thread).pipe(
        Effect.flatMap((before) => {
          if (archived(before)) return Effect.void;

          const written = before.open.includes(input.message)
            ? undefined
            : before.messages.find(
                (each) =>
                  !each.person &&
                  each.name === sender &&
                  each.replyTo === input.message &&
                  each.body === note.body.trim(),
              );

          return written === undefined ? close : settle(written.id);
        }),
        Effect.asVoid,
        Effect.catchTag("PlannotatorFailed", (error) =>
          gone(error) ? Effect.void : Effect.fail(unreachable(error)),
        ),
      );
    };

    return Door.of({ send, withdraw });
  }),
);
