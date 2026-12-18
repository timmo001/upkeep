/**
 * Workers on another machine. A coordinator's session keeps the order of
 * machines its workers start on (`Channel.Placement`), and each new one,
 * headless or in a pane, starts on the first in it that's online (for a pane,
 * the first that can make its worktree); an explicit `machine` wins. A
 * headless one on another machine is started and driven by that machine's
 * own Upkeep worker, which makes the worktree from its own checkout and runs
 * it on its own OpenCode, reached through the server down the machine's
 * channel; a pane one gets its worktree there the same way, and opens in an
 * hc terminal there. This holds both ends of those calls: `answer` on the machine
 * that runs the workers, and `remote` for the coordinator's tools and
 * watcher.
 */
import { type Api, Channel, type Domain } from "@upkeep/api";
import { Effect, Schema } from "effect";
import type { WorkersAnswer } from "../Relay";
import type { Checkouts } from "./Checkouts";
import { WorkerFailed } from "./Panes";
import {
  Inspection,
  SessionOutcome,
  StartInput,
  StopResult,
  Worker,
} from "./Shapes";
import type { Workers } from "./Workers";

/** A headless worker on the machine that runs it: its session and what to do with it. */
export const RemoteTarget = Schema.Struct({
  session: Schema.String,
  lines: Schema.optionalKey(Schema.Int),
  text: Schema.optionalKey(Schema.String),
  removeWorktree: Schema.optionalKey(Schema.Boolean),
  discard: Schema.optionalKey(Schema.Boolean),
  /** Taken on by a coordinator rather than started by Upkeep, so it's Upkeep's to stop all the same. */
  taken: Schema.optionalKey(Schema.Boolean),
});

/** What a coordinator's watcher asks a machine: its workers, and the sessions there linked to open tasks, such as ones taken on. */
const ObserveInput = Schema.Struct({ sessions: Schema.Array(Schema.String) });

/** A pane worker's worktree to make on the machine its pane opens on. */
const CheckoutInput = Schema.Struct({
  repo: Schema.String,
  branch: Schema.optionalKey(Schema.String),
});

const Checkout = Schema.Struct({
  directory: Schema.String,
  branch: Schema.String,
});

/** A pane worker's worktree to remove there, once its pane is closed. */
const RemoveInput = Schema.Struct({
  directory: Schema.String,
  discard: Schema.optionalKey(Schema.Boolean),
});

const Removed = Schema.Struct({
  worktree: StopResult.fields.worktree,
  note: StopResult.fields.note,
});

export interface RemoteTarget extends Schema.Schema.Type<typeof RemoteTarget> {}

/** A headless worker as its machine's watcher reads it, for a coordinator's watcher elsewhere. */
export const Observed = Schema.Struct({
  session: Schema.String,
  title: Schema.NullOr(Schema.String),
  directory: Schema.NullOr(Schema.String),
  state: Schema.Literals([
    "working",
    "blocked",
    "idle",
    "done",
    "unknown",
    "unreachable",
    "gone",
    "failed",
  ]),
  outcome: Schema.NullOr(SessionOutcome),
  /** What a blocked one waits on, in a few words. */
  waitingOn: Schema.NullOr(Schema.String),
});

export interface Observed extends Schema.Schema.Type<typeof Observed> {}

const Observation = Schema.Struct({ workers: Schema.Array(Observed) });

const Read = Schema.Struct({ worker: Worker, text: Schema.String });

/** What a machine answers a call with: its result, or why it couldn't. */
const answerOf = <A, I>(ok: Schema.Codec<A, I>) =>
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ ok }),
      Schema.Struct({ failed: Schema.String }),
    ]),
  );

const failedJson = (message: string) => JSON.stringify({ failed: message });

/** One operation a machine answers: decode its input, run it, encode its result. */
const handle =
  <A, I, B, J>(
    input: Schema.Codec<A, I>,
    output: Schema.Codec<B, J>,
    run: (input: A) => Effect.Effect<B, WorkerFailed>,
  ) =>
  (body: string): Effect.Effect<string> =>
    Schema.decodeUnknownEffect(Schema.fromJsonString(input))(body).pipe(
      Effect.mapError(
        (error) =>
          new WorkerFailed({
            message: `That call isn't one this machine's Upkeep reads: ${error.message}`,
          }),
      ),
      Effect.flatMap(run),
      Effect.flatMap((value) =>
        Schema.encodeEffect(answerOf(output))({ ok: value }).pipe(
          Effect.mapError(
            (error) => new WorkerFailed({ message: error.message }),
          ),
        ),
      ),
      Effect.catch((error) => Effect.succeed(failedJson(error.message))),
    );

