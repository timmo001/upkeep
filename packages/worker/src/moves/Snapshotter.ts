/**
 * Keeps the server's copy of each worker session on this machine up to date,
 * so it could be carried on elsewhere without it: the conversation and its
 * checkouts, packed as a move packs them but with nothing interrupted. It
 * looks every quarter minute, copies a session when a turn of it ends and
 * every three minutes while one runs, and sends nothing for one that hasn't
 * changed. The machine that holds the copies sends none of its own, and a
 * server from before copies is asked once a link.
 */
import { SessionId } from "@upkeep/api/ids";
import * as Infra from "@upkeep/api/infra/Service";
import {
  MoveStepFailed,
  type PackedSession,
  type Transcript,
} from "@upkeep/api/moves/Schema";
import type { Session } from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import { OpenCode } from "@upkeep/opencode-client/Client";
import type * as Wire from "@upkeep/opencode-client/Schema";
import {
  Cause,
  Clock,
  Duration,
  Effect,
  Hash,
  Layer,
  Option,
  Path,
  Predicate,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";
import { Guard } from "../cutoff/Guard.ts";
import { CheckoutsConfig } from "../checkouts/Config.ts";
import { WorkerConfig } from "../runtime/Config.ts";
import { isScratch } from "@upkeep/api/sessions/Schema";
import { Hello, Identity, State } from "../runtime/Hello.ts";
import { make as makeFolders } from "./Folders.ts";
import { sizeRefusal } from "./limits.ts";
import { treeOf } from "./Mover.ts";
import { writtenPaths } from "./scratch.ts";
import { Transfer } from "./Transfer.ts";

export const lookEvery = Duration.seconds(15);

/** How often a session still running is copied. */
export const againEvery = Duration.minutes(3);

const decodeSession = Schema.decodeUnknownSync(SessionId);

/** What the last copy sent was made from. */
interface Sent {
  readonly conversation: number;
  readonly directories: ReadonlyArray<string>;
  readonly folders: number;
}

interface Memory {
  readonly busy: boolean;
  /** OpenCode's updated time when it was last tried. */
  readonly updated: number;
  readonly tried: number;
  readonly failed: boolean;
  readonly sent: Sent | undefined;
}

const updatedOf = (info: Wire.SessionInfo) =>
  info.time.updated ?? info.time.created;

// Anything but a move's own words may quote a transcript, so only its name goes in the log
const reasonOf = (cause: Cause.Cause<unknown>) =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => "something unexpected broke",
    onSome: (error) =>
      error instanceof MoveStepFailed
        ? error.message
        : Predicate.hasProperty(error, "_tag")
          ? String(error._tag)
          : "it failed",
  });

