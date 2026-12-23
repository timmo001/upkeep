/**
 * Inbox replies that reach a coordinator's replaced session. Plannotator sends
 * a reply to the session that sent the message, and goes on doing so until
 * that session is deleted, while a fresh start only ends and archives it. So
 * such a reply is passed on to the coordinator's current session, and the old
 * one gets a stub it isn't to act on.
 */
import { Effect, Option, Result, Schema } from "effect";
import type { Call } from "./sessions";

/** What the replaced session is left with. */
export const stub = "Passed on to the coordinator's current session.";

const Session = Schema.Struct({ role: Schema.String, state: Schema.String });

const decodeSession = Schema.decodeUnknownOption(Session);

/** The line each message in an Inbox prompt starts with, naming its reply. A prompt can hold several. */
const heading = /^Plannotator Inbox: .*\((\S+)\)$/gm;

/** As much of OpenCode's prompt hook event as is read, with the text it may rewrite. */
export interface Prompt {
  readonly sessionID: string;
  readonly metadata?: { readonly source?: unknown };
  readonly prompt: { text: string };
}

export const make = (call: Call) => {
  // For when a lookup fails: a session once seen to be replaced stays so
  const ended = new Set<string>();
  // Plannotator can send one reply twice, as with "Send now"
  const forwarded = new Set<string>();
  const stubbed = new Set<string>();

  /** Whether this is a coordinator's session that Upkeep has as ended. */
  const isEnded = (sessionID: string) =>
    Effect.gen(function* () {
      const found = yield* call("sessions", "get", {
        session: sessionID,
      }).pipe(Effect.result);

      if (Result.isFailure(found)) {
        yield* Effect.logWarning(
          `upkeep: couldn't look up ${sessionID}: ${found.failure.message}`,
        );

        return ended.has(sessionID);
      }

      const session = decodeSession(found.success);

      const over =
        Option.isSome(session) &&
        session.value.role === "coordinator" &&
        session.value.state === "ended";

      if (over) ended.add(sessionID);
      else ended.delete(sessionID);

      return over;
    });

  return {
    /** Passes an Inbox prompt to a replaced session on, leaving the stub in its place. Dies when it couldn't, so Plannotator shows the reply as undelivered. */
    onPrompt: (event: Prompt) =>
      Effect.gen(function* () {
        // Anything else is for this session to answer, stub and all
        if (event.metadata?.source !== "plannotator-inbox") {
          stubbed.delete(event.sessionID);

          return;
        }

        if (!(yield* isEnded(event.sessionID))) return;

        const replies = Array.from(
          event.prompt.text.matchAll(heading),
          (match) => match[1] ?? "",
        );

        if (
          replies.length === 0 ||
          !replies.every((reply) => forwarded.has(reply))
        ) {
          const sent = yield* call("sessions", "wake", {
            session: event.sessionID,
            reason: "reply",
            message: event.prompt.text,
          }).pipe(Effect.result);

          if (Result.isFailure(sent)) {
            // No live session replaced it, so this one is all the reply has
            if (sent.failure.message.startsWith("SessionEnded")) return;

            return yield* Effect.die(
              new Error(
                `Upkeep couldn't pass this reply on to the coordinator's current session: ${sent.failure.message}`,
              ),
            );
          }

          for (const reply of replies) forwarded.add(reply);
        }

        event.prompt.text = stub;
        stubbed.add(event.sessionID);
      }),
    /** True once for a session whose next step is for the stub, which is then not to run. */
    takeStub: (sessionID: string) => stubbed.delete(sessionID),
  };
};
