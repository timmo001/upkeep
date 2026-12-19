/**
 * `upkeep status`: what needs him, which sessions are live and the open work,
 * read from the server's services and put into the one shape the Omarchy bar
 * widget reads (`health`, `summary`, `needs`, `workers` and `bar`), as
 * `upkeep status --json`, with the bar's line alone for `--bar-json`. The
 * server has no status of its own, so this builds it from Held, Live,
 * Machines and Work; `build` is pure, and `fetch` makes the four reads.
 */
/* oxlint-disable anti-slop/no-unknown-parameters -- a failure from a call and a read's input are generic until the operation's schema decodes them */
import { Held } from "@upkeep/api/held/Schema";
import { LiveItem } from "@upkeep/api/live/Schema";
import { Machine } from "@upkeep/api/machines/Schema";
import { buildOf } from "@upkeep/api/swap";
import { Work } from "@upkeep/api/work/Schema";
import { Clock, DateTime, Effect, Predicate, Schema } from "effect";
import { run } from "./ops/run.ts";
import { find } from "./ops/table.ts";

/** Font Awesome's wrench, which Nerd Fonts carry, so the bar's count says what it's for. */
const icon = "\uf0ad";

/** The dashboard's Decisions sheet, relative to the dashboard's address. */
const decisionsPath = "?sheet=decisions";

export class StatusFailed extends Schema.TaggedError<StatusFailed>()(
  "StatusFailed",
  { message: Schema.String },
) {}

export const Health = Schema.Literals(["ok", "warning", "degraded"]);

export const Line = Schema.Struct({
  text: Schema.String,
  tooltip: Schema.String,
  class: Schema.String,
});

export interface Line extends Schema.Schema.Type<typeof Line> {}

/** Something waiting on him: an open held item, pointing at Decisions. */
export const Need = Schema.Struct({
  kind: Schema.Literal("needs"),
  title: Schema.String,
  path: Schema.String,
  /** When it was held, in epoch milliseconds. */
  at: Schema.Finite,
});

const SessionLine = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  role: Schema.String,
  state: Schema.String,
  coordinator: Schema.String,
});

export const Status = Schema.Struct({
  health: Health,
  /** One line saying what needs him, or that nothing does. */
  summary: Schema.String,
  /** What needs him, newest first. */
  needs: Schema.Array(Need),
  /** The machines whose worker is connected. */
  workers: Schema.Array(Schema.String),
  /** Connected machines running a swapped branch build, not their package, and the commit it was built from. */
  swapped: Schema.Array(
    Schema.Struct({ machine: Schema.String, commit: Schema.String }),
  ),
  /** Every live session, with the state OpenCode last reported. */
  sessions: Schema.Array(SessionLine),
  /** Work that isn't done, by state. */
  work: Schema.Struct({
    open: Schema.Int,
    backlog: Schema.Int,
    todo: Schema.Int,
    inProgress: Schema.Int,
    review: Schema.Int,
  }),
  at: Schema.Finite,
});

export type Status = typeof Status.Type;

/** What `--json` prints: the status with the bar's and the footer's lines. */
export const StatusJson = Schema.Struct({
  ...Status.fields,
  bar: Line,
  footer: Line,
});

export type StatusJson = typeof StatusJson.Type;

export interface Reads {
  /** The open held items. */
  readonly held: ReadonlyArray<Pick<Held, "title" | "createdAt">>;
  readonly live: ReadonlyArray<LiveItem>;
  readonly machines: ReadonlyArray<
    Pick<Machine, "id" | "connected" | "version">
  >;
  /** The work that isn't done. */
  readonly work: ReadonlyArray<Pick<Work, "state">>;
  readonly at: number;
}

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

const countOf = (work: Reads["work"], state: Work["state"]) =>
  work.filter((each) => each.state === state).length;

/** Each state's count in the order the states first appear, such as `2 running, 1 idle`. */
const byState = (states: ReadonlyArray<string>) =>
  [...Map.groupBy(states, (state) => state)]
    .map(([state, group]) => `${group.length} ${state}`)
    .join(", ");

