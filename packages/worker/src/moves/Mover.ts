/**
 * The `SessionMover` port over this machine's OpenCode and its folders. `check`
 * says, without changing anything, whether a move can be carried. `pack`
 * reads a session and everything under it, its workers and every subagent:
 * a running turn is stopped, each session is exported whole and each folder
 * packed, and the pack goes to the server over HTTP. It changes nothing else,
 * so it can run again, and it refuses what `check` would before it stops
 * anything. `unpack` downloads that pack and lands it: the folders first, then
 * each session imported parents first
 * into its folder, then a handoff for the sessions at the top, the one the
 * move was asked for resuming by itself. A failure undoes what it made, and a
 * second run finds the copies it already made by the move they carry, and
 * the handoffs they still lack by the move their text ends with. A
 * service that's down or refuses is `MoveStepFailed` with its reason.
 */
import { SessionId } from "@upkeep/api/ids";
import {
  type MoveCheck,
  MoveStepFailed,
  type PackedSession,
  type PackRequest,
  type Unpacked,
  type UnpackRequest,
} from "@upkeep/api/moves/Schema";
import {
  OpenCode,
  type CallError,
  type SessionError,
} from "@upkeep/opencode-client/Client";
import type * as Wire from "@upkeep/opencode-client/Schema";
import { Effect, Layer, Option, Predicate, Schema } from "effect";
import { CheckoutsConfig } from "../checkouts/Config.ts";
import { WorkerConfig } from "../runtime/Config.ts";
import { Identity } from "../runtime/Hello.ts";
import { SessionMover } from "../runtime/Ports.ts";
import * as LoadedFolders from "../agents/LoadedFolders.ts";
import { type Folders, make as makeFolders, type Landed } from "./Folders.ts";
import { handoffOf } from "./handoff.ts";
import { sizeRefusal } from "./limits.ts";
import { movedOf, retarget, wasArchived } from "./placement.ts";
import { Transfer } from "./Transfer.ts";

/** The most sessions one move carries, so a runaway tree can't fill a message. */
export const mostSessions = 200;

const decodeSession = Schema.decodeUnknownSync(SessionId);

const why = (error: SessionError | CallError) =>
  Predicate.isTagged(error, "SessionGone")
    ? `${error.session} isn't on this machine`
    : Predicate.isTagged(error, "OpenCodeRejected")
      ? `OpenCode refused (${error.status}): ${error.message}`
      : error.message;

const markerOf = (move: string) => `(Upkeep move ${move})`;

const failing =
  (what: string) =>
  <A, E extends SessionError | CallError, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(
      effect,
      (error) => new MoveStepFailed({ message: `${what}: ${why(error)}` }),
    );

/** A session and its subagents at any depth, parents first. */
export const treeOf = Effect.fnUntraced(function* (
  oc: OpenCode["Service"],
  root: string,
) {
  const found: Array<Wire.SessionInfo> = [
    yield* oc.get(root).pipe(failing(`Couldn't read ${root}`)),
  ];

  for (let at = 0; at < found.length && found.length < mostSessions; at++) {
    const parent = found[at];

    if (parent === undefined) break;

    const children = yield* oc
      .children(parent.id)
      .pipe(failing(`Couldn't list ${parent.id}'s subagents`));

    for (const child of children)
      if (!found.some((each) => each.id === child.id)) found.push(child);
  }

  return found;
});

