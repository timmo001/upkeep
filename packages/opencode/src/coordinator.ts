/**
 * The coordinator agent's records. A coordinator is an OpenCode session that
 * keeps going, so it compacts often: its open tasks and its own notes (scope
 * `coordinator`) are given to it in brief, worked out again after each
 * compaction, the compaction is asked to keep what the brief can't bring
 * back, and a compaction is queued when one of its tasks ends. Several
 * coordinators can run at once, so each is given its own tasks (those linked
 * to its session) and any task no open coordinator is linked to.
 */
import { Clock, Effect, Option, Schema } from "effect";
import { runUpkeep } from "./upkeep";

/** The agent this is for, and the scope of its notes. */
export const agent = "coordinator";

const TaskLink = Schema.Struct({
  kind: Schema.String,
  ref: Schema.String,
  machine: Schema.NullOr(Schema.String),
});

const Task = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  state: Schema.String,
  summary: Schema.NullOr(Schema.String),
  links: Schema.Array(TaskLink),
});

export type Task = typeof Task.Type;

const Note = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  expiresAt: Schema.NullOr(Schema.Finite),
  stale: Schema.NullOr(Schema.Struct({ reason: Schema.String })),
});

export type Note = typeof Note.Type;

const decodeTasks = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ tasks: Schema.Array(Task) })),
);

const decodeNotes = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ notes: Schema.Array(Note) })),
);

const call = (operation: string, stdin: string) =>
  runUpkeep(["agent", "call", operation], { stdin, timeout: "15 seconds" });

const linkLine = (links: Task["links"]) =>
  links
    .map(
      (link) =>
        `${link.kind} ${link.ref}${link.machine === null ? "" : ` on ${link.machine}`}`,
    )
    .join(", ");

const taskLines = (task: Task) => [
  `- ${task.id} "${task.title}", ${task.state}${task.summary === null ? "" : `: ${task.summary}`}`,
  ...(task.links.length === 0 ? [] : [`  ${linkLine(task.links)}`]),
];

const noteLine = (note: Note) =>
  `- ${note.id}: ${note.text}${note.stale === null ? "" : ` (may be out of date: ${note.stale.reason})`}`;

/**
 * What the coordinator is told of its records: its open tasks and its current
 * notes, or that either couldn't be read.
 */
export const brief = (
  tasks: Option.Option<readonly Task[]>,
  notes: Option.Option<readonly Note[]>,
  now: number,
) => {
  const current = Option.map(notes, (all) =>
    all.filter((note) => note.expiresAt === null || note.expiresAt > now),
  );

  return [
    "You're a coordinator. Upkeep keeps your tasks and your own notes, and this is where they stand now. Your tasks are the open ones linked to your session, plus any no other open coordinator is linked to; another coordinator may be running the rest, so leave them to it. They're read again after each compaction, so read a task in full with `task`, or an earlier conversation with the `opencode2` session tools, when you need detail they leave out.",
    Option.match(tasks, {
      onNone: () => "Your open tasks: Upkeep couldn't be asked for them.",
      onSome: (open) =>
        open.length === 0
          ? "Your open tasks: none."
          : ["Your open tasks:", ...open.flatMap(taskLines)].join("\n"),
    }),
    Option.match(current, {
      onNone: () =>
        `Your notes (scope \`${agent}\`): Upkeep couldn't be asked for them.`,
      onSome: (kept) =>
        kept.length === 0
          ? `Your notes (scope \`${agent}\`): none yet.`
          : [`Your notes (scope \`${agent}\`):`, ...kept.map(noteLine)].join(
              "\n",
            ),
    }),
  ].join("\n\n");
};

/** The sessions a task links on this machine. */
export const linkedSessions = (task: Task) =>
  task.links.flatMap((link) =>
    link.kind === "session" && link.machine === null ? [link.ref] : [],
  );

/**
 * A coordinator's own open tasks: those linked to its session (`worker_start`
 * and `swarm_start` link the calling coordinator), and those no open
 * coordinator is linked to, which any coordinator may pick up.
 */
export const ownTasks = (
  tasks: readonly Task[],
  session: string,
  coordinators: ReadonlySet<string>,
) =>
  tasks.filter((task) => {
    const linked = linkedSessions(task);

    return (
      linked.includes(session) || !linked.some((ref) => coordinators.has(ref))
    );
  });

/**
 * A coordinator's brief from Upkeep as it is now. `isCoordinator` says whether
 * a linked session is an open coordinator session.
 */
export const briefNow = <R>(
  session: string,
  isCoordinator: (session: string) => Effect.Effect<boolean, never, R>,
) =>
  Effect.gen(function* () {
    const [tasks, notes] = yield* Effect.all(
      [
        call("tasks", "{}").pipe(
          Effect.flatMap(decodeTasks),
          Effect.map((result) => result.tasks),
          Effect.option,
        ),
        call("notes", JSON.stringify({ scope: agent })).pipe(
          Effect.flatMap(decodeNotes),
          Effect.map((result) => result.notes),
          Effect.option,
        ),
      ],
      { concurrency: 2 },
    );

    const others = [
      ...new Set(Option.getOrElse(tasks, () => []).flatMap(linkedSessions)),
    ].filter((ref) => ref !== session);

    const coordinators = new Set(
      yield* Effect.filter(others, isCoordinator, { concurrency: 4 }),
    );

    return brief(
      Option.map(tasks, (open) => ownTasks(open, session, coordinators)),
      notes,
      yield* Clock.currentTimeMillis,
    );
  });

/** What a compaction of the coordinator's session is asked to keep. */
export const compactionNote = `This is the coordinator's session. Upkeep keeps its tasks and its notes (scope \`${agent}\`), and both are given to it again after this compaction. In the summary, keep each open task's id, its Inbox thread id, the sessions and panes of its workers, with their machines, and anything waiting on the person. Leave out the detail of finished tasks, which Upkeep keeps.`;

/** Whether a tool call changed the coordinator's tasks or notes. */
export const changesRecords = (tool: string, namespace: string) =>
  tool.startsWith(`${namespace}_task_`) ||
  tool.startsWith(`${namespace}_note_`);

const TaskEditInput = Schema.Struct({ state: Schema.optional(Schema.String) });

/** The field of a tool call's input that says whether it ended a task. */
export const decodeTaskEditInput = (input: typeof Schema.Unknown.Type) =>
  Option.getOrElse(Schema.decodeUnknownOption(TaskEditInput)(input), () => ({
    state: undefined,
  }));

/** Whether a tool call ended a task, moving it to done or failed. */
export const endsTask = (
  tool: string,
  namespace: string,
  { state }: typeof TaskEditInput.Type,
) =>
  tool === `${namespace}_task_edit` && (state === "done" || state === "failed");
