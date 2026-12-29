/**
 * What a session menu does on the server and says back, shared by the left
 * column's rows, the chat header's menu and an agent's card in the chat so
 * there is one way to move, stop, archive and copy. Archiving is `sessions.end`, which also ends the
 * session's subagents on the server; a session that is already gone counts as
 * archived. An outcome nothing on screen shows is one toast, never a row in a
 * list.
 */
import { Cause, Effect, Option, Schema } from "effect";
import { copyText } from "@timmo001/groundwork-ui/copy.ts";
import { getStorage } from "@timmo001/groundwork-ui/storage.ts";
import { toast } from "@timmo001/groundwork-ui/gw-toast.ts";
import { unauthorized } from "@upkeep/api/remote";
import { MachineId, type SessionId } from "@upkeep/api/ids";
import type { MoveId } from "@upkeep/api/moves/Schema";
import * as MovesService from "@upkeep/api/moves/Service";
import * as SessionsService from "@upkeep/api/sessions/Service";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import type { Session } from "@upkeep/api/sessions/Schema";
import { pinCoordinator } from "../android-app.ts";
import { type Selected, SelectLike } from "../shell/contexts.ts";
import type { Moving } from "../shell/moves.ts";
import type { Remote } from "../shell/remote.ts";
import type { FocusDialog } from "./focus.ts";
import { archiveSummary, resumeCommand, type RowAction } from "./menu.ts";
import type { MoveDialog } from "./move.ts";
import {
  elsewhereOf,
  holding,
  isOnline,
  lastFirst,
  machineLabel,
  type Names,
} from "./moves.ts";
import type { SessionModel } from "../chat/model.ts";
import type { RenameDialog } from "./rename.ts";

/** How many sessions a bulk archive ends at once: enough to be quick, few enough not to flood the worker. */
export const archiveConcurrency = 3;

/** Why a call failed, in words for a toast. */
const reasonOf = (cause: Cause.Cause<unknown>) =>
  Option.isSome(unauthorized(cause))
    ? "the server refused this page"
    : "the server didn't answer";

/** Says how a session's action went, in the one toast these share. */
const said = (message: string, tone: "success" | "warning" | "danger") => {
  toast(message, { tone, key: "session" });
};

/** Starts a move; says why when the server refused (a warning, in its own words) or it failed. */
export const move = (
  remote: Remote,
  session: SessionId,
  name: string,
  to: string,
) =>
  remote.runPromise(
    MovesService.Service.use((moves) =>
      moves.start({ session, to: MachineId.make(to) }),
    ).pipe(
      // The session shows the move, so only a refusal or a failure needs saying
      Effect.asVoid,
      Effect.catchTag("MoveRefused", (refused) =>
        Effect.succeed(said(refused.message, "warning")),
      ),
      Effect.catchCause((cause) =>
        Effect.succeed(
          said(`Couldn't move ${name}: ${reasonOf(cause)}`, "danger"),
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
    names: where.names,
  });

  if (to !== undefined) await move(remote, session.id, name, to);
};

/**
 * Asks for a new title and renames the session, in the store and in OpenCode.
 * Nothing is said when it works: the title changing on its row is the answer.
 * A session that couldn't be renamed says why in a toast.
 */
export const rename = async (
  dialog: RenameDialog | undefined,
  remote: Remote,
  session: { readonly id: SessionId; readonly title: string },
) => {
  const title = await dialog?.ask(session.title);

  if (title !== undefined) await retitle(remote, session, title);
};

/** Renames a session without asking, saying why when it couldn't; true once it has. */
export const retitle = async (
  remote: Remote,
  session: { readonly id: SessionId; readonly title: string },
  title: string,
) => {
  const reason = await remote.runPromise(
    SessionsService.Service.use((sessions) =>
      sessions.rename({ session: session.id, title }),
    ).pipe(
      Effect.as(undefined),
      Effect.catchTags({
        SessionNotFound: () => Effect.succeed("it is already gone"),
        SessionEnded: () => Effect.succeed("it has ended"),
        NoRunner: () => Effect.succeed("its machine isn't connected"),
      }),
      Effect.catchCause((cause) => Effect.succeed(reasonOf(cause))),
    ),
  );

  if (reason !== undefined)
    said(`Couldn't rename ${session.title}: ${reason}`, "danger");

  return reason === undefined;
};

/** Where Bring to front opened a session last, to offer first next time. */
const focusKey = "upkeep.focus-on";

const storage = getStorage();

const decodeLast = Schema.decodeUnknownOption(MachineId);

/** Opens or focuses the session in a Herdr window on `on` and says which; Herdr's or hc's own refusal is the toast's text. */
const bringToFront = (
  remote: Remote,
  session: SessionId,
  name: string,
  on: string,
  names: Names,
) =>
  remote.runPromise(
    SessionsService.Service.use((sessions) =>
      sessions.focus({ session, on: MachineId.make(on) }),
    ).pipe(
      Effect.map((focused) => {
        storage.set(focusKey, on);
        said(
          focused.opened
            ? `Opened on ${machineLabel(names, focused.machine)}`
            : `Brought to front on ${machineLabel(names, focused.machine)}`,
          "success",
        );
      }),
      Effect.catchTags({
        FocusFailed: (failed) => Effect.succeed(said(failed.message, "danger")),
        SessionNotFound: () =>
          Effect.succeed(
            said(
              `Couldn't bring ${name} to front: it is already gone`,
              "danger",
            ),
          ),
        SessionEnded: () =>
          Effect.succeed(
            said(`Couldn't bring ${name} to front: it has ended`, "danger"),
          ),
        NoRunner: () =>
          Effect.succeed(
            said(
              `Couldn't bring ${name} to front: no connected desktop or machine can show it`,
              "danger",
            ),
          ),
      }),
      Effect.catchCause((cause) =>
        Effect.succeed(
          said(`Couldn't bring ${name} to front: ${reasonOf(cause)}`, "danger"),
        ),
      ),
    ),
  );

/**
 * Brings a session to the front in a Herdr window: straight away with one
 * desktop connected, else asking which, the one picked last first.
 */
export const focus = async (
  dialog: FocusDialog | undefined,
  remote: Remote,
  moving: Moving,
  session: { readonly id: SessionId },
  name: string,
) => {
  const where = elsewhereOf(moving.machines, moving.targets);

  const desktops = lastFirst(
    where.desktops,
    Option.getOrUndefined(decodeLast(storage.get(focusKey))),
  );

  if (desktops.length === 0) {
    said("No Herdr desktop is connected", "warning");

    return;
  }

  const [only] = desktops;

  const on =
    desktops.length === 1 && only !== undefined
      ? only
      : await dialog?.ask({ title: name, desktops, names: where.names });

  if (on !== undefined)
    await bringToFront(remote, session.id, name, on, where.names);
};

/**
 * Takes back a move that is waiting for its machine, and says so; a refusal is
 * a warning in the server's words. A button that stays gives `say`, to show
 * it itself.
 */
export const cancelMove = (
  remote: Remote,
  move: MoveId,
  name: string,
  say = said,
) =>
  remote.runPromise(
    MovesService.Service.use((moves) => moves.cancel({ move })).pipe(
      Effect.map(() => say(`Cancelled moving ${name}`, "success")),
      Effect.catchTag("MoveRefused", (refused) =>
        Effect.succeed(say(refused.message, "warning")),
      ),
      Effect.catchCause((cause) =>
        Effect.succeed(
          say(`Couldn't cancel the move: ${reasonOf(cause)}`, "danger"),
        ),
      ),
    ),
  );

/** Puts a coordinator on the home screen. The launcher asks the person itself, so only a refusal is said. */
export const pin = async (coordinator: Coordinator) => {
  if (!(await pinCoordinator(coordinator)))
    said(`Couldn't add ${coordinator.name} to the home screen`, "warning");
};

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
      Effect.map((reason) => {
        // The row shows it stopped
        if (reason !== undefined)
          said(`Couldn't stop ${name}: ${reason}`, "danger");
      }),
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

  const summary = archiveSummary(
    sessions.length,
    failed.map(
      (each) => sessions.find((one) => one.id === each.session)?.title ?? "",
    ),
    failed[0]?.reason,
  );

  if (summary !== undefined) said(summary.message, summary.tone);

  return failed.map((each) => each.session);
};

