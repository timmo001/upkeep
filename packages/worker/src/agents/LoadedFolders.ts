/**
 * Lets OpenCode go of the folders nothing uses. On a reload it rebuilds every
 * folder it has loaded and answers nothing until it has, so the folders of
 * sessions long ended made a question from home wait. This is the one place
 * that decides whether a folder is free. It rests on debug endpoints an
 * OpenCode update may change, so a failure is one warning and nothing else.
 */
import type { OpenCode } from "@upkeep/opencode-client/Client";
import type * as Wire from "@upkeep/opencode-client/Schema";
import { Duration, Effect, Option } from "effect";
import { markingOfSession } from "./runners/meta.ts";

type Client = OpenCode["Service"];

/** How long each call to OpenCode gets. */
const patience = Duration.seconds(10);

const soon = <A, E, R>(call: Effect.Effect<A, E, R>) =>
  Effect.timeout(call, patience);

/**
 * Whether a session is over: archived, or a subagent of a session Upkeep
 * started and has archived, which OpenCode leaves unarchived.
 */
const over = Effect.fnUntraced(function* (
  oc: Client,
  session: Wire.SessionInfo,
) {
  if (session.time.archived !== undefined) return true;

  let above = session.parentID;

  while (above !== undefined && above !== null) {
    const parent: Wire.SessionInfo = yield* soon(oc.get(above));

    if (
      parent.time.archived !== undefined &&
      Option.isSome(markingOfSession(parent))
    )
      return true;

    above = parent.parentID;
  }

  return false;
});

/** Whether a session that isn't over, or one running a turn, is in the folder. */
const used = Effect.fnUntraced(function* (oc: Client, directory: string) {
  const open = yield* soon(oc.list());

  for (const id of yield* soon(oc.active())) {
    const running =
      open.find((each) => each.id === id) ?? (yield* soon(oc.get(id)));

    if (running.location.directory === directory) return true;
  }

  for (const session of open)
    if (session.location.directory === directory && !(yield* over(oc, session)))
      return true;

  // One started while those were asked about isn't in the list above
  return (yield* soon(oc.list())).some(
    (session) =>
      session.location.directory === directory &&
      !open.some((each) => each.id === session.id),
  );
});

const unloadUnused = Effect.fnUntraced(function* (
  oc: Client,
  directory: string,
) {
  if (yield* used(oc, directory)) return;

  yield* soon(oc.unload(directory));
});

const quietly =
  (failed: string) =>
  <E, R>(effect: Effect.Effect<void, E, R>) =>
    Effect.catch(effect, (error) => Effect.logWarning(failed, error));

/** Unloads the folder of a session that has ended, unless something still uses it. */
export const afterSession = (oc: Client, session: string) =>
  Effect.gen(function* () {
    const { location } = yield* soon(oc.get(session));

    if ((yield* soon(oc.loaded())).includes(location.directory))
      yield* unloadUnused(oc, location.directory);
  }).pipe(quietly(`Couldn't unload the folder of ${session}`));

/**
 * Unloads a folder about to be deleted, and any loaded inside it. Nothing can
 * use it afterwards, and a deleted folder still loaded fails the next reload.
 */
export const beforeDelete = (oc: Client, directory: string) =>
  Effect.gen(function* () {
    for (const loaded of yield* soon(oc.loaded()))
      if (loaded === directory || loaded.startsWith(`${directory}/`))
        yield* soon(oc.unload(loaded));
  }).pipe(quietly(`Couldn't unload ${directory} before deleting it`));

/**
 * Unloads what ended sessions left loaded: the unused folders that an Upkeep
 * session, now archived, worked in. A folder Upkeep doesn't know stays.
 */
export const sweep = (oc: Client) =>
  Effect.gen(function* () {
    const loaded = yield* soon(oc.loaded());

    if (loaded.length === 0) return;

    const ours = new Set(
      // Many pages, and nothing waits on the sweep
      (yield* Effect.timeout(
        oc.list({ archived: true }),
        Duration.minutes(1),
      )).flatMap((session) =>
        Option.isSome(markingOfSession(session))
          ? [session.location.directory]
          : [],
      ),
    );

    for (const directory of loaded)
      if (ours.has(directory)) yield* unloadUnused(oc, directory);
  }).pipe(quietly("Couldn't unload the folders that ended sessions left"));
