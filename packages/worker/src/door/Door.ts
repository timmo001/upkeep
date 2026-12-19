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
 * `<message id>/<key>@<n>` id is what replaces it); a thread or message the
 * Inbox no longer has is success. The command missing, failing or the Inbox
 * not running is `InboxUnreachable`.
 */
import type {
  InboxSent,
  InboxWithdraw,
  KeyedInboxSend,
} from "@upkeep/api/channel";
import { InboxSent as InboxSentSchema } from "@upkeep/api/channel";
import { InboxUnreachable } from "@upkeep/api/inbox/Schema";
import type { CoordinatorId } from "@upkeep/api/ids";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as Sessions from "@upkeep/api/sessions/Service";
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

const Done = Schema.Json;

const decodeSent = Schema.decodeUnknownEffect(InboxSentSchema);

/** What the Inbox says when the thread or message isn't there to write to. */
const missing =
  /not[ _]?found|no such|unknown (thread|message)|does(n't| not) exist|invalid_supersedes/i;

/** The `<message id>/<key>@<n>` id that Plannotator's refusal of a card he has picked on gives for replacing it on purpose. */
const revisionId = (text: string) =>
  /\["([^"\]]+\/[^"\]]+@\d+)"\]/.exec(text)?.[1];

/** How many picked questions of one card a withdrawal follows refusals for. */
const maxPicked = 6;

export const layer = Layer.effect(
  Door,
  Effect.gen(function* () {
    const identity = yield* Identity;
    const config = yield* WorkerConfig;
    const coordinators = yield* Coordinators.Service;
    const sessions = yield* Sessions.Service;
    const { project } = yield* config.section("door", DoorConfig);
    const { call } = yield* makePlannotator(project);

    const unreachable = (error: PlannotatorFailed) =>
      new InboxUnreachable({ door: identity.machine, message: error.message });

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
      };

      // The Inbox refuses a key reused with other parameters, so the
      // reply without `supersedes` has a key of its own.
      const attempt = (extra: {
        idempotency_key: string;
        supersedes?: Array<string>;
      }) => call("send_message", { ...note, ...extra }, Done);

      // A card he has picked on but not sent is refused with the
      // `<message>/<key>@<n>` ids that replace it on purpose, which is what
      // a withdrawal is: his pick is then never sent, and the line says why.
      // Each refusal names one picked question, so a card with several is
      // tried again with each as it's named.
      const replacing = (
        picked: ReadonlyArray<string>,
      ): Effect.Effect<unknown, PlannotatorFailed> =>
        attempt({
          idempotency_key: `withdraw:${input.message}:${picked.join(",")}`,
          supersedes: [...picked],
        }).pipe(
          Effect.catchIf(
            (error) =>
              error.code === "invalid_supersedes" &&
              picked.length < maxPicked &&
              revisionId(error.message) !== undefined,
            (error) => replacing([...picked, revisionId(error.message) ?? ""]),
          ),
        );

      return attempt({
        idempotency_key: `withdraw:${input.message}`,
        supersedes: [input.message],
      }).pipe(
        Effect.catchIf(
          (error) =>
            error.code === "invalid_supersedes" &&
            revisionId(error.message) !== undefined,
          (error) => replacing([revisionId(error.message) ?? ""]),
        ),
        // Nothing more can be superseded: say what happened in a line of its
        // own, as the card is left for him to answer
        Effect.catchIf(
          (error) => error.code === "invalid_supersedes",
          () => attempt({ idempotency_key: `withdraw:${input.message}:plain` }),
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
