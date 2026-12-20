/**
 * The `SessionMover` port over this machine's OpenCode and its folders. `pack`
 * reads a session and everything under it, its workers and every subagent:
 * a running turn is stopped, each session is exported whole and each folder
 * packed. It changes nothing else, so it can run again. `unpack` lands what
 * `pack` made: the folders first, then each session imported parents first
 * into its folder, then a handoff for the sessions at the top, the one the
 * move was asked for resuming by itself. A failure undoes what it made, and a
 * second run finds the copies it already made by the move they carry. A
 * service that's down or refuses is `MoveStepFailed` with its reason.
 */
import { SessionId } from "@upkeep/api/ids";
import {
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
import { type Folders, make as makeFolders, type Landed } from "./Folders.ts";
import { handoffOf } from "./handoff.ts";
import { movedOf, retarget, wasArchived } from "./placement.ts";

/** The most sessions one move carries, so a runaway tree can't fill a message. */
export const mostSessions = 200;

const decodeSession = Schema.decodeUnknownSync(SessionId);

const why = (error: SessionError | CallError) =>
  Predicate.isTagged(error, "SessionGone")
    ? `${error.session} isn't on this machine`
    : Predicate.isTagged(error, "OpenCodeRejected")
      ? `OpenCode refused (${error.status}): ${error.message}`
      : error.message;

const failing =
  (what: string) =>
  <A, E extends SessionError | CallError, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(
      effect,
      (error) => new MoveStepFailed({ message: `${what}: ${why(error)}` }),
    );

export const layer = Layer.effect(
  SessionMover,
  Effect.gen(function* () {
    const oc = yield* OpenCode;
    const identity = yield* Identity;
    const config = yield* WorkerConfig;

    const folders: Folders = yield* makeFolders(
      yield* config.section("checkouts", CheckoutsConfig),
    );

    /** A session and its subagents at any depth, parents first. */
    const treeOf = Effect.fnUntraced(function* (root: string) {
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

    const pack = Effect.fn("Mover.pack")(function* (input: PackRequest) {
      const active = new Set(
        yield* oc.active().pipe(failing("Couldn't read which sessions work")),
      );

      const all: Array<Wire.SessionInfo> = [];

      for (const top of [input.session, ...input.members])
        for (const info of yield* treeOf(top))
          if (!all.some((each) => each.id === info.id)) all.push(info);

      if (all.length > mostSessions)
        return yield* new MoveStepFailed({
          message: `${input.session} has more than ${mostSessions} sessions under it`,
        });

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

      const directories = [
        ...new Set(sessions.map((session) => session.directory)),
      ];

      return {
        sessions,
        folders: yield* Effect.forEach(directories, folders.pack),
      };
    });

    const known = (id: string) =>
      oc.get(id).pipe(
        Effect.map(Option.some),
        Effect.catchTag("SessionGone", () => Effect.succeed(Option.none())),
      );

    const unpack = Effect.fn("Mover.unpack")(function* (input: UnpackRequest) {
      const move = String(input.move);
      const to = identity.machine;
      const imported: Array<string> = [];
      const landed = new Map<string, Landed>();

      const undo = Effect.gen(function* () {
        for (const id of imported.toReversed())
          yield* oc.interrupt(id).pipe(Effect.ignore);

        for (const id of imported.toReversed())
          yield* oc.remove(id).pipe(Effect.ignore);

        for (const each of landed.values())
          if (each.made !== undefined) yield* folders.remove(each.made);
      });

      const land = Effect.gen(function* () {
        const copies = yield* Effect.forEach(input.pack.sessions, (session) =>
          known(session.id).pipe(failing(`Couldn't read ${session.id}`)),
        );

        const already = copies.every(
          (copy) =>
            Option.isSome(copy) &&
            copy.value.time.archived === undefined &&
            movedOf(copy.value.metadata) === move,
        );

        if (already)
          return {
            sessions: input.pack.sessions.map((session, index) => ({
              id: session.id,
              directory:
                Option.getOrUndefined(copies[index] ?? Option.none())?.location
                  .directory ?? session.directory,
            })),
          } satisfies Unpacked;

        for (const folder of input.pack.folders)
          landed.set(folder.directory, yield* folders.land(move, folder));

        const directoryOf = (session: PackedSession) =>
          landed.get(session.directory)?.directory ?? session.directory;

        for (const session of input.pack.sessions) {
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

        const tops = input.pack.sessions.filter(
          (session) => session.parent === null,
        );

        for (const session of tops) {
          const isRoot = session.id === input.session;
          const folder = landed.get(session.directory);

          yield* oc
            .handoff(
              session.id,
              handoffOf({
                from: input.from,
                to,
                running: session.running,
                landing: folder,
                pack: input.pack.folders.find(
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
              }),
              isRoot || session.running,
            )
            .pipe(failing(`Couldn't send ${session.id} its handoff`));
        }

        return {
          sessions: input.pack.sessions.map((session) => ({
            id: session.id,
            directory: directoryOf(session),
          })),
        } satisfies Unpacked;
      });

      return yield* land.pipe(Effect.tapError(() => undo));
    });

    return SessionMover.of({ pack, unpack });
  }),
);
