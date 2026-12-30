/**
 * The words the Work sheet puts on `work.queue`'s rows, and what a move, a
 * park or a done does to them before the server answers. The server picks each
 * row's group and order: nothing here moves a row between groups on its own.
 */
import { remoteThread } from "@upkeep/api/held/links";
import type { CoordinatorId, WorkId } from "@upkeep/api/ids";
import { type Group, groups, Reason, type Row } from "@upkeep/api/work/Queue";
import { type Move, Speaker } from "@upkeep/api/work/Schema";
import { DateTime, Match, Struct } from "effect";
import { since } from "../live/support.ts";

export const groupLabel: Record<Group, string> = {
  "waiting-on-you": "Waiting on you",
  working: "Working now",
  waiting: "Waiting on something else",
  queued: "Queued",
  nobody: "In progress, nobody on it",
  backlog: "Backlog",
  done: "Done in the last day",
};

/** The quick filters, a shorter word for each group but done. */
export const quickFilters: ReadonlyArray<{ value: Group; label: string }> = [
  { value: "waiting-on-you", label: "On you" },
  { value: "working", label: "Working" },
  { value: "waiting", label: "Waiting" },
  { value: "nobody", label: "Nobody on it" },
  { value: "queued", label: "Queued" },
  { value: "backlog", label: "Backlog" },
];

export const foldedByDefault: ReadonlyArray<string> = [
  "nobody",
  "backlog",
  "done",
];

export type Tone = "warning" | "success" | "info" | "neutral";

const toneOf: Record<Group, Tone> = {
  "waiting-on-you": "warning",
  working: "success",
  waiting: "info",
  queued: "neutral",
  nobody: "neutral",
  backlog: "neutral",
  done: "neutral",
};

const role = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

export const pullName = (repo: string, number: number) =>
  `${repo.slice(repo.indexOf("/") + 1)}#${number}`;

const day = (at: DateTime.Utc) =>
  DateTime.toDate(at).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
  });

/** `for 16m`, with nothing for under a minute. */
const lasting = (at: DateTime.Utc, now: number) => {
  const found = since(DateTime.toEpochMillis(at), now);

  return found === "now" ? "" : ` ${found}`;
};

/** A reason as a person would say it, short enough for a chip. */
export const reasonWords = (reason: Reason, now: number): string =>
  Reason.match(reason, {
    Held: () => "Waits in Decisions",
    WorkerAsks: (found) => `${role(found.role)} asks you`,
    Thread: (found) =>
      found.stopped
        ? "Stopped for you"
        : found.questions > 1
          ? `${found.questions} Inbox questions`
          : found.questions === 1
            ? "Inbox question"
            : "Waits in the Inbox",
    PullRequest: (found) =>
      found.group === "waiting-on-you"
        ? found.section === "review"
          ? "Your review"
          : found.section === "approve"
            ? "Your approval"
            : found.section === "decide"
              ? "Your decision"
              : "Pull request needs you"
        : found.section === "blocked"
          ? "Pull request blocked"
          : "Waits on others",
    Worker: (found) =>
      Match.value(found.state).pipe(
        Match.when("starting", () => "Starting"),
        Match.when("compacting", () => "Compacting"),
        Match.orElse(() => `Running${lasting(found.since, now)}`),
      ),
    Run: (found) =>
      found.group === "working"
        ? `Run going${lasting(found.since, now)}`
        : found.away === undefined
          ? "Run queued"
          : `Run waits for ${found.away}`,
    Machine: (found) =>
      found.queued ? "Waits for a machine" : "Machine is away",
    Shepherd: () => "With Shepherd",
    Blocked: () => "Blocked",
    Until: (found) => `Waits until ${day(found.until)}`,
  });

/** What a reason names beside its words: a pull request, a run's step, what blocks it. */
export const reasonDetail = (reason: Reason): string | undefined =>
  Reason.match(reason, {
    Held: (found) => found.title,
    WorkerAsks: () => undefined,
    Thread: () => undefined,
    PullRequest: (found) => pullName(found.repo, found.number),
    Worker: () => undefined,
    Run: (found) => found.step ?? found.automation,
    Machine: (found) => found.machine,
    Shepherd: (found) => pullName(found.repo, found.number),
    Blocked: (found) => found.title,
    Until: () => undefined,
  });

/** A later reason, as the end of a sentence about the first. */
const alsoWords = (reason: Reason): string =>
  Reason.match(reason, {
    Held: () => "waits in Decisions",
    WorkerAsks: (found) => `a ${found.role} asks you`,
    Thread: () => "its Inbox thread waits on you",
    PullRequest: (found) =>
      found.group === "waiting-on-you"
        ? "its pull request needs you"
        : "its pull request waits on others",
    Worker: (found) => `a ${found.role} is running`,
    Run: (found) =>
      found.group === "working" ? "a run is going" : "a run is queued",
    Machine: () => "a worker waits for a machine",
    Shepherd: () => "Shepherd has its pull request",
    Blocked: () => "it's blocked",
    Until: (found) => `it waits until ${day(found.until)}`,
  });

/** `and a builder is running`, for a row that also fits a lower group. */
export const also = (row: Row): string | undefined => {
  const rest = [...new Set(row.reasons.slice(1).map(alsoWords))];

  return rest.length === 0 ? undefined : `and ${rest.join(", and ")}`;
};

