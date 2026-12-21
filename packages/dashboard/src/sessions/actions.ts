/**
 * What a session menu does on the server and says back, shared by the left
 * column's rows and the chat header's menu so there is one way to move, stop,
 * archive and copy. Archiving is `sessions.end`, which also ends the
 * session's subagents on the server; a session that is already gone counts as
 * archived. Each outcome is one toast, never a row in a list.
 */
import { Cause, Effect, Option } from "effect";
import { unauthorized } from "@upkeep/api/remote";
import { MachineId, type SessionId } from "@upkeep/api/ids";
import type { MoveId } from "@upkeep/api/moves/Schema";
import * as MovesService from "@upkeep/api/moves/Service";
import * as SessionsService from "@upkeep/api/sessions/Service";
import { announce } from "../decisions/toast.ts";
import type { Moving } from "../shell/moves.ts";
import type { Remote } from "../shell/remote.ts";
import { archiveSummary } from "./menu.ts";
import type { MoveDialog } from "./move.ts";
import { elsewhereOf, isOnline } from "./moves.ts";
import { capitalised } from "./title.ts";

/** How many sessions a bulk archive ends at once: enough to be quick, few enough not to flood the worker. */
export const archiveConcurrency = 3;

/** Why a call failed, in words for a toast. */
const reasonOf = (cause: Cause.Cause<unknown>) =>
  Option.isSome(unauthorized(cause))
    ? "the server refused this page"
    : "the server didn't answer";

/**
 * Starts a move and says what came of it: that it's under way, or that it
 * waits for a machine that's offline, or why the server refused (a warning,
 * in its own words).
 */
export const move = (
  remote: Remote,
  session: SessionId,
  name: string,
  to: string,
  online: boolean,
) =>
  remote.runPromise(
    MovesService.Service.use((moves) =>
      moves.start({ session, to: MachineId.make(to) }),
    ).pipe(
      Effect.map(() =>
        online
          ? announce(`Moving ${name} to ${capitalised(to)}`, "success")
          : announce(
              `${name} moves to ${capitalised(to)} when it's back`,
              "success",
            ),
      ),
      Effect.catchTag("MoveRefused", (refused) =>
        Effect.succeed(announce(refused.message, "warning")),
      ),
      Effect.catchCause((cause) =>
        Effect.succeed(
          announce(`Couldn't move ${name}: ${reasonOf(cause)}`, "danger"),
        ),
      ),
    ),
  );

/**
 * Asks which machine a session moves to, from the machines the page knows,
 * and starts the move when one is picked. A session whose machine isn't
 * known, or with nowhere to go, asks nothing.
 */
export const chooseMove = async (
  dialog: MoveDialog | undefined,
  remote: Remote,
  moving: Moving,
  session: { readonly id: SessionId; readonly machine: string },
  name: string,
  coordinator: boolean,
) => {
  const where = elsewhereOf(moving.machines, moving.targets);

  const targets = where.targets
    .filter((machine) => machine !== session.machine)
    .map((machine) => ({ machine, online: isOnline(where, machine) }));

  if (dialog === undefined || targets.length === 0) return;

  const to = await dialog.ask({
    title: name,
    from: session.machine,
    coordinator,
    targets,
  });

  if (to !== undefined)
    await move(remote, session.id, name, to, isOnline(where, to));
};

/** Takes back a move that is waiting for its machine, and says so; a refusal is a warning in the server's words. */
export const cancelMove = (remote: Remote, move: MoveId, name: string) =>
  remote.runPromise(
    MovesService.Service.use((moves) => moves.cancel({ move })).pipe(
      Effect.map(() => announce(`Cancelled moving ${name}`, "success")),
      Effect.catchTag("MoveRefused", (refused) =>
        Effect.succeed(announce(refused.message, "warning")),
      ),
      Effect.catchCause((cause) =>
        Effect.succeed(
          announce(`Couldn't cancel the move: ${reasonOf(cause)}`, "danger"),
        ),
      ),
    ),
  );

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