export const build = (reads: Reads): Status => {
  const needs = reads.held
    .map((item) => ({
      kind: "needs" as const,
      title: item.title,
      path: decisionsPath,
      at: DateTime.toEpochMillis(item.createdAt),
    }))
    .toSorted((a, b) => b.at - a.at);

  const workers = reads.machines
    .filter((machine) => machine.connected)
    .map((machine) => machine.id);

  const swapped = reads.machines.flatMap((machine) => {
    const built = buildOf(machine.version);

    return machine.connected && built?.swapped === true
      ? [{ machine: machine.id, commit: built.commit }]
      : [];
  });

  const sessions = reads.live.filter(LiveItem.guards.Session).map((item) => ({
    id: item.session,
    title: item.title,
    role: item.role,
    state: item.state,
    coordinator: item.coordinator,
  }));

  const work = {
    open: reads.work.length,
    backlog: countOf(reads.work, "backlog"),
    todo: countOf(reads.work, "todo"),
    inProgress: countOf(reads.work, "in-progress"),
    review: countOf(reads.work, "review"),
  };

  const summary = [
    needs.length === 0
      ? "Nothing needs you"
      : `${needs.length} ${needs.length === 1 ? "thing needs" : "things need"} you`,
    ...(sessions.length === 0
      ? []
      : [
          `${plural(sessions.length, "session", "sessions")} live (${byState(sessions.map((session) => session.state))})`,
        ]),
    ...(work.open === 0
      ? []
      : [plural(work.open, "open work item", "open work items")]),
    ...(workers.length === 0 ? ["no worker live"] : []),
    ...swapped.map(
      (each) => `${each.machine} runs a swapped build (${each.commit})`,
    ),
  ].join("; ");

  return {
    health:
      workers.length === 0 ? "degraded" : needs.length > 0 ? "warning" : "ok",
    summary,
    needs,
    workers,
    swapped,
    sessions,
    work,
    at: reads.at,
  };
};

/** How many of what needs him the tooltip lists, so a long queue doesn't fill the screen. */
const tooltipItems = 10;

const tooltip = (status: Status) =>
  [
    status.summary,
    ...status.needs.slice(0, tooltipItems).map((item) => `- ${item.title}`),
    ...(status.needs.length > tooltipItems
      ? [`... and ${status.needs.length - tooltipItems} more`]
      : []),
    status.workers.length === 0
      ? "No worker live"
      : `Workers: ${status.workers.join(", ")}`,
  ].join("\n");

/** The bar: the count that needs him, empty and hidden when nothing does. */
export const bar = (status: Status): Line => ({
  text:
    status.needs.length === 0
      ? status.health === "degraded"
        ? `${icon} !`
        : ""
      : `${icon} ${status.needs.length}`,
  tooltip: tooltip(status),
  class: `upkeep-${status.health}`,
});

/** The OpenCode footer: the same count, named. */
export const footer = (status: Status): Line => ({
  text:
    status.needs.length === 0
      ? status.health === "degraded"
        ? "upkeep: no worker"
        : ""
      : `upkeep ${status.needs.length}`,
  tooltip: tooltip(status),
  class: `upkeep-${status.health}`,
});

/** What `--json` prints. */
export const json = (status: Status): StatusJson => ({
  ...status,
  bar: bar(status),
  footer: footer(status),
});

/** The plain text of a failure from a call, as one line. */
const describe = (failure: unknown): string => {
  if (!Predicate.isObject(failure)) return String(failure);

  // A call's own failure is inside the `OpFailed` that carries it
  if (Predicate.hasProperty(failure, "failure"))
    return describe(failure.failure);

  const tag = Predicate.hasProperty(failure, "_tag")
    ? String(failure._tag)
    : "failed";

  return Predicate.hasProperty(failure, "message") && failure.message !== ""
    ? `${tag}: ${String(failure.message)}`
    : tag;
};

/** One read, decoded with the contract's schema for what it returns. */
const read = <A>(tag: string, input: unknown, schema: Schema.Decoder<A>) => {
  const op = find(tag);

  if (op === undefined)
    return Effect.fail(
      new StatusFailed({ message: `The server has no ${tag}` }),
    );

  return run(op, input).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(schema)),
    Effect.mapError((error) => new StatusFailed({ message: describe(error) })),
  );
};

/** Reads Held, Live, Machines and Work, and builds the status from them. */
export const fetch = Effect.gen(function* () {
  const [held, live, machines, work] = yield* Effect.all(
    [
      read("held.list", { states: ["open"], area: "all" }, Schema.Array(Held)),
      read("live.snapshot", {}, Schema.Array(LiveItem)),
      read("machines.list", null, Schema.Array(Machine)),
      read(
        "work.list",
        { states: ["backlog", "todo", "in-progress", "review"] },
        Schema.Array(Work),
      ),
    ],
    { concurrency: "unbounded" },
  );

  return build({
    held,
    live,
    machines,
    work,
    at: yield* Clock.currentTimeMillis,
  });
});