/** A row's chip: why it's in its group, or the group where its state alone placed it. */
export const chipOf = (row: Row, now: number) => {
  const [first] = row.reasons;

  const bare: Record<Group, string> = {
    "waiting-on-you": "Waits on you",
    working: "Working",
    waiting: "Waiting",
    queued: "Queued",
    nobody: "Nobody on it",
    backlog: "Backlog",
    done: "Done",
  };

  return {
    words: first === undefined ? bare[row.group] : reasonWords(first, now),
    tone: toneOf[row.group],
  };
};

const dayMs = 24 * 60 * 60 * 1000;

/** The written line with who said it and when, faded after a day or past its date. */
export const saidOf = (
  row: Row,
  now: number,
  nameOf: (id: CoordinatorId) => string,
) => {
  const { status } = row.work;

  if (status === undefined) return undefined;

  const who = Speaker.guards.User(status.by)
    ? "you"
    : row.saidBy === undefined
      ? "an agent"
      : nameOf(row.saidBy);

  const at = DateTime.toEpochMillis(status.at);
  const ago = since(at, now);

  return {
    lead: `Said by ${who}, ${ago === "now" ? "just now" : `${ago} ago`}`,
    text: status.text,
    next: status.next,
    until: status.until,
    faded:
      now - at > dayMs ||
      (status.until !== undefined &&
        DateTime.toEpochMillis(status.until) < now),
  };
};

/** The roles of the workers on a row, each once. */
export const onIt = (row: Row) =>
  [...new Set(row.on.map((agent) => agent.role))].join(", ");

/** What search reads: what a row shows of its work and who's on it, and its id, kind and repositories. */
export const searchText = (row: Row, coordinator: string) =>
  [
    row.work.title,
    row.work.id,
    row.work.kind,
    coordinator,
    ...row.work.repos,
    ...row.on.flatMap((agent) => [agent.role, agent.title]),
  ].join(" ");

/** Only work still to do has a place in the queue: the server ignores a move of anything else. */
export const movable = (row: Row) => row.work.state === "todo";

export interface Moves {
  readonly up?: Move;
  readonly top?: Move;
}

/** The moves a row has, among the rows of its own group in the server's order. */
export const movesOf = (rows: ReadonlyArray<Row>, id: WorkId): Moves => {
  const row = rows.find((found) => found.work.id === id);

  if (row === undefined || !movable(row)) return {};

  const group = rows.filter((found) => found.group === row.group);
  const before = group.slice(0, group.indexOf(row));
  const above = before.findLast(movable);

  // Without a row to move up past, the top is no further either
  return above === undefined
    ? {}
    : { up: { before: above.work.id }, top: { to: "top" } };
};

export type Change =
  | { readonly kind: "move"; readonly work: WorkId; readonly move: Move }
  | { readonly kind: "park"; readonly work: WorkId }
  | { readonly kind: "done"; readonly work: WorkId }
  | { readonly kind: "put-back"; readonly work: WorkId };

/** The state each change leaves work in, and the group it reads in until the next read. */
export const leaves: Record<
  Exclude<Change["kind"], "move">,
  { readonly state: Row["work"]["state"]; readonly group: Group }
> = {
  park: { state: "backlog", group: "backlog" },
  done: { state: "done", group: "done" },
  "put-back": { state: "todo", group: "queued" },
};

/** Where a row's Inbox thread opens, when it has one and the server knows its Inbox's address. */
export const threadUrl = (row: Row) =>
  row.thread === undefined || row.inboxUrl === undefined
    ? undefined
    : remoteThread(row.inboxUrl, row.thread);

/** The rows as they will read once the server has the change. */
export const applyChange = (
  rows: ReadonlyArray<Row>,
  change: Change,
): ReadonlyArray<Row> => {
  const row = rows.find((found) => found.work.id === change.work);

  if (row === undefined) return rows;

  const rest = rows.filter((found) => found !== row);

  const firstOf = (group: Group) => {
    const at = rest.findIndex(
      (found) => groups.indexOf(found.group) >= groups.indexOf(group),
    );

    return at === -1 ? rest.length : at;
  };

  if (change.kind === "move") {
    const { move } = change;

    // The top of what can be moved: a row never jumps one that can't
    const top = rest.findIndex(
      (found) => found.group === row.group && movable(found),
    );

    const at =
      "to" in move
        ? top === -1
          ? firstOf(row.group)
          : top
        : rest.findIndex(
            (found) =>
              found.work.id === ("before" in move ? move.before : move.after),
          ) + ("after" in move ? 1 : 0);

    return at < 0 ? rows : rest.toSpliced(at, 0, row);
  }

  const { state, group } = leaves[change.kind];
  const patch: Pick<Row["work"], "state"> = { state };

  const placed: Pick<Row, "group" | "reasons" | "work"> = {
    group,
    reasons: [],
    work: Struct.assign(row.work, patch),
  };

  return rest.toSpliced(firstOf(group), 0, Struct.assign(row, placed));
};

/** `2 waiting, 5 working, 19 queued` for one coordinator, or for all of them. */
export const summaryOf = (
  rows: ReadonlyArray<Row>,
  coordinator: CoordinatorId | undefined,
) => {
  const own = rows.filter(
    (row) => coordinator === undefined || row.work.coordinator === coordinator,
  );

  const count = (group: Group) =>
    own.filter((row) => row.group === group).length;

  return `${count("waiting-on-you")} waiting, ${count("working")} working, ${count("queued")} queued`;
};

/** How long the oldest row of a group has had nobody on it. */
export const oldest = (rows: ReadonlyArray<Row>, now: number) =>
  rows.length === 0
    ? undefined
    : since(
        Math.min(...rows.map((row) => DateTime.toEpochMillis(row.since))),
        now,
      );
