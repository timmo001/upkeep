/**
 * What Select in Sessions & subagents can tick, and what each of its presets
 * ticks for you. A preset never ticks a session running a turn or a
 * coordinator with open tasks, though the person can still tick those by
 * hand; nothing ticks a pane agent or a session already archived, as neither
 * can be archived.
 */
import type { Api, Domain } from "@upkeep/api";
import { encodeSessionOption } from "./session-tree.ts";

const day = 24 * 60 * 60 * 1000;

/** What a preset in Select's menu ticks. */
export type SelectPreset =
  | { readonly kind: "older"; readonly days: number }
  | { readonly kind: "idle" }
  | { readonly kind: "finished-workers" }
  | { readonly kind: "title"; readonly title: string }
  | { readonly kind: "machine"; readonly machine: string };

/** Whether a session can be archived, so ticked. */
export const canArchive = (session: Api.ChatSessionSummary) =>
  session.pane === undefined && !session.archived;

/** Whether a session is in a turn: working, or blocked waiting on you. */
export const inTurn = (session: Api.ChatSessionSummary) =>
  session.working || session.state === "working" || session.state === "blocked";

/** The session IDs the open tasks link, so their coordinators are kept. */
export const openTaskSessions = (
  open: ReadonlyArray<Domain.Task>,
): ReadonlySet<string> =>
  new Set(
    open.flatMap((task) =>
      task.links.flatMap((link) => (link.kind === "session" ? [link.ref] : [])),
    ),
  );

/** Whether a preset leaves a session alone: in a turn, or a coordinator with open tasks. */
export const presetSkips = (
  session: Api.ChatSessionSummary,
  linked: ReadonlySet<string>,
) => inTurn(session) || (session.isCoordinator && linked.has(session.id));

const matches = (
  preset: SelectPreset,
  session: Api.ChatSessionSummary,
  openTasks: ReadonlySet<string>,
  now: number,
) => {
  switch (preset.kind) {
    case "older":
      return now - session.updatedAt > preset.days * day;
    case "idle":
      return true;
    case "finished-workers":
      return (
        session.workerOf !== null &&
        (session.state === "finished" ||
          session.taskId === null ||
          !openTasks.has(session.taskId))
      );
    case "title":
      return session.title === preset.title;
    case "machine":
      return session.machine === preset.machine;
  }
};

/**
 * The option values a preset ticks among the sessions shown, by their
 * option's value: those it matches that can be archived, leaving out any
 * session in a turn and any coordinator with open tasks.
 */
export const presetValues = (
  preset: SelectPreset,
  sessions: ReadonlyArray<Api.ChatSessionSummary>,
  shown: ReadonlySet<string>,
  open: ReadonlyArray<Domain.Task>,
  now: number,
): ReadonlyArray<string> => {
  const linked = openTaskSessions(open);
  const openTasks = new Set(open.map((task) => task.id));

  return sessions.flatMap((session) => {
    const value = encodeSessionOption(session.machine, session.id);

    return shown.has(value) &&
      canArchive(session) &&
      !presetSkips(session, linked) &&
      matches(preset, session, openTasks, now)
      ? [value]
      : [];
  });
};

/** Every machine a shown session that can be archived is on, for "All on <machine>". */
export const shownMachines = (
  sessions: ReadonlyArray<Api.ChatSessionSummary>,
  shown: ReadonlySet<string>,
): ReadonlyArray<string> =>
  [
    ...new Set(
      sessions.flatMap((session) =>
        shown.has(encodeSessionOption(session.machine, session.id)) &&
        canArchive(session)
          ? [session.machine]
          : [],
      ),
    ),
  ].toSorted((a, b) => a.localeCompare(b));
