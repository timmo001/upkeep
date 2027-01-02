/**
 * Layers for Sessions' and Live's tests and Tear model: their real services
 * over S1's `:memory:` store, with the real Log, Work, Held, Coordinators,
 * Infra, Runs and Checks, and one stand-in worker: Machines and the Channel
 * over in-process `WorkerRpcs` clients that start, message, compact and stop
 * sessions, recording each call. A test or model drives which machines are
 * connected, and makes the next calls fail as a dropped link would. The test
 * clock is set before any service builds, by Runs' base layer.
 */
import {
  type FocusSession,
  NotRunningHere,
  RunnerFailed,
  type StopScript,
  WorkerRpcs,
} from "@upkeep/api/channel";
import { defaultLoadLimits } from "@upkeep/api/infra/Schema";
import { CoordinatorId, MachineId, SessionId } from "@upkeep/api/ids";
import {
  MachineNotFound,
  type Machine,
  type Stopping,
} from "@upkeep/api/machines/Schema";
import { NoMachine } from "@upkeep/api/machines/Schema";
import * as Machines from "@upkeep/api/machines/Service";
import {
  MoveStepFailed,
  type PackRequest,
  type UnpackRequest,
} from "@upkeep/api/moves/Schema";
import {
  type Listed,
  type ModelInfo,
  type ModelRef,
  Profile,
  type Runner,
  type Session,
  type TranscriptMessage,
  MessageNotFound,
} from "@upkeep/api/sessions/Schema";
import {
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  PubSub,
  Ref,
  Schema,
  Scope,
  Stream,
} from "effect";
import { RpcClientError, RpcTest } from "effect/rpc";
import { layerSql as checksLayer } from "../checks/Sql.ts";
import {
  Channel,
  type Change,
  type WorkerClient,
} from "../machines/Channel.ts";
import { Choice, placeWithReason } from "../machines/place.ts";
import { layerMemory as snapshotsMemory } from "../moves/Snapshots.ts";
import { Packs, layerMemory as packsMemory } from "../moves/Packs.ts";
import { layerMemory as filesMemory } from "../requests/Files.ts";
import * as RunsTesting from "../runs/testing.ts";
import { CoordinatorHooks } from "../coordinators/Hooks.ts";
import { layerSql } from "./Sql.ts";

export { start } from "../runs/testing.ts";

export type { Options } from "../runs/testing.ts";

export interface ConnectOptions {
  readonly runners?: ReadonlyArray<Runner>;
  readonly lanes?: number;
  readonly takesRuns?: boolean;
  readonly takesSessions?: boolean;
  /** Its worker can be handed sessions over, and have them handed over. */
  readonly handover?: boolean;
  /** The tools the machine says it has, such as `opencode` for a machine a session can move to. */
  readonly tools?: ReadonlyArray<string>;
  /** Whether it's the machine Herdr sessions go to. */
  readonly herdrHome?: boolean;
  /** A worker built before the catalogue and model methods: calling them dies as an unknown RPC tag does. */
  readonly outdated?: boolean;
  /** Followed sessions stay open after what's in the transcript. */
  readonly open?: boolean;
}

export interface Renamed {
  readonly machine: string;
  readonly session: string;
  readonly title: string;
}

export interface Switched {
  readonly machine: string;
  readonly session: string;
  readonly model: ModelRef;
}

export interface FocusCall extends FocusSession {
  /** The machine whose Herdr window the call was for; `machine` is where the session runs. */
  readonly on: string;
}

export interface Delivery {
  readonly machine: string;
  readonly key: string;
  readonly session: string;
  readonly message: string;
  /** The names of the files that came with it. */
  readonly files?: ReadonlyArray<{ readonly name: string }> | undefined;
  readonly skills?: ReadonlyArray<string> | undefined;
  readonly steer?: boolean | undefined;
}

interface Connection {
  readonly machine: Machine;
  readonly client: WorkerClient | undefined;
}

const droppedLink = () =>
  new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({
      message: "the link dropped",
      cause: "the link dropped",
    }),
  });

