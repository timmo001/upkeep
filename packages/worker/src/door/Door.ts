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
 * archived again, as the line brings it back. When the withdraw closes its
 * thread's last card the thread is archived after the line
 * (`resolve_message`). The command missing, failing or the Inbox
 * not running is `InboxUnreachable`.
 *
 * A send for a held review item that has a saved diff goes as a guided
 * review (`submit_guide`, `review: true`) of that diff instead, under the same
 * key and place; the card is sent when the Inbox refuses the guide.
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
import { Effect, Layer, Schema } from "effect";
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
});

const Done = Schema.Json;

const decodeSent = Schema.decodeUnknownEffect(InboxSentSchema);

/** A thread as a read of it with `limit: 1` shows it: when he archived it, and its newest message. */
const Thread = Schema.Struct({
  thread: Schema.Struct({
    resolved_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
    messages: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        created_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  }),
});

interface ThreadState {
  /** When it was archived, if it has been. */
  readonly resolvedAt: number | undefined;
  /** When its newest message was written, and that message's id. */
  readonly lastAt: number;
  readonly newest: string | undefined;
}

/** Whether it is archived: a message written after it was archived brings it back. */
const archived = (state: ThreadState) =>
  state.resolvedAt !== undefined && state.resolvedAt >= state.lastAt;

/** What the Inbox says when the thread or message isn't there to write to. */
const missing =
  /not[ _]?found|no such|unknown (thread|message)|does(n't| not) exist|invalid_supersedes/i;

const gone = (error: PlannotatorFailed) =>
  missing.test(`${error.code ?? ""} ${error.message}`);

/** Every `<message id>/<key>@<n>` id that Plannotator's refusal of a card he has picked on gives for replacing a pick on purpose. */
const revisionIds = /\["([^"\]]+\/[^"\]]+@\d+)"\]/g;

/** The `<message id>/<key>` of a question, from either form of its id. */
const questionOf = (id: string) => id.split("@")[0] ?? id;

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
    const { project } = yield* config.section("door", DoorConfig);
    const { call } = yield* makePlannotator(project);

    const unreachable = (error: PlannotatorFailed) =>
      new InboxUnreachable({ door: identity.machine, message: error.message });

    const stateOf = (thread: string) =>
      call("read_thread", { thread_id: thread, limit: 1 }, Thread).pipe(
        Effect.map(({ thread: found }): ThreadState => {
          const newest = found.messages.at(-1);

          return {
            resolvedAt:
              found.resolved_at == null
                ? undefined
                : Date.parse(found.resolved_at),
            lastAt: Date.parse(newest?.created_at ?? ""),
            newest: newest?.id,
          };
        }),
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
              body: `${item.summary}\n\n${guideNote}`.trim(),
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

        const plain = call("send_message", { ...base(input), ...where }, Sent);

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
        }).pipe(Effect.orDie);
      }).pipe(Effect.mapError(unreachable));

    const withdraw = (
      input: InboxWithdraw,
    ): Effect.Effect<void, InboxUnreachable> => {
      const note = {
        body: input.reason.trim() === "" ? "No longer needed." : input.reason,
        reply_to: input.message,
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

      // The thread was the last card's: it's archived after the line that
      // closes it. The Inbox archives once: resolving a thread again changes
      // nothing, and a line written after it was archived brings it back, so
      // a thread he archived between the read and the line is reopened and
      // archived again, and one the line didn't bring back is left alone
      const settle = (
        closing: string,
      ): Effect.Effect<void, PlannotatorFailed> =>
        stateOf(input.thread).pipe(
          Effect.flatMap((now) => {
            if (now.resolvedAt === undefined)
              return input.archive === true ? resolve(true) : Effect.void;

            return now.resolvedAt < now.lastAt && now.newest === closing
              ? resolve(false).pipe(Effect.andThen(resolve(true)))
              : Effect.void;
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
      // questions are closed already, and nothing is archived again
      return stateOf(input.thread).pipe(
        Effect.flatMap((before) => (archived(before) ? Effect.void : close)),
        Effect.asVoid,
        Effect.catchIf(gone, () => Effect.void),
        Effect.mapError(unreachable),
      );
    };

    return Door.of({ send, withdraw });
  }),
);
