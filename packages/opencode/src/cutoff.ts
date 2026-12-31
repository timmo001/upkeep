/**
 * The second guard on a machine cut off from the server, for when the worker
 * is dead, crash-looping or frozen while OpenCode works on. The worker keeps
 * what it goes by in a file in its state folder; this reads it before each
 * step and tool call, and a session it covers that has gone unheard past the
 * deadline is interrupted and held back. It also looks at the running sessions
 * every few seconds, so a long tool call is interrupted without waiting for
 * it. It can't end the commands a session left in the background, which a
 * plugin has no way to; the worker does once it's running again. It also
 * leaves a mark that it's loaded in this service, which the worker looks for
 * before it tells the server sessions can be handed over from here.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the plugin imports nothing from Upkeep, so it reads the worker's file with plain Bun and Node */
import { Clock, Effect, Option, Schedule, Schema, Stream } from "effect";
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ownRegistration } from "./service";

const decodeKept = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      heard: Schema.Finite,
      stopAfter: Schema.Finite,
      byHand: Schema.Boolean,
      armed: Schema.Boolean,
      covered: Schema.Array(Schema.String),
      held: Schema.Array(Schema.String),
    }),
  ),
);

type Kept = Option.Option.Value<ReturnType<typeof decodeKept>>;

type Env = Readonly<Record<string, string | undefined>>;

const decodeId = Schema.decodeUnknownOption(Schema.NonEmptyString);

/** `upkeep` under `XDG_STATE_HOME` or `~/.local/state`, as the worker has it. */
const folderOf = (env: Env) => {
  if (env.XDG_STATE_HOME !== undefined && env.XDG_STATE_HOME !== "")
    return join(env.XDG_STATE_HOME, "upkeep");

  return env.HOME === undefined || env.HOME === ""
    ? undefined
    : join(env.HOME, ".local", "state", "upkeep");
};

const missing = (error: Error) => "code" in error && error.code === "ENOENT";

/** A wall clock this far behind the last time heard was set back, so how long it's been is unknown. */
const setBackBy = 5_000;

/**
 * The worker's file, read again only when it has changed. None without one;
 * one that can't be read, having been read before, counts as never heard.
 */
const readerOf = (file: string) => {
  let stamp: string | undefined;
  let read: Kept | undefined;
  let good: Kept | undefined;

  const unheard = () =>
    good === undefined ? undefined : { ...good, heard: 0 };

  return async () => {
    try {
      const found = await stat(file);
      const now = `${found.ino}:${found.mtimeMs}:${found.size}`;

      if (now === stamp) return read;

      const kept = decodeKept(await Bun.file(file).text());

      if (Option.isSome(kept)) good = kept.value;

      read = Option.isSome(kept) ? kept.value : unheard();
      stamp = now;

      return read;
    } catch (error) {
      stamp = undefined;

      return error instanceof Error && missing(error) ? undefined : unheard();
    }
  };
};

/** What the guard needs of the host. */
export interface Host<Id extends string> {
  readonly parentOf: (session: Id) => Effect.Effect<Id | undefined, unknown>;
  readonly interrupt: (session: Id) => Effect.Effect<unknown, unknown>;
  /** Each session as its turn ends, however it does. */
  readonly ended: Stream.Stream<Id, unknown>;
}

/**
 * Marks the guard as loaded when this is the machine's own service, and gives
 * back what each step and tool call waits on: it returns once the session may
 * go on, at once unless it's cut off.
 */