/** What a test drives: the stand-in worker's state, and what it recorded. */
export class Fixture extends Context.Service<
  Fixture,
  {
    readonly connect: (
      machine: string,
      options?: ConnectOptions,
    ) => Effect.Effect<void>;
    /** The machine reports the OpenCode service it runs, as its load does. */
    readonly runsOpenCode: (
      machine: string,
      registration: string,
    ) => Effect.Effect<void>;
    /** Drops the machine's link, `awayFor` ago: just now by default, saying why when it could. */
    readonly disconnect: (
      machine: string,
      awayFor?: Duration.Duration,
      reason?: Stopping,
      pausedFor?: string,
    ) => Effect.Effect<void>;
    /** The next this many `startSession` and `message` calls fail as a dropped link does. */
    readonly drop: Ref.Ref<number>;
    /** The next this many `startSession` calls answer interrupted, as a stopping worker does. */
    readonly stopping: Ref.Ref<number>;
    /** `worker.models` dies while this is set, as a service with no model list does. */
    readonly modelsDie: Ref.Ref<boolean>;
    /** `startSession` fails `RunnerFailed` while this is set. */
    readonly runnerFails: Ref.Ref<boolean>;
    /** What `startSession` waits on, once the session is made and before it answers. */
    readonly startGate: Ref.Ref<Effect.Effect<void>>;
    /** What `stopSession` waits on, once the session is stopped and before it answers. */
    readonly stopGate: Ref.Ref<Effect.Effect<void>>;
    /** Run once a model switch has taken effect, before it's answered. */
    readonly switchGate: Ref.Ref<Effect.Effect<void>>;
    /** Holds a machine back, so it takes nothing that doesn't name it, or lets it go. */
    readonly busy: (machine: string, busy: boolean) => Effect.Effect<void>;
    /** Replaces what holds a machine back, and what it's called, as a reading or a rename would. */
    readonly report: (
      machine: string,
      state: Partial<Pick<Machine, "hold" | "load" | "name" | "placement">>,
    ) => Effect.Effect<void>;
    /** `startSession` fails `RunnerFailed` with the message here for a profile that has one, as OpenCode refusing that model does. */
    readonly refusals: Ref.Ref<ReadonlyMap<string, string>>;
    /** Every `worker.message` call that reached a worker, dropped or not, by key. */
    readonly attempts: Effect.Effect<ReadonlyArray<string>>;
    /** Every `worker.startSession` call, dropped or not, by key. */
    readonly startAttempts: Effect.Effect<ReadonlyArray<string>>;
    /** The next `worker.message` is never answered, either lost on the way or arrived. */
    readonly hang: Ref.Ref<"lost" | "late" | undefined>;
    /** The keys of the messages that arrived and were never answered. */
    readonly unanswered: Effect.Effect<ReadonlyArray<string>>;
    /** What a worker delivered: a repeated key is delivered once. */
    readonly delivered: Effect.Effect<ReadonlyArray<Delivery>>;
    /** Sessions started, by key. */
    readonly started: Effect.Effect<
      ReadonlyArray<{ readonly key: string; readonly session: string }>
    >;
    /** The `brief` each start was given, in order. */
    readonly briefs: Effect.Effect<ReadonlyArray<string | undefined>>;
    /** The prompt each start was given, in order. */
    readonly prompts: Effect.Effect<ReadonlyArray<string | undefined>>;
    readonly compacts: Effect.Effect<ReadonlyArray<string>>;
    readonly stops: Effect.Effect<ReadonlyArray<string>>;
    /** The sessions whose turn a worker was asked to stop, leaving them open. */
    readonly interrupts: Effect.Effect<ReadonlyArray<string>>;
    /** The stuck scripts the workers were asked to stop, and did. */
    readonly scriptStops: Effect.Effect<ReadonlyArray<StopScript>>;
    /** Has a script end on its own, so a stop finds nothing running. */
    readonly endScript: (script: string) => Effect.Effect<void>;
    /** Every `worker.renameSession` call that reached a worker. */
    readonly renames: Effect.Effect<ReadonlyArray<Renamed>>;
    /** What every stand-in worker lists for a folder; it runs the commands named there. */
    readonly listed: Ref.Ref<Listed>;
    /** The `worker.catalog` calls, in order. */
    readonly catalogReads: Effect.Effect<
      ReadonlyArray<{
        readonly machine: string;
        readonly session?: string | undefined;
      }>
    >;
    /** The `worker.command` calls that ran. */
    readonly commands: Effect.Effect<
      ReadonlyArray<{
        readonly machine: string;
        readonly name: string;
        readonly text: string;
      }>
    >;
    /** The models every stand-in worker lists. */
    readonly modelList: Ref.Ref<ReadonlyArray<ModelInfo>>;
    /** The machines `worker.models` reached, in order. */
    readonly modelReads: Effect.Effect<ReadonlyArray<string>>;
    /** Every `worker.setSessionModel` call that reached a worker. */
    readonly switches: Effect.Effect<ReadonlyArray<Switched>>;
    /** Every `worker.focusSession` call, by the machine whose window it was for. */
    readonly focuses: Effect.Effect<ReadonlyArray<FocusCall>>;
    /** `focusSession` fails `RunnerFailed` with this message while it's set. */
    readonly focusFails: Ref.Ref<string | undefined>;
    /** `focusSession` fails `NotRunningHere` while this is set, as a worker does that can't find the session. */
    readonly focusGone: Ref.Ref<boolean>;
    /** A session the worker runs, though the server didn't start it, as for a linked session. */
    readonly adopt: (machine: string, session: string) => Effect.Effect<void>;
    /** The worker no longer runs this session: calls for it fail `NotRunningHere`. */
    readonly forget: (session: string) => Effect.Effect<void>;
    readonly transcript: Ref.Ref<ReadonlyArray<TranscriptMessage>>;
    /** While true, a message delivered waits in the session's inbox: its agent never reads it. */
    readonly queued: Ref.Ref<boolean>;
    /** Every `worker.packSession` call, by the machine it reached. */
    readonly packs: Effect.Effect<
      ReadonlyArray<{ readonly machine: string } & PackRequest>
    >;
    /** Every `worker.unpackSession` call, by the machine it reached. */
    readonly unpacks: Effect.Effect<
      ReadonlyArray<{ readonly machine: string } & UnpackRequest>
    >;
    /** `checkMove` refuses with this reason while it's set. */
    readonly checkRefuses: Ref.Ref<string | undefined>;
    /** Every `worker.checkMove` call, by the machine it reached. */
    readonly checks: Effect.Effect<ReadonlyArray<string>>;
    /** `packSession` fails with this reason while it's set. */
    readonly packFails: Ref.Ref<string | undefined>;
    /** `unpackSession` fails with this reason while it's set. */
    readonly unpackFails: Ref.Ref<string | undefined>;
    /** The next this many `unpackSession` calls make their copies and then fail as a dropped link does. */
    readonly unpackDrops: Ref.Ref<number>;
    /** What `packSession` says it left behind. */
    readonly leftBehind: Ref.Ref<ReadonlyArray<string>>;
    /** What a worker was asked to do for moves, in order: `check`, `pack`, `import` (a copy made), `unpack` and `stop`, each with its machine and session. */
    readonly events: Effect.Effect<ReadonlyArray<string>>;
  }
