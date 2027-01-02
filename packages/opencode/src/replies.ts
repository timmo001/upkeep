/**
 * Inbox replies that reach a coordinator's replaced session. Plannotator sends
 * a reply to the session that sent the message, and goes on doing so until
 * that session is deleted, while a fresh start only ends and archives it. So
 * such a reply is passed on to the coordinator's current session, and the old
 * one gets a stub it isn't to act on. An OpenCode automation that targets
 * the session of a coordinator that has since slept or started fresh is
 * passed on the same way, which wakes a sleeping one.
 */
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Option,
  Result,
  Schema,
} from "effect";
import type { Call } from "./sessions";

/** What the replaced session is left with. */
export const stub = "Passed on to the coordinator's current session.";

const Session = Schema.Struct({ role: Schema.String, state: Schema.String });

const decodeSession = Schema.decodeUnknownOption(Session);

/** The line each message in an Inbox prompt starts with, naming its reply. */
const heading = /^Plannotator Inbox: .*\((\S+)\)$/;

/** The line a prompt holding several messages starts with, saying how many. */
const several =
  /^Plannotator Inbox: (\d+) messages from the person in one thread, oldest first\./;

/**
 * The replies an Inbox prompt holds, read only where Plannotator names them,
 * as the person's own words can quote a heading. None when in doubt, so the
 * prompt is passed on and no reply is marked as passed on by mistake.
 */
const repliesIn = (text: string): ReadonlyArray<string> => {
  const [first = ""] = text.split("\n", 1);
  const single = heading.exec(first)?.[1];

  if (single !== undefined) return [single];

  const count = several.exec(first)?.[1];

  if (count === undefined) return [];

  // Plannotator puts a blank line after that line, and `---` between messages
  const found = text
    .slice(text.indexOf("\n\n") + 2)
    .split("\n\n---\n\n")
    .flatMap((part) => heading.exec(part.split("\n", 1)[0] ?? "")?.[1] ?? []);

  return found.length === Number(count) ? found : [];
};

/**
 * Automation runs and the sessions they hit, shared by every instance of the
 * plugin: each hears every event, and only the one for the session's folder
 * sees its steps.
 */
const heard = new Set<string>();
const deciding = new Map<string, Deferred.Deferred<void>>();
const automationStubs = new Set<string>();

/** One automation run's message, as it's put in a session's inbox. */
export interface Run {
  readonly sessionID: string;
  readonly id: string;
  readonly text: string;
}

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
  // Ones being passed on now: false once it turns out there's nowhere to pass them
  const passing = new Map<string, Deferred.Deferred<boolean>>();
  const stubbed = new Set<string>();

  /** `call`, given up on after `limit`, which stops the binary. */
  const within = (
    limit: Duration.Input,
    op: string,
    input: Parameters<Call>[2],
  ): Effect.Effect<unknown, { readonly message: string }> =>
    call("sessions", op, input).pipe(
      Effect.timeoutOrElse({
        duration: limit,
        orElse: () =>
          Effect.fail({
            message: `no answer in ${Duration.format(Duration.fromInputUnsafe(limit))}`,
          }),
      }),
    );

  /** Whether this is a coordinator's session that Upkeep has as ended. */
  const isEnded = (sessionID: string) =>
    Effect.gen(function* () {
      const found = yield* within("5 seconds", "get", {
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

  /** Wakes the current session with the prompt; false when no live one replaced this one. */
  const wake = (sessionID: string, text: string) =>
    Effect.gen(function* () {
      // One that ran out of time may still have landed, so a retry can arrive twice; that beats losing it
      // Waking a sleeping coordinator starts a session, which can take most of a minute
      const sent = yield* within("1 minute", "wake", {
        session: sessionID,
        reason: "reply",
        message: text,
      }).pipe(Effect.result);

      if (Result.isSuccess(sent)) return true;

      if (sent.failure.message.startsWith("SessionEnded")) return false;

      return yield* Effect.die(
        new Error(
          `Upkeep couldn't pass this reply on to the coordinator's current session: ${sent.failure.message}`,
        ),
      );
    });

  /** Passes the prompt on once, however many copies of a reply arrive together; false as `wake` gives it. */
  const passOn = (
    sessionID: string,
    text: string,
    replies: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      // Another copy's failure is this one's too, so Plannotator can retry it
      for (const reply of replies) {
        const first = passing.get(reply);

        if (first !== undefined) yield* Deferred.await(first);
      }

      if (replies.length > 0 && replies.every((reply) => forwarded.has(reply)))
        return true;

      const sending = Deferred.makeUnsafe<boolean>();

      for (const reply of replies) passing.set(reply, sending);

      return yield* wake(sessionID, text).pipe(
        Effect.onExit((exit) => {
          for (const reply of replies) {
            passing.delete(reply);

            if (Exit.isSuccess(exit) && exit.value) forwarded.add(reply);
          }

          return Deferred.done(sending, exit);
        }),
      );
    });

  /** Passes the prompt of an ended coordinator session on; true once it has been. */
  const forward = (
    sessionID: string,
    text: string,
    replies: ReadonlyArray<string>,
  ) =>
    Effect.gen(function* () {
      if (!(yield* isEnded(sessionID))) return false;

      // False with no live session to pass it to, so this one is all it has
      return yield* passOn(sessionID, text, replies);
    });

  return {
    /** Passes an Inbox prompt to a replaced session on, leaving the stub in its place. Dies when it couldn't, so Plannotator shows the reply as undelivered. */
    onPrompt: (event: Prompt) =>
      Effect.gen(function* () {
        // Anything else is for this session to answer, stub and all
        if (
          event.metadata?.source !== "plannotator-inbox" &&
          event.metadata?.source !== "automation"
        ) {
          stubbed.delete(event.sessionID);
          automationStubs.delete(event.sessionID);

          return;
        }

        const passed = yield* forward(
          event.sessionID,
          event.prompt.text,
          repliesIn(event.prompt.text),
        );

        if (!passed) return;

        event.prompt.text = stub;
        stubbed.add(event.sessionID);
      }),
    /**
     * Passes an automation's run on. It's already in the session's inbox, so
     * the text stays, and the session's next step is not to run.
     */
    onAutomation: (run: Run) =>
      Effect.suspend(() => {
        if (heard.has(run.id)) return Effect.void;

        heard.add(run.id);

        const decided = Deferred.makeUnsafe<void>();
        deciding.set(run.sessionID, decided);

        return forward(run.sessionID, run.text, [run.id]).pipe(
          Effect.map((passed) => {
            if (passed) automationStubs.add(run.sessionID);
          }),
          Effect.ensuring(
            Effect.suspend(() => {
              deciding.delete(run.sessionID);

              return Deferred.succeed(decided, undefined);
            }),
          ),
        );
      }),
    /** Waits for an automation's run that's being passed on from this session. */
    settled: (sessionID: string) =>
      Effect.suspend(() => {
        const decided = deciding.get(sessionID);

        return decided === undefined ? Effect.void : Deferred.await(decided);
      }),
    /** True once for a session whose next step is for the stub, which is then not to run. */
    takeStub: (sessionID: string) => {
      const prompted = stubbed.delete(sessionID);

      return automationStubs.delete(sessionID) || prompted;
    },
  };
};