/**
 * Answer a coordinator elsewhere from this machine's own workers, which run
 * here as if the coordinator were here: a start always runs headless here,
 * and `observe` reads them as this machine's watcher does. `pack` and
 * `unpack` carry a moving session's folder off this machine or onto it, and
 * `remote` says which repository a folder is.
 */
export const answer = (
  workers: Workers["Service"],
  observe: (
    linked: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<Observed>, WorkerFailed>,
  checkouts?: Checkouts["Service"],
  /** Reply to a permission prompt on this machine's OpenCode. */
  reply?: (
    input: typeof Channel.PromptReply.Type,
  ) => Effect.Effect<void, WorkerFailed>,
): WorkersAnswer => {
  const target = (input: RemoteTarget) => ({ session: input.session });

  const ops = new Map([
    [
      "start",
      handle(StartInput, Worker, (input) =>
        workers.start({
          kind: input.kind,
          prompt: input.prompt,
          ...(input.repo !== undefined && { repo: input.repo }),
          ...(input.directory !== undefined && { directory: input.directory }),
          ...(input.branch !== undefined && { branch: input.branch }),
          ...(input.title !== undefined && { title: input.title }),
          ...(input.model !== undefined && { model: input.model }),
          ...(input.variant !== undefined && { variant: input.variant }),
        }),
      ),
    ],
    [
      "get",
      handle(RemoteTarget, Worker, (input) => workers.get(target(input))),
    ],
    [
      "read",
      handle(RemoteTarget, Read, (input) =>
        workers.read(target(input), { lines: input.lines }),
      ),
    ],
    [
      "send",
      handle(RemoteTarget, Worker, (input) =>
        workers.send(target(input), input.text ?? ""),
      ),
    ],
    [
      "stop",
      handle(RemoteTarget, StopResult, (input) =>
        workers.stop(target(input), {
          removeWorktree: input.removeWorktree,
          discard: input.discard,
          taken: input.taken,
        }),
      ),
    ],
    [
      "inspect",
      handle(RemoteTarget, Inspection, (input) =>
        workers.inspect(target(input)),
      ),
    ],
    [
      "observe",
      handle(ObserveInput, Observation, (input) =>
        Effect.map(observe(input.sessions), (found) => ({ workers: found })),
      ),
    ],
    [
      "checkout",
      handle(CheckoutInput, Checkout, (input) =>
        workers.worktree({
          repo: input.repo,
          ...(input.branch !== undefined && { branch: input.branch }),
        }),
      ),
    ],
    [
      "removeWorktree",
      handle(RemoveInput, Removed, (input) =>
        workers.removeWorktree(input.directory, { discard: input.discard }),
      ),
    ],
    ...(reply === undefined
      ? []
      : ([
          [
            "answerPrompt",
            handle(Channel.PromptReply, Schema.Struct({}), (input) =>
              Effect.as(reply(input), {}),
            ),
          ],
        ] as const)),
    ...(checkouts === undefined
      ? []
      : ([
          [
            "pack",
            handle(Channel.PackInput, Channel.CheckoutPack, (input) =>
              checkouts.pack(input.directory),
            ),
          ],
          [
            "unpack",
            handle(Channel.UnpackInput, Channel.Unpacked, (input) =>
              checkouts.unpack(input.move, input.pack),
            ),
          ],
          [
            "remote",
            handle(Channel.RemoteInput, Channel.RemoteRepo, (input) =>
              Effect.map(checkouts.remote(input.directory), (repo) => ({
                repo,
              })),
            ),
          ],
        ] as const)),
  ]);

  return (op, body) => {
    const run = ops.get(op);

    return run === undefined
      ? Effect.succeed(
          failedJson(`This machine's Upkeep has no ${op} for workers`),
        )
      : run(body);
  };
};

/** Why a machine couldn't be asked: `offline` when it isn't connected. */
export interface Unreachable {
  readonly message: string;
  readonly offline: boolean;
}

/** Carries one call to a machine and brings its answer back, through the server. */
export type Call = (
  machine: string,
  op: Api.MachineOp,
  body: string,
) => Effect.Effect<string, Unreachable>;

/**
 * A headless worker as one on `machine`, so the coordinator finds it there
 * again: the machine's own Upkeep sees it as its own.
 */
const onMachine =
  (machine: string) =>
  (worker: Worker): Worker => ({
    mode: worker.mode,
    kind: worker.kind,
    session: worker.session,
    pane: worker.pane,
    name: worker.name,
    machine,
    directory: worker.directory,
    title: worker.title,
    state: worker.state,
  });

/** A machine whose worker isn't connected, so its workers are unreachable rather than gone. */
export class MachineOffline extends Schema.TaggedError<MachineOffline>()(
  "MachineOffline",
  { message: Schema.String },
) {}

/** A machine being offline, in words an agent can act on. */
const asFailed = <A, R>(
  effect: Effect.Effect<A, WorkerFailed | MachineOffline, R>,
) =>
  effect.pipe(
    Effect.catchTag("MachineOffline", (error) =>
      Effect.fail(new WorkerFailed({ message: error.message })),
    ),
  );

/** The headless workers on other machines, through `call`. */
export const remote = (call: Call) => {
  const request = <A, I, B, J>(
    machine: string,
    op: Api.MachineOp,
    input: Schema.Codec<A, I>,
    output: Schema.Codec<B, J>,
    value: A,
  ) =>
    Effect.gen(function* () {
      const body = yield* Schema.encodeEffect(Schema.fromJsonString(input))(
        value,
      ).pipe(
        Effect.mapError(
          (error) => new WorkerFailed({ message: error.message }),
        ),
      );

      const answered = yield* call(machine, op, body).pipe(
        Effect.mapError((error) =>
          error.offline
            ? new MachineOffline({
                message: `${machine} is unreachable: ${error.message}`,
              })
            : new WorkerFailed({ message: error.message }),
        ),
      );

      const decoded = yield* Schema.decodeUnknownEffect(answerOf(output))(
        answered,
      ).pipe(
        Effect.mapError(
          (error) =>
            new WorkerFailed({
              message: `${machine}'s Upkeep answered in a way this one can't read; update both: ${error.message}`,
            }),
        ),
      );

      if ("failed" in decoded)
        return yield* new WorkerFailed({ message: decoded.failed });

      return decoded.ok;
    });

  /** A worker whose machine isn't connected, as far as can be said of it. */
  const unreachable = (machine: string, session: string): Worker => ({
    mode: "headless",
    kind: "opencode",
    session,
    pane: null,
    name: null,
    machine,
    directory: null,
    title: null,
    state: "unreachable",
  });

  return {
    /** Start one there; it always runs headless, as `answer` starts it. */
    start: (machine: string, input: StartInput) =>
      Effect.map(
        request(machine, "start", StartInput, Worker, input),
        onMachine(machine),
      ).pipe(asFailed),
    /** One worker, `unreachable` while its machine isn't connected rather than gone. */
    get: (machine: string, session: string) =>
      request(machine, "get", RemoteTarget, Worker, { session }).pipe(
        Effect.map(onMachine(machine)),
        Effect.catchTag("MachineOffline", () =>
          Effect.succeed(unreachable(machine, session)),
        ),
      ),
    /** What it said last; an unreachable one is `unreachable` with nothing to read. */
    read: (machine: string, session: string, lines?: number) =>
      Effect.map(
        request(machine, "read", RemoteTarget, Read, {
          session,
          ...(lines !== undefined && { lines }),
        }),
        (read) => ({
          worker: onMachine(machine)(read.worker),
          text: read.text,
        }),
      ).pipe(
        Effect.catchTag("MachineOffline", () =>
          Effect.succeed({ worker: unreachable(machine, session), text: "" }),
        ),
      ),
    send: (machine: string, session: string, text: string) =>
      Effect.map(
        request(machine, "send", RemoteTarget, Worker, { session, text }),
        onMachine(machine),
      ).pipe(asFailed),
    stop: (
      machine: string,
      session: string,
      options?: {
        readonly removeWorktree?: boolean | undefined;
        readonly discard?: boolean | undefined;
        readonly taken?: boolean | undefined;
      },
    ) =>
      Effect.map(
        request(machine, "stop", RemoteTarget, StopResult, {
          session,
          ...(options?.removeWorktree !== undefined && {
            removeWorktree: options.removeWorktree,
          }),
          ...(options?.discard !== undefined && { discard: options.discard }),
          ...(options?.taken !== undefined && { taken: options.taken }),
        }),
        (result) => ({ ...result, worker: onMachine(machine)(result.worker) }),
      ).pipe(asFailed),
    inspect: (machine: string, session: string) =>
      Effect.map(
        request(machine, "inspect", RemoteTarget, Inspection, { session }),
        (inspection) => ({
          ...inspection,
          worker: onMachine(machine)(inspection.worker),
        }),
      ).pipe(asFailed),
    /** Make a pane worker's worktree there, from that machine's own checkout. */
    checkout: (
      machine: string,
      input: { readonly repo: string; readonly branch?: string | undefined },
    ) =>
      request(machine, "checkout", CheckoutInput, Checkout, {
        repo: input.repo,
        ...(input.branch !== undefined && { branch: input.branch }),
      }).pipe(asFailed),
    /** Remove a pane worker's worktree there, keeping one with work in it unless `discard`. */
    removeWorktree: (
      machine: string,
      directory: string,
      discard: boolean | undefined,
    ) =>
      request(machine, "removeWorktree", RemoveInput, Removed, {
        directory,
        ...(discard !== undefined && { discard }),
      }).pipe(asFailed),
    /**
     * Its headless workers as its own watcher reads them, with `linked`, its
     * sessions linked to open tasks, such as ones taken on; offline fails
     * with `MachineOffline`.
     */
    observe: (machine: string, linked: ReadonlyArray<string>) =>
      Effect.map(
        request(machine, "observe", ObserveInput, Observation, {
          sessions: linked,
        }),
        (found) => found.workers,
      ),
  };
};

export type Remote = ReturnType<typeof remote>;

/**
 * The sessions on `machine` that open tasks link to: workers started there,
 * and sessions taken on with `worker_take`, which Upkeep didn't mark.
 */
export const linkedOn = (
  tasks: ReadonlyArray<Domain.Task>,
  machine: string,
): ReadonlyArray<string> => [
  ...new Set(
    tasks.flatMap((task) =>
      task.links.flatMap((link) =>
        link.kind === "session" && link.machine === machine ? [link.ref] : [],
      ),
    ),
  ),
];

/** Each other machine whose sessions open tasks link to, with those sessions, for `Follow`. */
export const linkedByMachine = (
  tasks: ReadonlyArray<Domain.Task>,
): ReadonlyMap<string, ReadonlyArray<string>> =>
  new Map(
    linkedMachines(tasks).map((machine) => [machine, linkedOn(tasks, machine)]),
  );

/** The other machines whose sessions open tasks link to. */
export const linkedMachines = (
  tasks: ReadonlyArray<Domain.Task>,
): ReadonlyArray<string> => [
  ...new Set(
    tasks.flatMap((task) =>
      task.links.flatMap((link) =>
        link.kind === "session" && link.machine !== null ? [link.machine] : [],
      ),
    ),
  ),
];

/** A machine a new worker can start on: this one, or another by name. */
export type Place =
  | { readonly kind: "here" }
  | { readonly kind: "machine"; readonly machine: string };

/** Where a new worker starts: here, on another machine, or nowhere online. */
export type Pick = Place | { readonly kind: "none"; readonly message: string };

/** The machines a new worker may start on, in order, or why there are none. */
export type Candidates =
  | { readonly kind: "candidates"; readonly places: ReadonlyArray<Place> }
  | { readonly kind: "none"; readonly message: string };

/**
 * The machines a coordinator's next worker may start on, in order: `explicit`
 * alone when it's given, else the machines in its session's order that are
 * online, its own machine always counting as online. A session with no order
 * starts it here, as before orders. When none in the order is online, there
 * are none, and `none` says so.
 */
export const candidatesOf = (input: {
  readonly explicit: string | undefined;
  readonly placement: Channel.Placement | null;
  readonly online: ReadonlyArray<string>;
}): Candidates => {
  const here = input.placement?.machine ?? null;

  const placeOf = (machine: string): Place =>
    machine === here ? { kind: "here" } : { kind: "machine", machine };

  if (input.explicit !== undefined)
    return input.explicit === here || input.online.includes(input.explicit)
      ? { kind: "candidates", places: [placeOf(input.explicit)] }
      : {
          kind: "none",
          message: `${input.explicit} is offline: its worker isn't connected to the server, so nothing was started`,
        };

  if (input.placement === null || input.placement.machines.length === 0)
    return { kind: "candidates", places: [{ kind: "here" }] };

  const places = input.placement.machines
    .filter((machine) => machine === here || input.online.includes(machine))
    .map(placeOf);

  return places.length > 0
    ? { kind: "candidates", places }
    : {
        kind: "none",
        message: `None of this session's machines is online (${input.placement.machines.join(", ")}), so nothing was started. Pass machine to start it on one that is.`,
      };
};

/**
 * Where a coordinator's next headless worker starts: the first of its
 * candidates, or nowhere when there are none.
 */
export const pickMachine = (input: {
  readonly explicit: string | undefined;
  readonly placement: Channel.Placement | null;
  readonly online: ReadonlyArray<string>;
}): Pick => {
  const found = candidatesOf(input);

  if (found.kind === "none") return found;

  return found.places[0] ?? { kind: "here" };
};

/**
 * Bring a headless worker on `machine` to the front here, as the dashboard
 * opens a session there: a pane here running its OpenCode over SSH, in the
 * directory that machine's Upkeep has for it. Returns the worker as that
 * machine has it.
 */
export const focusThere = Effect.fnUntraced(function* (
  machine: string,
  session: string,
  ops: {
    /** The worker as that machine's Upkeep has it. */
    readonly get: (
      machine: string,
      session: string,
    ) => Effect.Effect<Worker, WorkerFailed>;
    /** Open and focus it in a pane here, as `Workers.focus` does. */
    readonly focus: Workers["Service"]["focus"];
  },
) {
  const worker = yield* ops.get(machine, session);

  if (worker.state === "gone")
    return yield* new WorkerFailed({
      message: `Session ${session} isn't on ${machine}`,
    });

  if (worker.state === "unreachable")
    return yield* new WorkerFailed({
      message: `${machine} is offline, so its session can't be opened here`,
    });

  yield* ops.focus(
    { session, machine },
    { directory: worker.directory, title: worker.title },
  );

  return worker;
});

/**
 * Start a pane worker on the first of `candidates` that can take it: here, or
 * in an hc terminal on another machine, whose own Upkeep makes the worktree from its
 * own checkout when it's given `repo`. A machine that can't make the worktree
 * is skipped for the next, and when none can, nothing starts and the failure
 * says why for each.
 */
export const startPane = Effect.fnUntraced(function* (
  input: StartInput,
  candidates: Candidates,
  ops: {
    /** Start it here, as this machine always has. */
    readonly here: (input: StartInput) => Effect.Effect<Worker, WorkerFailed>;
    /** Make its worktree on `machine`, from that machine's checkout. */
    readonly checkout: (
      machine: string,
      input: { readonly repo: string; readonly branch?: string | undefined },
    ) => Effect.Effect<{ readonly directory: string }, WorkerFailed>;
    /** Open its terminal through hc on `input.machine`, in `input.directory`. */
    readonly there: (input: StartInput) => Effect.Effect<Worker, WorkerFailed>;
  },
) {
  if (candidates.kind === "none")
    return yield* new WorkerFailed({ message: candidates.message });

  const { machine: _asked, ...rest } = input;
  const skipped: Array<string> = [];

  /** Its result, or why it failed, so the next machine can be tried. */
  const attempt = <A>(effect: Effect.Effect<A, WorkerFailed>) =>
    effect.pipe(
      Effect.map((value) => ({ value, failed: null })),
      Effect.catch((error) => Effect.succeed({ value: null, failed: error })),
    );

  for (const place of candidates.places) {
    if (place.kind === "here") {
      const started = yield* attempt(ops.here(rest));

      if (started.value !== null) return started.value;

      skipped.push(`here: ${started.failed?.message ?? ""}`);
      continue;
    }

    const made =
      input.repo === undefined
        ? null
        : yield* attempt(
            ops.checkout(place.machine, {
              repo: input.repo,
              branch: input.branch,
            }),
          );

    if (made !== null && made.value === null) {
      skipped.push(`${place.machine}: ${made.failed?.message ?? ""}`);
      continue;
    }

    const { repo: _repo, branch: _branch, ...there } = rest;

    return yield* ops.there({
      ...there,
      pane: true,
      machine: place.machine,
      directory: made?.value?.directory ?? input.directory ?? "",
    });
  }

  return yield* new WorkerFailed({
    message: `None of this session's machines could start it, so nothing was started: ${skipped.join("; ")}`,
  });
});

/** Whether a pick needs to know which machines are online. */
export const needsOnline = (input: {
  readonly explicit: string | undefined;
  readonly placement: Channel.Placement | null;
}) =>
  input.explicit !== undefined
    ? input.explicit !== input.placement?.machine
    : input.placement !== null &&
      input.placement.machines.length > 0 &&
      input.placement.machines[0] !== input.placement.machine;