>()("@upkeep/server/sessions/testing/Fixture") {}

const unused = () => Effect.die("not used by Sessions");

export const standIns = Layer.effectContext(
  Effect.gen(function* () {
    const scope = yield* Effect.scope;

    const connections = yield* Ref.make<ReadonlyMap<string, Connection>>(
      new Map(),
    );

    const running = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

    const starts = yield* Ref.make<
      ReadonlyMap<
        string,
        { readonly session: string; readonly machine: string }
      >
    >(new Map());

    const briefs = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
    const prompts = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
    const attempts = yield* Ref.make<ReadonlyArray<string>>([]);
    const startAttempts = yield* Ref.make<ReadonlyArray<string>>([]);
    const delivered = yield* Ref.make<ReadonlyArray<Delivery>>([]);
    const compacts = yield* Ref.make<ReadonlyArray<string>>([]);
    const stops = yield* Ref.make<ReadonlyArray<string>>([]);
    const interrupts = yield* Ref.make<ReadonlyArray<string>>([]);
    const scriptStops = yield* Ref.make<ReadonlyArray<StopScript>>([]);
    const endedScripts = yield* Ref.make<ReadonlyArray<string>>([]);

    const renames = yield* Ref.make<ReadonlyArray<Renamed>>([]);
    const switches = yield* Ref.make<ReadonlyArray<Switched>>([]);
    const modelReads = yield* Ref.make<ReadonlyArray<string>>([]);

    const catalogReads = yield* Ref.make<
      ReadonlyArray<{
        readonly machine: string;
        readonly session?: string | undefined;
      }>
    >([]);

    const commands = yield* Ref.make<
      ReadonlyArray<{
        readonly machine: string;
        readonly name: string;
        readonly text: string;
      }>
    >([]);

    const listed = yield* Ref.make<Listed>({
      commands: [
        { name: "init" },
        { name: "automation", description: "Schedule a job" },
        { name: "server:prompt" },
      ],
      skills: [{ id: "testing", name: "testing" }],
      agents: [{ id: "build", name: "build", mode: "primary" }],
      references: [{ name: "dotfiles", path: "/dotfiles" }],
    });

    const modelList = yield* Ref.make<ReadonlyArray<ModelInfo>>([
      {
        providerID: "stand-in",
        providerName: "Stand-in",
        id: "worker",
        name: "Worker",
        variants: ["low", "high"],
        favorite: true,
        recent: false,
        preferredVariant: "high",
      },
      {
        providerID: "stand-in",
        providerName: "Stand-in",
        id: "other",
        name: "Other",
        variants: [],
        favorite: false,
        recent: false,
        preferredVariant: null,
      },
    ]);

    const focuses = yield* Ref.make<ReadonlyArray<FocusCall>>([]);
    const focusFails = yield* Ref.make<string | undefined>(undefined);
    const focusGone = yield* Ref.make(false);
    const focused = yield* Ref.make<ReadonlySet<string>>(new Set());
    const drop = yield* Ref.make(0);
    const hang = yield* Ref.make<"lost" | "late" | undefined>(undefined);
    const unanswered = yield* Ref.make<ReadonlyArray<string>>([]);
    const stopping = yield* Ref.make(0);
    const runnerFails = yield* Ref.make(false);
    const startGate = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const stopGate = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const switchGate = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const moved = yield* PubSub.unbounded<void>();
    const modelsDie = yield* Ref.make(false);
    const refusals = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

    const transcript = yield* Ref.make<ReadonlyArray<TranscriptMessage>>([]);
    const queued = yield* Ref.make(false);
    /** The keys of the messages a session's agent has read. */
    const read = new Set<string>();

    const packFails = yield* Ref.make<string | undefined>(undefined);
    const unpackFails = yield* Ref.make<string | undefined>(undefined);
    const unpackDrops = yield* Ref.make(0);
    const checkRefuses = yield* Ref.make<string | undefined>(undefined);
    const checks = yield* Ref.make<ReadonlyArray<string>>([]);
    const leftBehind = yield* Ref.make<ReadonlyArray<string>>([]);
    const events = yield* Ref.make<ReadonlyArray<string>>([]);

    // The sessions each move packed, and the copies made on the new machine, as the real workers keep them
    const packed = yield* Ref.make<
      ReadonlyMap<string, ReadonlyArray<SessionId>>
    >(new Map());

    const copies = yield* Ref.make<ReadonlySet<string>>(new Set());

    // A pack goes to the server as a file, as a worker's upload does
    const packs = yield* Packs;

    const packsOf = yield* Ref.make<
      ReadonlyArray<{ readonly machine: string } & PackRequest>
    >([]);

    const unpacksOf = yield* Ref.make<
      ReadonlyArray<{ readonly machine: string } & UnpackRequest>
    >([]);

    const changes = yield* Effect.acquireRelease(
      PubSub.unbounded<Change>(),
      PubSub.shutdown,
    );

    const hereOrGone = (machine: string, session: string) =>
      Ref.get(running).pipe(
        Effect.flatMap((all) =>
          all.get(session) === machine
            ? Effect.void
            : Effect.fail(
                new NotRunningHere({ session: SessionId.make(session) }),
              ),
        ),
      );

    const handlers = (machine: string, open = false) =>
      WorkerRpcs.toLayer({
        "worker.describe": unused,
        "worker.nudge": unused,
        "worker.cancelRun": unused,
        "worker.followRun": () => Stream.die("not used by Sessions"),
        "worker.startSession": ({ key, spec, brief, profile }) =>
          Effect.gen(function* () {
            if (yield* Ref.get(runnerFails))
              return yield* new RunnerFailed({ message: "OpenCode is down" });

            const refusal = (yield* Ref.get(refusals)).get(profile);

            if (refusal !== undefined)
              return yield* new RunnerFailed({ message: refusal });

            const known = (yield* Ref.get(starts)).get(key);

            const id =
              known?.session ??
              `ses_w${(yield* Ref.get(starts)).size + 1}_${machine}`;

            if (known === undefined) {
              yield* Ref.update(starts, (all) =>
                new Map(all).set(key, { session: id, machine }),
              );
              yield* Ref.update(running, (all) =>
                new Map(all).set(id, machine),
              );
              yield* Ref.update(briefs, (all) => [...all, brief]);
              yield* Ref.update(prompts, (all) => [...all, spec.prompt]);
            }

            yield* yield* Ref.get(startGate);

            const session: Session = {
              id: SessionId.make(id),
              title: spec.title,
              role: spec.role,
              owner: {
                coordinator: spec.coordinator ?? CoordinatorId.make("general"),
              },
              why: spec.why,
              profile: Profile.make("stand-in/worker"),
              machine: MachineId.make(machine),
              runner: spec.runner ?? "headless",
              directory: spec.directory ?? "/work",
              state: "running",
              startedAt: yield* DateTime.now,
            };

            return session;
          }),
        "worker.message": ({ key, session, message, files, skills, steer }) =>
          Effect.gen(function* () {
            yield* Ref.update(attempts, (all) => [...all, key]);
            yield* hereOrGone(machine, session);

            const sent = yield* Ref.get(delivered);

            if (sent.some((delivery) => delivery.key === key)) return;

            if (!(yield* Ref.get(queued))) read.add(key);

            yield* Ref.set(delivered, [
              ...sent,
              { machine, key, session, message, files, skills, steer },
            ]);
          }),
        "worker.transcript": ({ session }) =>
          hereOrGone(machine, session).pipe(
            Effect.andThen(Ref.get(transcript)),
            Effect.map((messages) => ({ session, messages })),
          ),
        "worker.transcriptMessage": ({ session, message }) =>
          hereOrGone(machine, session).pipe(
            Effect.andThen(Ref.get(transcript)),
            Effect.flatMap((messages) => {
              const found =
                messages.find((each) => each.id === message) ??
                (read.has(message)
                  ? {
                      id: message,
                      role: "user" as const,
                      text: "",
                      parts: [],
                      at: DateTime.makeUnsafe(0),
                    }
                  : undefined);

              return found === undefined
                ? Effect.fail(new MessageNotFound({ session, message }))
                : Effect.succeed(found);
            }),
          ),
        "worker.followSession": ({ session }) =>
          Stream.unwrap(
            hereOrGone(machine, session).pipe(
              Effect.andThen(Ref.get(transcript)),
              Effect.map((messages) =>
                open
                  ? Stream.concat(Stream.fromIterable(messages), Stream.never)
                  : Stream.fromIterable(messages),
              ),
            ),
          ),
        "worker.compact": ({ session }) =>
          hereOrGone(machine, session).pipe(
            Effect.andThen(Ref.update(compacts, (all) => [...all, session])),
          ),
        "worker.stopSession": ({ session }) =>
          hereOrGone(machine, session).pipe(
            Effect.andThen(Ref.update(stops, (all) => [...all, session])),
            Effect.andThen(
              Ref.update(events, (all) => [
                ...all,
                `stop ${machine} ${session}`,
              ]),
            ),
            Effect.andThen(
              Ref.update(running, (all) => {
                const next = new Map(all);

                next.delete(session);

                return next;
              }),
            ),
            Effect.andThen(Ref.get(stopGate).pipe(Effect.flatten)),
            Effect.as(undefined),
          ),
        "worker.stopLeft": ({ group, invocation }) =>
          Effect.succeed(
            group === "mine.scope" && invocation === "mine"
              ? { command: "bun run dev" }
              : { refused: "It has already ended." },
          ),
        "worker.interruptSession": ({ session }) =>
          hereOrGone(machine, session).pipe(
            Effect.andThen(Ref.update(interrupts, (all) => [...all, session])),
          ),
        "worker.stopScript": (input) =>
          Effect.gen(function* () {
            yield* hereOrGone(machine, input.session);

            if ((yield* Ref.get(endedScripts)).includes(input.script))
              return false;

            yield* Ref.update(scriptStops, (all) => [...all, input]);

            return true;
          }),
        "worker.renameSession": ({ session, title }) =>
          hereOrGone(machine, session).pipe(
            Effect.andThen(
              Ref.update(renames, (all) => [
                ...all,
                { machine, session, title },
              ]),
            ),
          ),
        "worker.catalog": ({ session }) =>
          (session === undefined
            ? Effect.void
            : hereOrGone(machine, session)
          ).pipe(
            Effect.andThen(
              Ref.update(catalogReads, (all) => [...all, { machine, session }]),
            ),
            Effect.andThen(Ref.get(listed)),
          ),
        "worker.command": (input) =>
          hereOrGone(machine, input.session).pipe(
            Effect.andThen(Ref.get(listed)),
            Effect.flatMap((all) =>
              all.commands.some((each) => each.name === input.name)
                ? Ref.updateAndGet(commands, (ran) => [
                    ...ran,
                    { machine, name: input.name, text: input.text },
                  ]).pipe(
                    Effect.map((ran) => ({ message: `msg_cmd${ran.length}` })),
                  )
                : Effect.fail(
                    new RunnerFailed({
                      message: `OpenCode refused (404): Command not found: ${input.name}`,
                    }),
                  ),
            ),
          ),
        "worker.models": () =>
          Ref.update(modelReads, (all) => [...all, machine]).pipe(
            Effect.andThen(Ref.get(modelsDie)),
            Effect.flatMap((dies) =>
              dies
                ? Effect.die("OpenCode has no model list")
                : Ref.get(modelList),
            ),
          ),
        "worker.setSessionModel": ({ session, model }) =>
          hereOrGone(machine, session).pipe(
            Effect.andThen(
              Ref.update(switches, (all) => [
                ...all,
                { machine, session, model },
              ]),
            ),
            Effect.andThen(Ref.get(switchGate).pipe(Effect.flatten)),
          ),
        "worker.focusSession": (input) =>
          Effect.gen(function* () {
            yield* Ref.update(focuses, (all) => [
              ...all,
              { ...input, on: machine },
            ]);

            const failure = yield* Ref.get(focusFails);

            if (failure !== undefined)
              return yield* new RunnerFailed({ message: failure });

            if (yield* Ref.get(focusGone))
              return yield* new NotRunningHere({
                session: SessionId.make(input.session),
              });

            const opened = !(yield* Ref.get(focused)).has(
              `${machine}:${input.session}`,
            );

            yield* Ref.update(focused, (all) =>
              new Set(all).add(`${machine}:${input.session}`),
            );

            return { opened };
          }),
        "worker.notify": unused,
        "worker.inboxSend": unused,
        "worker.inboxWithdraw": unused,
        "worker.selfUpdate": unused,
        "worker.scanRepos": unused,
        "worker.gatherPull": unused,
        "worker.checkMove": ({ session, members }) =>
          Effect.gen(function* () {
            yield* Ref.update(checks, (all) => [...all, machine]);
            yield* Ref.update(events, (all) => [
              ...all,
              ...[session, ...members].map((id) => `check ${machine} ${id}`),
            ]);

            return { refusal: (yield* Ref.get(checkRefuses)) ?? null };
          }),
        "worker.packSession": ({ move, session, members }) =>
          Effect.gen(function* () {
            yield* Ref.update(packsOf, (all) => [
              ...all,
              { machine, move, session, members },
            ]);

            const failure = yield* Ref.get(packFails);

            if (failure !== undefined)
              return yield* new MoveStepFailed({ message: failure });

            const ids = [session, ...members];

            for (const id of ids)
              yield* hereOrGone(machine, id).pipe(
                Effect.tapError(Effect.logError),
                Effect.mapError(
                  () =>
                    new MoveStepFailed({
                      message: `${id} isn't on ${machine}`,
                    }),
                ),
              );

            yield* Ref.update(events, (all) => [
              ...all,
              ...ids.map((id) => `pack ${machine} ${id}`),
            ]);
            yield* Ref.update(packed, (all) => new Map(all).set(move, ids));

            yield* packs
              .write(
                move,
                Stream.make(new TextEncoder().encode(`pack of ${move}`)),
              )
              .pipe(Effect.orDie);

            return {
              sessions: ids.map((id) => ({ id, title: `Session ${id}` })),
              leftBehind: yield* Ref.get(leftBehind),
            };
          }),
        "worker.unpackSession": ({ move, session, from }) =>
          Effect.gen(function* () {
            yield* Ref.update(unpacksOf, (all) => [
              ...all,
              { machine, move, session, from },
            ]);

            const failure = yield* Ref.get(unpackFails);

            if (failure !== undefined) {
              // A refusal leaves no copy here, as the real worker's undo does
              const ids = (yield* Ref.get(packed)).get(move) ?? [session];

              for (const id of ids) {
                const key = `${move}:${id}`;

                if (!(yield* Ref.get(copies)).has(key)) continue;

                yield* Ref.update(
                  copies,
                  (all) => new Set([...all].filter((each) => each !== key)),
                );
                yield* Ref.update(events, (all) => [
                  ...all,
                  `undo ${machine} ${id}`,
                ]);
              }

              return yield* new MoveStepFailed({ message: failure });
            }

            const kept = yield* packs.read(move);

            if (Option.isNone(kept))
              return yield* new MoveStepFailed({
                message: `${move} has no pack to land`,
              });

            const carried = yield* Stream.mkString(
              Stream.decodeText(kept.value),
            );

            // A handover packs nothing: its pack is the session's copy, which names its own
            const ids =
              (yield* Ref.get(packed)).get(move) ??
              (carried.startsWith('{"sessions":[{')
                ? Array.from(carried.matchAll(/"id":"([^"]+)"/g), (found) =>
                    SessionId.make(found[1] ?? ""),
                  )
                : [session]);

            const made: Array<string> = [];

            // A copy a landing made stays: a repeat finds it and makes none
            for (const id of ids) {
              const key = `${move}:${id}`;

              if ((yield* Ref.get(copies)).has(key)) continue;

              made.push(id);
              yield* Ref.update(copies, (all) => new Set(all).add(key));
              yield* Ref.update(events, (all) => [
                ...all,
                `import ${machine} ${id}`,
              ]);
            }

            yield* Ref.update(events, (all) => [
              ...all,
              ...made.map((id) => `unpack ${machine} ${id}`),
            ]);

            // A handover's copy is what runs from here on
            if (!(yield* Ref.get(packed)).has(move))
              yield* Ref.update(running, (all) => {
                const next = new Map(all);

                for (const id of ids) next.set(id, machine);

                return next;
              });

            return {
              sessions: ids.map((id) => ({
                id,
                directory: `/landed/${id}`,
              })),
            };
          }),
      } satisfies Parameters<typeof WorkerRpcs.toLayer>[0]);

    /** The client, but its next calls to start or message a session fail as a dropped link does while `drop` is above 0. */
    const flaky = (client: WorkerClient, outdated: boolean): WorkerClient => {
      const dropped = Effect.gen(function* () {
        const left = yield* Ref.get(drop);

        if (left <= 0) return false;

        yield* Ref.set(drop, left - 1);

        return true;
      });

      return {
        ...client,
        ...(outdated && {
          "worker.catalog": () =>
            Effect.die("Unknown request tag: worker.catalog"),
          "worker.command": () =>
            Effect.die("Unknown request tag: worker.command"),
          "worker.models": () =>
            Effect.die("Unknown request tag: worker.models"),
          "worker.setSessionModel": () =>
            Effect.die("Unknown request tag: worker.setSessionModel"),
          "worker.stopLeft": () =>
            Effect.die("Unknown request tag: worker.stopLeft"),
          "worker.transcriptMessage": () =>
            Effect.die("Unknown request tag: worker.transcriptMessage"),
        }),
        "worker.startSession": (input, options) =>
          Ref.update(startAttempts, (all) => [...all, input.key]).pipe(
            Effect.andThen(dropped),
            Effect.flatMap((failed) =>
              failed
                ? Effect.fail(droppedLink())
                : Ref.getAndUpdate(stopping, (left) =>
                    Math.max(0, left - 1),
                  ).pipe(
                    Effect.flatMap((left) =>
                      left > 0
                        ? Effect.interrupt
                        : client["worker.startSession"](input, options),
                    ),
                  ),
            ),
          ),
        "worker.message": (input, options) =>
          dropped.pipe(
            Effect.flatMap((failed) =>
              failed
                ? Ref.update(attempts, (all) => [...all, input.key]).pipe(
                    Effect.andThen(Effect.fail(droppedLink())),
                  )
                : Ref.getAndSet(hang, undefined).pipe(
                    Effect.flatMap((how) => {
                      if (how === undefined)
                        return client["worker.message"](input, options);

                      const arrived =
                        how === "late"
                          ? client["worker.message"](input, options).pipe(
                              Effect.andThen(
                                Ref.update(unanswered, (all) => [
                                  ...all,
                                  input.key,
                                ]),
                              ),
                            )
                          : Effect.void;

                      return arrived.pipe(Effect.andThen(Effect.never));
                    }),
                  ),
            ),
          ),
        // The landing happens, and its answer is lost with the link
        "worker.unpackSession": (input, options) =>
          client["worker.unpackSession"](input, options).pipe(
            Effect.flatMap((landed) =>
              Ref.get(unpackDrops).pipe(
                Effect.flatMap((left) =>
                  left > 0
                    ? Ref.set(unpackDrops, left - 1).pipe(
                        Effect.andThen(Effect.fail(droppedLink())),
                      )
                    : Effect.succeed(landed),
                ),
              ),
            ),
          ),
      };
    };

    const fixture = Fixture.of({
      connect: (machine, options = {}) =>
        Effect.gen(function* () {
          const id = MachineId.make(machine);

          const client = yield* RpcTest.makeClient(WorkerRpcs).pipe(
            Effect.provide(handlers(machine, options.open)),
            Scope.provide(scope),
          );

          const now = yield* DateTime.now;

          const record: Machine = {
            id,
            version: "0.0.0",
            protocol: 15,
            capabilities: {
              os: "linux",
              arch: "x64",
              runners: options.runners ?? ["headless"],
              tools: options.tools ?? [],
              steps: [],
              ...(options.handover === true && { handover: true }),
            },
            placement: {
              lanes: options.lanes ?? 2,
              takesRuns: options.takesRuns ?? true,
              takesSessions: options.takesSessions ?? true,
              herdrHome: options.herdrHome ?? false,
            },
            connected: true,
            lastSeen: now,
            startedAt: now,
          };

          yield* Ref.update(connections, (all) =>
            new Map(all).set(machine, {
              machine: record,
              client: flaky(client, options.outdated === true),
            }),
          );
          yield* PubSub.publish(changes, { machine: id, connected: true });
        }),
      runsOpenCode: (machine, registration) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const none = { total: 0, used: 0 };

          yield* Ref.update(connections, (all) => {
            const next = new Map(all);
            const known = next.get(machine);

            if (known !== undefined)
              next.set(machine, {
                ...known,
                machine: Object.assign({}, known.machine, {
                  load: {
                    state: "calm" as const,
                    since: now,
                    reading: {
                      at: now,
                      memory: none,
                      swap: none,
                      loadAverage: 0,
                      threads: 1,
                      opencode: registration,
                    },
                  },
                }),
              });

            return next;
          });
        }),
      disconnect: (machine, awayFor = Duration.zero, reason, pausedFor) =>
        Effect.gen(function* () {
          const since = DateTime.subtractDuration(yield* DateTime.now, awayFor);

          yield* Ref.update(connections, (all) => {
            const next = new Map(all);
            const known = next.get(machine);

            if (known !== undefined)
              next.set(machine, {
                machine: Object.assign({}, known.machine, {
                  connected: false,
                  awaySince: since,
                  ...(reason !== undefined && {
                    restart: {
                      reason,
                      ...(pausedFor !== undefined && { pausedFor }),
                      since,
                    },
                  }),
                }),
                client: undefined,
              });

            return next;
          });
          yield* PubSub.publish(changes, {
            machine: MachineId.make(machine),
            connected: false,
          });
        }),
      drop,
      stopping,
      modelsDie,
      runnerFails,
      startGate,
      stopGate,
      switchGate,
      busy: (machine, busy) =>
        Ref.update(connections, (all) => {
          const known = all.get(machine);

          if (known === undefined) return all;

          const { hold: _hold, ...calm } = known.machine;

          return new Map(all).set(machine, {
            client: known.client,
            machine: busy
              ? Object.assign({}, calm, { hold: "fullscreen" as const })
              : calm,
          });
        }).pipe(Effect.andThen(PubSub.publish(moved, undefined))),
      report: (machine, state) =>
        Ref.update(connections, (all) => {
          const known = all.get(machine);

          if (known === undefined) return all;

          const { hold: _hold, ...rest } = known.machine;

          return new Map(all).set(machine, {
            client: known.client,
            machine: Object.assign(rest, state),
          });
        }).pipe(Effect.andThen(PubSub.publish(moved, undefined))),
      refusals,
      attempts: Ref.get(attempts),
      startAttempts: Ref.get(startAttempts),
      hang,
      unanswered: Ref.get(unanswered),
      delivered: Ref.get(delivered),
      prompts: Ref.get(prompts),
      started: Ref.get(starts).pipe(
        Effect.map((all) =>
          [...all.entries()].map(([key, { session }]) => ({ key, session })),
        ),
      ),
      briefs: Ref.get(briefs),
      compacts: Ref.get(compacts),
      stops: Ref.get(stops),
      interrupts: Ref.get(interrupts),
      scriptStops: Ref.get(scriptStops),
      endScript: (script) =>
        Ref.update(endedScripts, (all) => [...all, script]),
      renames: Ref.get(renames),
      modelList,
      listed,
      catalogReads: Ref.get(catalogReads),
      commands: Ref.get(commands),
      modelReads: Ref.get(modelReads),
      switches: Ref.get(switches),
      focuses: Ref.get(focuses),
      focusFails,
      focusGone,
      adopt: (machine, session) =>
        Ref.update(running, (all) => new Map(all).set(session, machine)),
      forget: (session) =>
        Ref.update(running, (all) => {
          const next = new Map(all);

          next.delete(session);

          return next;
        }),
      transcript,
      queued,
      packs: Ref.get(packsOf),
      unpacks: Ref.get(unpacksOf),
      checkRefuses,
      checks: Ref.get(checks),
      packFails,
      unpackFails,
      unpackDrops,
      leftBehind,
      events: Ref.get(events),
    });

    const machinesService = Machines.Service.of({
      list: () =>
        Ref.get(connections).pipe(
          Effect.map((all) =>
            [...all.values()]
              .map((entry) => entry.machine)
              .toSorted((a, b) => a.id.localeCompare(b.id)),
          ),
        ),
      get: (input) =>
        Ref.get(connections).pipe(
          Effect.map((all) => all.get(input.machine)),
          Effect.flatMap((found) =>
            found === undefined
              ? Effect.fail(new MachineNotFound({ machine: input.machine }))
              : Effect.succeed(found.machine),
          ),
        ),
      hello: unused,
      setPlacement: unused,
      setName: unused,
      place: (request, live, options) =>
        Ref.get(connections).pipe(
          Effect.map((all) => {
            const machines = [...all.values()].map((entry) => entry.machine);

            return placeWithReason(
              request,
              options?.anyLoad === true
                ? machines.map(({ load: _load, hold: _hold, ...rest }) => rest)
                : machines,
              live,
              new Map(),
              defaultLoadLimits,
              options?.atWork,
            );
          }),
          Effect.flatMap((placed) =>
            Choice.$is("Placed")(placed)
              ? Effect.succeed(placed.machine)
              : Effect.fail(
                  new NoMachine({
                    request,
                    ...(Choice.$is("Busy")(placed) && { busy: true }),
                  }),
                ),
          ),
        ),
      reportLoad: () => Effect.die("unused"),
      changes: () =>
        Stream.merge(Stream.fromPubSub(changes), Stream.fromPubSub(moved)).pipe(
          Stream.mapEffect(() =>
            Ref.get(connections).pipe(
              Effect.map((all) =>
                [...all.values()].map((entry) => entry.machine),
              ),
            ),
          ),
        ),
      release: () => Effect.void,
      forget: (input) =>
        Ref.get(connections).pipe(
          Effect.flatMap((all) =>
            all.has(input.machine)
              ? Ref.set(
                  connections,
                  new Map([...all].filter(([key]) => key !== input.machine)),
                )
              : Effect.fail(new MachineNotFound({ machine: input.machine })),
          ),
        ),
    });

    const channelService = Channel.of({
      connect: unused,
      worker: (machine) =>
        Ref.get(connections).pipe(
          Effect.map((all) => Option.fromNullishOr(all.get(machine)?.client)),
        ),
      connected: Ref.get(connections).pipe(
        Effect.map((all) =>
          [...all.values()].flatMap((entry) =>
            entry.machine.connected ? [entry.machine.id] : [],
          ),
        ),
      ),
      changes: Stream.fromPubSub(changes),
    });

    const hooks = yield* CoordinatorHooks;

    yield* hooks.registerMachines(
      Ref.get(connections).pipe(
        Effect.map((all) => [...all.values()].map((entry) => entry.machine)),
      ),
    );

    return Context.make(Fixture, fixture).pipe(
      Context.add(Machines.Service, machinesService),
      Context.add(Channel, channelService),
    );
  }),
);

/** The `Schema` the tests decode ids with when they need one. */
export const sessionId = Schema.decodeUnknownSync(SessionId);

/**
 * Sessions' `layerSql` over its stand-in worker, the real Checks and
 * `RunsTesting.layer`, which brings the real Runs, Log, Work, Held,
 * Coordinators and Infra, all exposed, and `Packs` in memory, where the
 * stand-in worker keeps a move's pack as a real worker's upload would.
 * `Fixture` drives the machines.
 */
/** What Sessions runs over, for a test that builds and drops the service itself, as a restart does. */
export const withoutSessions = (options: RunsTesting.Options = {}) =>
  standIns.pipe(
    Layer.provideMerge(snapshotsMemory),
    Layer.provideMerge(packsMemory),
    Layer.provideMerge(filesMemory),
    Layer.provideMerge(checksLayer),
    Layer.provideMerge(RunsTesting.layer(options)),
  );

export const layer = (options: RunsTesting.Options = {}) =>
  layerSql.pipe(Layer.provideMerge(withoutSessions(options)));