export const make = Effect.gen(function* () {
  const oc = yield* OpenCode;
  const guard = yield* Guard;
  const sessions = yield* Sessions.Service;
  const identity = yield* Identity;
  const transfer = yield* Transfer;
  const config = yield* WorkerConfig;
  const path = yield* Path.Path;

  const folders = yield* makeFolders(
    yield* config.section("checkouts", CheckoutsConfig),
  );

  const memories = new Map<SessionId, Memory>();

  const stampOf = (directories: ReadonlyArray<string>) =>
    Effect.forEach(directories, folders.stamp).pipe(
      Effect.map((stamps) => Hash.string(stamps.join("\0"))),
    );

  /** The one GitHub checkout a scratch session's `edit` and `write` calls wrote in, or nothing when there's none or more. */
  const checkoutWritten = Effect.fnUntraced(function* (
    home: string,
    transcripts: ReadonlyArray<Transcript>,
  ) {
    const parents = new Set(
      writtenPaths(transcripts.flatMap((each) => each.messages)).map((file) =>
        path.dirname(path.resolve(home, file)),
      ),
    );

    const roots = new Set<string>();

    for (const parent of parents) {
      const found = yield* folders.checkoutOf(parent);

      if (found !== undefined) roots.add(found.root);
    }

    return roots.size === 1 ? [...roots][0] : undefined;
  });

  /** Packs the session as it is now and sends it, or why it can't be packed. */
  const copy = Effect.fnUntraced(function* (
    session: SessionId,
    tree: ReadonlyArray<Wire.SessionInfo>,
    conversation: number,
    active: ReadonlySet<string>,
  ) {
    const exported = yield* Effect.forEach(tree, (info) =>
      oc
        .exportSession(info.id)
        .pipe(Effect.map((transcript) => ({ info, transcript }))),
    );

    const home = tree[0]?.location.directory ?? "";

    const checkout =
      isScratch(home) && (yield* folders.checkoutOf(home)) === undefined
        ? yield* checkoutWritten(
            home,
            exported.map((each) => each.transcript),
          )
        : undefined;

    const directoryOf = (info: Wire.SessionInfo) =>
      checkout !== undefined && info.location.directory === home
        ? checkout
        : info.location.directory;

    const directories = [...new Set(tree.map(directoryOf))];
    // Read before the packing, so a change made during it is sent next time
    const stamp = yield* stampOf(directories);

    let bytes = 0;
    let refusal: string | undefined;

    for (const directory of directories) {
      const found = yield* folders.inspect(directory);

      refusal ??= found.refusal;
      bytes += found.bytes;
    }

    refusal ??= sizeRefusal(bytes);

    // The server may hold it the moment it's sent, so it counts from here
    if (refusal === undefined) yield* guard.copying(session);

    const sending = transfer.snapshot(
      session,
      refusal !== undefined
        ? { skipped: refusal }
        : {
            sessions: exported.map(({ info, transcript }): PackedSession => ({
              id: decodeSession(info.id),
              parent:
                info.parentID === undefined || info.parentID === null
                  ? null
                  : decodeSession(info.parentID),
              title: info.title ?? info.id,
              directory: directoryOf(info),
              running: active.has(info.id),
              transcript,
            })),
            folders: yield* Effect.forEach(directories, folders.pack),
          },
    );

    const answer = yield* sending.pipe(Effect.ensuring(guard.copied(session)));

    return {
      answer,
      sent: { conversation, directories, folders: stamp } satisfies Sent,
    };
  });

  /** Copies the session when it's due and has changed; false when the server keeps no copies. */
  const look = Effect.fnUntraced(function* (
    session: Session,
    listed: Wire.SessionInfo | undefined,
    active: ReadonlySet<string>,
  ) {
    const info =
      listed ??
      (yield* oc
        .get(session.id)
        .pipe(
          Effect.catchTag("SessionGone", () =>
            Effect.succeed<Wire.SessionInfo | undefined>(undefined),
          ),
        ));

    // A subagent goes in its parent's copy
    if (
      info === undefined ||
      info.time.archived !== undefined ||
      (info.parentID !== undefined && info.parentID !== null)
    ) {
      memories.delete(session.id);

      return true;
    }

    const memory = memories.get(session.id);
    const now = yield* Clock.currentTimeMillis;
    const busy = active.has(info.id) && session.state !== "waiting";
    const updated = updatedOf(info);

    // Gone from the server since it was sent, so it's sent again
    const lost = memory?.sent !== undefined && session.snapshot === undefined;
    const sent = lost ? undefined : memory?.sent;

    const due =
      memory === undefined ||
      lost ||
      (memory.busy && !busy) ||
      (!busy && updated !== memory.updated) ||
      ((busy || memory.failed) &&
        now - memory.tried >= Duration.toMillis(againEvery));

    if (!due) {
      memories.set(session.id, { ...memory, busy });

      return true;
    }

    const tried = { busy, updated, tried: now };

    return yield* Effect.gen(function* () {
      const tree = yield* treeOf(oc, session.id);

      const newest = yield* oc.messages(session.id, {
        order: "desc",
        limit: 1,
      });

      const conversation = Hash.string(
        JSON.stringify([
          tree.map((each) => [each.id, updatedOf(each)]),
          newest.messages,
        ]),
      );

      if (
        sent !== undefined &&
        sent.conversation === conversation &&
        sent.folders === (yield* stampOf(sent.directories))
      ) {
        memories.set(session.id, { ...tried, failed: false, sent });

        return true;
      }

      const [took, done] = yield* Effect.timed(
        copy(session.id, tree, conversation, active),
      );

      yield* Effect.logDebug(
        `Copied ${session.id} to the server (${done.answer}) in ${Math.round(Duration.toMillis(took))} ms`,
      );

      memories.set(session.id, {
        ...tried,
        failed: false,
        sent: done.answer === "kept" ? done.sent : undefined,
      });

      return done.answer !== "unsupported";
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          if (Cause.hasInterruptsOnly(cause))
            return yield* Effect.failCause(cause);

          if (memory?.failed !== true)
            yield* Effect.logWarning(
              `Couldn't copy ${session.id} to the server: ${reasonOf(cause)}`,
            );

          memories.set(session.id, { ...tried, failed: true, sent });

          return true;
        }),
      ),
    );
  });

  /** One look at each session worth a copy; false once there's no point sending more. */
  const pass = Effect.gen(function* () {
    const live = (yield* sessions.list({
      machine: identity.machine,
      states: ["starting", "running", "waiting", "idle", "compacting"],
    })).filter(
      (session) =>
        session.role !== "coordinator" && session.owner.run === undefined,
    );

    const ids = new Set(live.map((session) => session.id));

    for (const id of memories.keys()) if (!ids.has(id)) memories.delete(id);

    if (live.length === 0) return true;

    const listed = new Map(
      (yield* oc.list()).map((info) => [info.id, info] as const),
    );

    const active = new Set(yield* oc.active());

    for (const session of live)
      if (!(yield* look(session, listed.get(session.id), active))) return false;

    return true;
  });

  return { pass };
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const hello = yield* Hello;
    const infra = yield* Infra.Service;
    const identity = yield* Identity;
    const snapshotter = yield* make;
    const guard = yield* Guard;

    /** Looks for as long as the link lasts; on the machine that holds the copies a look does nothing. */
    const copying = Effect.gen(function* () {
      let failing = false;

      const look = Effect.gen(function* () {
        // Asked every time, so a changed setting is followed without a new link
        const { coordinatorMachine } = yield* infra.settings();

        if (coordinatorMachine === identity.machine) return true;

        // Not before the sessions here have been checked since the link came back
        if (!(yield* guard.isSettled)) return true;

        if (yield* snapshotter.pass) {
          failing = false;

          return true;
        }

        yield* Effect.logInfo(
          "The server keeps no session copies yet, so none are sent",
        );

        return false;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            if (Cause.hasInterruptsOnly(cause))
              return yield* Effect.failCause(cause);

            if (!failing)
              yield* Effect.logWarning(
                `Couldn't look for sessions to copy: ${reasonOf(cause)}`,
              );

            failing = true;

            return true;
          }),
        ),
      );

      while (yield* look) yield* Effect.sleep(lookEvery);
    });

    yield* SubscriptionRef.changes(hello.state).pipe(
      Stream.map(State.$is("Connected")),
      Stream.changes,
      Stream.switchMap((connected) =>
        connected ? Stream.fromEffect(copying) : Stream.empty,
      ),
      Stream.runDrain,
      Effect.forkScoped,
    );
  }),
);