export const make = <Id extends string>(
  host: Host<Id>,
  env: Env = process.env,
) =>
  Effect.gen(function* () {
    const folder = folderOf(env);

    if (folder === undefined) return (_session: Id) => Effect.void;

    const read = readerOf(join(folder, "worker-cutoff.json"));
    const parents = new Map<Id, Id | undefined>();
    /** Sessions with a step or tool call since their last turn ended. */
    const running = new Set<Id>();

    const parentOf = (session: Id) =>
      parents.has(session)
        ? Effect.succeed(parents.get(session))
        : host.parentOf(session).pipe(
            Effect.tap((parent) =>
              Effect.sync(() => {
                parents.set(session, parent);
              }),
            ),
          );

    /** The session and every one it's a subagent of, as far as they can be read. */
    const lineOf = Effect.fnUntraced(function* (session: Id) {
      const line = new Set([session]);
      let whole = true;

      // A set yields what's added while it's walked, so every parent is reached
      for (const each of line) {
        const parent = yield* parentOf(each).pipe(
          Effect.catchCause(() => {
            whole = false;

            return Effect.succeed(undefined);
          }),
        );

        if (parent !== undefined) line.add(parent);
      }

      return { ids: [...line], whole };
    });

    /** Why a session mustn't go on: held, or covered and unheard too long. */
    const stopped = Effect.fnUntraced(function* (session: Id) {
      const kept = yield* Effect.promise(read);

      if (kept === undefined || kept.byHand || !kept.armed) return undefined;

      const since = (yield* Clock.currentTimeMillis) - kept.heard;
      const late = since > kept.stopAfter || since < -setBackBy;

      if (!late && kept.held.length === 0) return undefined;

      const { ids, whole } = yield* lineOf(session);

      if (ids.some((id) => kept.held.includes(id))) return { root: undefined };

      const root = late
        ? ids.find((id) => kept.covered.includes(id))
        : undefined;

      if (root !== undefined) return { root };

      // It may be a subagent of one that's stopped: marked as its own root,
      // which the worker looks up
      return whole ? undefined : { root: session };
    });

    // For the worker to carry it on once the server says it's still this machine's
    const mark = (name: string, root: string) =>
      Effect.tryPromise(async () => {
        const markers = join(folder, "plugin-stopped");

        await mkdir(markers, { recursive: true, mode: 0o700 });
        await writeFile(join(markers, name), root, { mode: 0o600 });
      }).pipe(Effect.ignore);

    /** Interrupts a session that mustn't go on; false when it may. */
    const stop = Effect.fnUntraced(function* (session: Id) {
      const why = yield* stopped(session);

      if (why === undefined) return false;

      if (why.root !== undefined) yield* mark(session, why.root);

      // The interrupt stops this very step, so it can't be waited for here
      yield* host.interrupt(session).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`upkeep: couldn't interrupt ${session}`, cause),
        ),
        Effect.forkDetach,
      );

      return true;
    });

    const hold = Effect.fnUntraced(function* (session: Id) {
      running.add(session);

      // The sleep holds the call back until the interrupt lands
      while (yield* stop(session)) yield* Effect.sleep("5 seconds");
    });

    // The runs server's pid is from inside its sandbox, so it has a mark of its
    // own, by the id its registration is given at each start
    const runs = env.UPKEEP_RUNS_SERVER === "1";
    const own = yield* Effect.promise(() => ownRegistration(env));

    if (own !== undefined) {
      yield* host.ended.pipe(
        Stream.runForEach((session) =>
          Effect.sync(() => {
            running.delete(session);
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("upkeep: the session events stopped", cause),
        ),
        // Subscribed again when they end, or every session seen after that
        // would count as running for good
        Effect.repeat(Schedule.spaced("5 seconds")),
        Effect.forkScoped,
      );

      yield* Effect.sleep("15 seconds").pipe(
        Effect.andThen(
          Effect.suspend(() =>
            Effect.forEach(running, stop, { discard: true }),
          ),
        ),
        Effect.forever,
        Effect.forkScoped,
      );

      yield* Effect.tryPromise(async () => {
        const file = join(
          folder,
          runs ? "plugin-guard-runs.json" : "plugin-guard.json",
        );

        const next = `${file}.${process.pid}`;
        const id = decodeId(own.id);

        if (runs && Option.isNone(id))
          throw new Error("service.json has no id");

        await mkdir(folder, { recursive: true, mode: 0o700 });

        await writeFile(
          next,
          JSON.stringify(
            runs ? { id: Option.getOrThrow(id) } : { pid: process.pid },
          ),
          { mode: 0o600 },
        );

        await rename(next, file);
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("upkeep: couldn't mark the guard as loaded", error),
        ),
      );
    } else if (runs) {
      yield* Effect.logWarning(
        "upkeep: couldn't mark the guard as loaded: service.json can't be read, or names another pid",
      );
    }

    return hold;
  });
