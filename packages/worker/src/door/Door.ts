/**
 * The `Door` port's implementation: sending and withdrawing through this
 * machine's Plannotator Inbox with `plannotator inbox call`. A send posts with
 * its key as the `idempotency_key`, so one repeated after a dropped link posts
 * once, and a reply into a thread goes under the thread's latest message. A
 * withdraw is a one-line reply with the reason that supersedes the message's
 * open questions; a thread or message the Inbox no longer has is success. The
 * command missing, failing or the Inbox not running is `InboxUnreachable`.
 */
import type {
  InboxSent,
  InboxWithdraw,
  KeyedInboxSend,
} from "@upkeep/api/channel";
import { InboxSent as InboxSentSchema } from "@upkeep/api/channel";
import { InboxUnreachable } from "@upkeep/api/inbox/Schema";
import { Effect, Layer, Schema } from "effect";
import { WorkerConfig } from "../runtime/Config.ts";
import { Identity } from "../runtime/Hello.ts";
import { Door } from "../runtime/Ports.ts";
import { make as makePlannotator, PlannotatorFailed } from "./Plannotator.ts";

export const DoorConfig = Schema.Struct({
  /** The folder the Inbox files Upkeep's threads under; the worker's own by default. */
  project: Schema.optionalKey(Schema.NonEmptyString),
});

const Sent = Schema.Struct({
  message_id: Schema.String,
  thread_id: Schema.String,
});

const Latest = Schema.Struct({
  thread: Schema.Struct({
    messages: Schema.Array(Schema.Struct({ id: Schema.String })),
  }),
});

const Done = Schema.Json;

const decodeSent = Schema.decodeUnknownEffect(InboxSentSchema);

/** What the Inbox says when the thread or message isn't there to write to. */
const missing =
  /not[ _]?found|no such|unknown (thread|message)|does(n't| not) exist|invalid_supersedes/i;

export const layer = Layer.effect(
  Door,
  Effect.gen(function* () {
    const identity = yield* Identity;
    const config = yield* WorkerConfig;
    const { project } = yield* config.section("door", DoorConfig);
    const { call } = yield* makePlannotator(project);

    const unreachable = (error: PlannotatorFailed) =>
      new InboxUnreachable({ door: identity.machine, message: error.message });

    const base = (input: KeyedInboxSend) => ({
      body: input.send.body,
      idempotency_key: input.key,
    });

    const latest = (thread: string) =>
      call("read_thread", { thread_id: thread, limit: 1 }, Latest).pipe(
        Effect.flatMap((read) => {
          const newest = read.thread.messages.at(-1);

          return newest === undefined
            ? Effect.fail(
                new PlannotatorFailed({
                  message: `Thread ${thread} has no message to reply under`,
                }),
              )
            : Effect.succeed(newest.id);
        }),
      );

    const send = (
      input: KeyedInboxSend,
    ): Effect.Effect<InboxSent, InboxUnreachable> =>
      Effect.gen(function* () {
        const target = input.send;

        const where =
          "subject" in target
            ? {
                subject: target.subject,
                ...(target.replyTo !== undefined && {
                  reply_to: target.replyTo,
                }),
              }
            : { reply_to: target.replyTo ?? (yield* latest(target.thread)) };

        const sent = yield* call(
          "send_message",
          { ...base(input), ...where },
          Sent,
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
        idempotency_key: `withdraw:${input.message}`,
      };

      const attempt = (extra: Record<string, string>) =>
        call("send_message", { ...note, ...extra }, Done);

      return attempt({ supersedes: input.message }).pipe(
        Effect.catchIf(
          (error) => error.code === "invalid_supersedes",
          () => attempt({}),
        ),
        Effect.catchIf(
          (error) => missing.test(`${error.code ?? ""} ${error.message}`),
          () => Effect.void,
        ),
        Effect.asVoid,
        Effect.mapError(unreachable),
      );
    };

    return Door.of({ send, withdraw });
  }),
);