/**
 * Copies text to the clipboard and says what was copied. Call it straight from
 * a press: over plain HTTP the browser only copies then.
 */
export const copy = async (text: string, what: string) => {
  if (await copyText(text)) said(`Copied ${what}`, "success");
  else said(`Couldn't copy ${what}`, "danger");
};

/** Where a menu's action runs from: the connection, what's open, the dialogs it may ask with, and the element its events leave from. */
export interface ActionPage {
  readonly remote: Remote;
  readonly selected: Selected | undefined;
  readonly moving: Moving | undefined;
  readonly renamer: RenameDialog | undefined;
  readonly switcher: SessionModel | undefined;
  /** What the menu was opened from, for the model picker to open next to. */
  readonly anchor?: Element | undefined;
  readonly mover: MoveDialog | undefined;
  readonly focuser: FocusDialog | undefined;
  readonly source: EventTarget;
}

/**
 * Runs a session menu's entry on the session, the same from the chat header
 * and an agent's card. Archive goes at once, moving the chat off a session
 * that was open: asking first about a coordinator's own is the caller's, as
 * are Open and Add to home screen.
 */
export const runOnSession = (
  action: RowAction,
  session: Session,
  name: string,
  page: ActionPage,
) => {
  const { remote, moving, selected } = page;

  switch (action) {
    case "open":
    case "pin":
      return;
    case "rename":
      void rename(page.renamer, remote, {
        id: session.id,
        title: session.title,
      });

      return;
    case "model":
      void page.switcher?.open(session, page.anchor);

      return;
    case "focus":
      if (moving !== undefined)
        void focus(page.focuser, remote, moving, session, name);

      return;
    case "move":
      if (moving !== undefined)
        void chooseMove(
          page.mover,
          remote,
          moving,
          { id: session.id, machine: session.machine },
          name,
          session.role === "coordinator",
        );

      return;
    case "cancel-move": {
      const open = holding(moving?.moves ?? [], session.id);

      if (open !== undefined) void cancelMove(remote, open.id, name);

      return;
    }

    case "stop":
      void stop(remote, session.id, name);

      return;
    case "copy-id":
      void copy(session.id, "the session ID");

      return;
    case "copy-resume":
      void copy(resumeCommand(session.id), "the resume command");

      return;
    case "select-like":
      page.source.dispatchEvent(new SelectLike(session.id));

      return;
    case "archive":
      // The agent's chat is over: back to its coordinator at once
      if (selected?.session === session.id)
        selected.select(selected.coordinator);

      void archiveSessions(remote, [{ id: session.id, title: name }]);
  }
};