export const layer = Layer.effect(
  SessionMover,
  Effect.gen(function* () {
    const oc = yield* OpenCode;
    const identity = yield* Identity;
    const config = yield* WorkerConfig;
    const transfer = yield* Transfer;

    const folders: Folders = yield* makeFolders(
      yield* config.section("checkouts", CheckoutsConfig),
    );

    /** The folders of a tree's sessions, each once. */
    const directoriesOf = (all: ReadonlyArray<Wire.SessionInfo>) => [
      ...new Set(all.map((info) => info.location.directory)),
    ];

    /** The sessions a move carries: the one asked for and its workers, with their subagents, parents first. */
    const gather = Effect.fnUntraced(function* (input: MoveCheck) {
      const all: Array<Wire.SessionInfo> = [];

      for (const top of [input.session, ...input.members])
        for (const info of yield* treeOf(oc, top))
          if (!all.some((each) => each.id === info.id)) all.push(info);

      if (all.length > mostSessions)
        return yield* new MoveStepFailed({
          message: `${input.session} has more than ${mostSessions} sessions under it`,
        });

      return all;
    });

    /**
     * Why this machine can't carry the move, or nothing when it can. It reads
     * and changes nothing, so it runs before anything is stopped.
     */
    const refusalOf = Effect.fnUntraced(function* (
      input: MoveCheck,
      all: ReadonlyArray<Wire.SessionInfo>,
    ) {
      const root = all.find((info) => info.id === input.session);

      if (
        root !== undefined &&
        root.parentID !== undefined &&
        root.parentID !== null
      )
        return "A subagent can't move on its own: send its parent";

      let bytes = 0;

      for (const directory of directoriesOf(all)) {
        const found = yield* folders.inspect(directory);

        if (found.refusal !== undefined) return found.refusal;

        bytes += found.bytes;
      }

      return sizeRefusal(bytes);
    });

    const check = Effect.fn("Mover.check")(function* (input: MoveCheck) {
      const refusal = yield* refusalOf(input, yield* gather(input));

      return { refusal: refusal ?? null };
    });

    const pack = Effect.fn("Mover.pack")(function* (input: PackRequest) {
      const active = new Set(
        yield* oc.active().pipe(failing("Couldn't read which sessions work")),
      );

      const all = yield* gather(input);

      // Asked again here, since the checkouts may have changed since the move
      // began: nothing is stopped for a move it can't carry
      const refusal = yield* refusalOf(input, all);

      if (refusal !== undefined)
        return yield* new MoveStepFailed({ message: refusal });

      // The turns stop before anything is read, so the copy is the conversation as it ended
      yield* Effect.forEach(
        all.filter((info) => active.has(info.id)),
        (info) =>
          oc
            .interrupt(info.id)
            .pipe(failing(`Couldn't stop ${info.id}'s turn`)),
        { discard: true },
      );

      const sessions = yield* Effect.forEach(all, (info) =>
        oc.exportSession(info.id).pipe(
          failing(`Couldn't export ${info.id}`),
          Effect.map((transcript): PackedSession => ({
            id: decodeSession(info.id),
            parent:
              info.parentID === undefined || info.parentID === null
                ? null
                : decodeSession(info.parentID),
            title: info.title ?? info.id,
            directory: info.location.directory,
            running: active.has(info.id),
            transcript,
          })),
        ),
      );

      const packed = yield* Effect.forEach(directoriesOf(all), folders.pack);

      yield* transfer.upload(String(input.move), {
        sessions,
        folders: packed,
      });

      return {
        sessions: sessions.map((session) => ({
          id: session.id,
          title: session.title,
        })),
        leftBehind: packed.flatMap((folder) =>
          Predicate.isTagged(folder, "Git") ? folder.left : [],
        ),
      };
    });

    const known = (id: string) =>
      oc.get(id).pipe(
        Effect.map(Option.some),
        Effect.catchTag("SessionGone", () => Effect.succeed(Option.none())),
      );

    /** Whether a copy already has its move's handoff, found by the marker the handoff ends with. */
    const handed = Effect.fnUntraced(function* (id: string, move: string) {
      let cursor: string | undefined;

      do {
        const page = yield* oc
          .messages(id, { cursor })
          .pipe(failing(`Couldn't read ${id}'s messages`));

        if (
          page.messages.some((message) =>
            message.text?.includes(markerOf(move)),
          )
        )
          return true;

        cursor = page.next;
      } while (cursor !== undefined);

      return false;
    });

    const unpack = Effect.fn("Mover.unpack")(function* (input: UnpackRequest) {
      const move = String(input.move);
      const to = identity.machine;
      const imported: Array<string> = [];
      const landed = new Map<string, Landed>();

      const pack = yield* transfer.download(move);

      if (!pack.sessions.some((each) => each.id === input.session))
        return yield* new MoveStepFailed({
          message: `The copy sent doesn't hold ${input.session}, the session being moved`,
        });

      // A refusal leaves no copy of the move here, including one an earlier
      // run of it made whose answer was lost with the link
      const undo = Effect.gen(function* () {
        const ours: Array<string> = [];

        for (const session of pack.sessions.toReversed()) {
          const copy = yield* known(session.id).pipe(
            Effect.orElseSucceed(() => Option.none()),
          );

          if (
            imported.includes(session.id) ||
            (Option.isSome(copy) && movedOf(copy.value.metadata) === move)
          )
            ours.push(session.id);
        }

        for (const id of ours) yield* oc.interrupt(id).pipe(Effect.ignore);

        for (const id of ours) yield* oc.remove(id).pipe(Effect.ignore);

        for (const each of landed.values())
          if (each.made !== undefined) {
            yield* LoadedFolders.beforeDelete(oc, each.made.path);
            yield* folders.remove(each.made);
          }
      });

      const land = Effect.gen(function* () {
        const copies = yield* Effect.forEach(pack.sessions, (session) =>
          known(session.id).pipe(failing(`Couldn't read ${session.id}`)),
        );

        const already = copies.every(
          (copy) =>
            Option.isSome(copy) &&
            copy.value.time.archived === undefined &&
            movedOf(copy.value.metadata) === move,
        );

        const tops = pack.sessions.filter((session) => session.parent === null);

        // Copies are stamped when imported, before their handoff, so a landing
        // that died between the two looks done until the handoff is looked for
        const handedOff = already
          ? yield* Effect.filter(tops, (session) => handed(session.id, move))
          : [];

        if (already && handedOff.length === tops.length)
          return {
            sessions: pack.sessions.map((session, index) => ({
              id: session.id,
              directory:
                Option.getOrUndefined(copies[index] ?? Option.none())?.location
                  .directory ?? session.directory,
            })),
          } satisfies Unpacked;

        for (const folder of pack.folders)
          landed.set(folder.directory, yield* folders.land(move, folder));

        const directoryOf = (session: PackedSession) =>
          landed.get(session.directory)?.directory ?? session.directory;

        for (const session of pack.sessions) {
          const there = yield* known(session.id).pipe(
            failing(`Couldn't read ${session.id}`),
          );

          if (Option.isSome(there)) {
            if (
              there.value.time.archived === undefined &&
              movedOf(there.value.metadata) !== move
            )
              return yield* new MoveStepFailed({
                message: `${session.title} (${session.id}) is already on ${to} and not archived`,
              });

            // An archived copy here is the one left by an earlier move away
            if (there.value.time.archived !== undefined)
              yield* oc
                .remove(session.id)
                .pipe(failing(`Couldn't clear the old ${session.id}`));
            else continue;
          }

          const result = yield* oc
            .importSession(
              {
                info: retarget(session.transcript.info, move),
                messages: session.transcript.messages,
              },
              directoryOf(session),
            )
            .pipe(failing(`Couldn't import ${session.id}`));

          if (result === "exists")
            return yield* new MoveStepFailed({
              message: `${session.id} appeared on ${to} while it moved`,
            });

          imported.push(session.id);

          if (wasArchived(session.transcript.info))
            yield* oc
              .update(session.id, { archived: true })
              .pipe(failing(`Couldn't archive ${session.id}`));
        }

        for (const session of tops) {
          if (handedOff.includes(session)) continue;

          const isRoot = session.id === input.session;
          // A copy says what the session did when it was taken, the server
          // what it was doing when its machine went away
          const running = input.carriedOn?.resume ?? session.running;
          const folder = landed.get(session.directory);

          yield* oc
            .handoff(
              session.id,
              `${handoffOf({
                from: input.from,
                to,
                running,
                carriedOn: input.carriedOn !== undefined,
                landing: folder,
                pack: pack.folders.find(
                  (each) => each.directory === session.directory,
                ),
                workers: isRoot
                  ? tops
                      .filter((other) => other.id !== session.id)
                      .map((other) => ({
                        id: other.id,
                        title: other.title,
                        directory: landed.get(other.directory)?.directory,
                      }))
                  : [],
              })}\n\n${markerOf(move)}`,
              input.carriedOn === undefined
                ? isRoot || session.running
                : running,
            )
            .pipe(failing(`Couldn't send ${session.id} its handoff`));
        }

        return {
          sessions: pack.sessions.map((session) => ({
            id: session.id,
            directory: directoryOf(session),
          })),
        } satisfies Unpacked;
      });

      // A link that drops mid-landing doesn't stop it: the landing finishes
      // (or undoes itself), so the repeat the server asks for finds it done
      return yield* land.pipe(
        Effect.tapError(() => undo),
        Effect.uninterruptible,
      );
    });

    return SessionMover.of({ check, pack, unpack });
  }),
);
