/**
 * What a session menu does on the server and says back, shared by the left
 * column's rows and the chat header's menu so there is one way to stop,
 * archive and copy. Archiving is `sessions.end`, which also ends the
 * session's subagents on the server; a session that is already gone counts as
 * archived. Each outcome is one toast, never a row in a list.
 */
import { Cause, Effect, Option } from "effect";
import { unauthorized } from "@upkeep/api/remote";
import type { SessionId } from "@upkeep/api/ids";
import * as SessionsService from "@upkeep/api/sessions/Service";
import { announce } from "../decisions/toast.ts";
import type { Remote } from "../shell/remote.ts";
import { archiveSummary } from "./menu.ts";

/** How many sessions a bulk archive ends at once: enough to be quick, few enough not to flood the worker. */
export const archiveConcurrency = 3;

/** Why a call failed, in words for a toast. */
const reasonOf = (cause: Cause.Cause<unknown>) =>
  Option.isSome(unauthorized(cause))
    ? "the server refused this page"
    : "the server didn't answer";

/** Stops the turn a session is on and leaves it open; says what came of it. */
export const stop = (remote: Remote, session: SessionId, name: string) =>
  remote.runPromise(
    SessionsService.Service.use((sessions) =>
      sessions.interrupt({ session }),
    ).pipe(
      Effect.as(undefined),
      Effect.catchTags({
        SessionNotFound: () => Effect.succeed("it is already gone"),
        SessionEnded: () => Effect.succeed("it has ended"),
        NoRunner: () => Effect.succeed("no machine is connected to run it"),
      }),
      Effect.catchCause((cause) => Effect.succeed(reasonOf(cause))),
      Effect.map((reason) =>
        reason === undefined
          ? announce(`Stopped ${name}`, "success")
          : announce(`Couldn't stop ${name}: ${reason}`, "danger"),
      ),
    ),
  );

/** Ends each session, a few at a time; the ones that couldn't be, with why. */
const archive = (remote: Remote, sessions: ReadonlyArray<SessionId>) =>
  remote.runPromise(
    Effect.forEach(
      sessions,
      (session) =>
        SessionsService.Service.use((service) => service.end({ session })).pipe(
          Effect.catchTag("SessionNotFound", () => Effect.void),
          Effect.matchCause({
            onSuccess: () => undefined,
            onFailure: (cause) => ({ session, reason: reasonOf(cause) }),
          }),
        ),
      { concurrency: archiveConcurrency },
    ).pipe(
      Effect.map((outcomes) =>
        outcomes.filter((outcome) => outcome !== undefined),
      ),
    ),
  );

/**
 * Archives sessions and says how it went in one toast; the ids of the ones the
 * server couldn't archive, so the caller can show them again.
 */
export const archiveSessions = async (
  remote: Remote,
  sessions: ReadonlyArray<{ readonly id: SessionId; readonly title: string }>,
) => {
  const failed = await archive(
    remote,
    sessions.map((each) => each.id),
  );

  const said = archiveSummary(
    sessions.length,
    failed.map(
      (each) => sessions.find((one) => one.id === each.session)?.title ?? "",
    ),
    failed[0]?.reason,
  );

  if (said !== undefined) announce(said.message, said.tone);

  return failed.map((each) => each.session);
};

/** Copies text to the clipboard and says what was copied. */
export const copy = async (text: string, what: string) => {
  try {
    await navigator.clipboard.writeText(text);
    announce(`Copied ${what}`, "success");
  } catch {
    announce(`Couldn't copy ${what}`, "danger");
  }
};
