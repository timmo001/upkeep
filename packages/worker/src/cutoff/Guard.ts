/**
 * What a machine that loses the server goes by to stop its agents: when the
 * server was last heard from, which sessions that covers and which were
 * stopped. It's kept in a file in the state folder, which the OpenCode plugin
 * reads before every step and tool call, so the deadline holds while this
 * worker is dead or frozen. It also holds back everything that would nudge,
 * deliver or observe until the sessions have been checked against the server.
 */
import { stopCutOffAfter } from "@upkeep/api/moves/handover";
import * as Registration from "@upkeep/opencode-client/Registration";
import {
  Clock,
  Config,
  Context,
  Effect,
  FileSystem,
  Latch,
  Layer,
  Option,
  Path,
  Schema,
  Semaphore,
} from "effect";

export const Kept = Schema.Struct({
  /** When the server was last heard from, in wall clock milliseconds. */
  heard: Schema.Finite,
  stopAfter: Schema.Finite,
  byHand: Schema.Boolean,
  /** The server may think sessions can be handed over from here. */
  armed: Schema.Boolean,
  covered: Schema.Array(Schema.String),
  /** Sessions the server has no reason to hand over. */
  spared: Schema.Array(Schema.String),
  /** Each session whose turn was stopped, and its root. */
  stopped: Schema.Record(Schema.String, Schema.String),
  /** Stopped however recently the server was heard from. */
  held: Schema.Array(Schema.String),
  /** Roots whose commands were ended, for their nudge to say so. */
  ended: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
});

export type Kept = typeof Kept.Type;

/** How long a session just carried on may look idle before it's believed. */
const startingFor = 30_000;

const KeptJson = Schema.fromJsonString(Kept);

const decodeKept = Schema.decodeUnknownOption(KeptJson);

const encodeKept = Schema.encodeSync(KeptJson);

const decodeMark = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Number })),
);

const sessionName = /^ses[A-Za-z0-9_-]+$/;

export class Guard extends Context.Service<
  Guard,
  {
    readonly read: Effect.Effect<Kept>;
    /** False when the file couldn't be written, so the plugin still reads the old one. */
    readonly update: (change: (kept: Kept) => Kept) => Effect.Effect<boolean>;
    /** Whether the plugin's guard is loaded in the OpenCode service running now, on a worker that hands over. */
    readonly capable: Effect.Effect<boolean>;
    /** A hello is about to say so. */
    readonly telling: (capable: boolean) => Effect.Effect<void>;
    /** The server answered it. */
    readonly told: (capable: boolean) => Effect.Effect<void>;
    /** Sessions the plugin stopped, each with its root. */
    readonly byPlugin: Effect.Effect<Readonly<Record<string, string>>>;
    readonly forgetPlugin: (
      sessions: ReadonlyArray<string>,
    ) => Effect.Effect<void>;
    /** Waits until the sessions here have been checked since the link last came back. */
    readonly settled: Effect.Effect<void>;
    readonly isSettled: Effect.Effect<boolean>;
    readonly close: Effect.Effect<void>;
    readonly open: Effect.Effect<void>;
    /** Leaves a session stopped until the server says whose it is. */
    readonly hold: (session: string) => Effect.Effect<void>;
    readonly carried: (sessions: ReadonlyArray<string>) => Effect.Effect<void>;
    /** Whether a session is stopped, held or just carried on, so nothing is made of it looking idle. */
    readonly quiet: (
      session: string,
      root: string | undefined,
      active: boolean,
    ) => Effect.Effect<boolean>;
    /** A copy of this session is about to be sent. */
    readonly copying: (session: string) => Effect.Effect<void>;
    readonly copied: (session: string) => Effect.Effect<void>;
    /** Copies still on their way when a list was asked for at `since`. */
    readonly sending: (since: number) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("@upkeep/worker/cutoff/Guard") {}

const empty: Kept = {
  heard: 0,
  stopAfter: stopCutOffAfter,
  byHand: false,
  armed: false,
  covered: [],
  spared: [],
  stopped: {},
  held: [],
  ended: [],
};

const waiting = (kept: Kept) =>
  kept.armed || kept.held.length > 0 || Object.keys(kept.stopped).length > 0;

export interface Options {
  /** Whether this worker tells the server sessions can be handed over from it. Off, nothing is ever stopped for being cut off. */
  readonly enabled: boolean;
}

/** The folder the worker and the plugin share: `upkeep` under `XDG_STATE_HOME` or `~/.local/state`. */
export const folder = Effect.gen(function* () {
  const path = yield* Path.Path;

  const state = yield* Config.String("XDG_STATE_HOME").pipe(
    Config.withDefault(""),
  );

  if (state !== "") return path.join(state, "upkeep");

  return path.join(yield* Config.String("HOME"), ".local", "state", "upkeep");
});

export const make = Effect.fnUntraced(function* (options: Options) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* folder;
  const file = path.join(root, "worker-cutoff.json");
  const mark = path.join(root, "plugin-guard.json");
  const markers = path.join(root, "plugin-stopped");

  const found = yield* fs.readFileString(file).pipe(
    Effect.map((text) =>
      // There but unreadable: stopped until the server is heard from
      Option.getOrElse(decodeKept(text), () => ({ ...empty, armed: true })),
    ),
    Effect.orElseSucceed(() => empty),
  );

  let kept: Kept = { ...found, byHand: false, stopAfter: stopCutOffAfter };
  const writing = yield* Semaphore.make(1);
  const latch = yield* Latch.make(!waiting(kept));
  // A hello that says no while sessions are still unchecked disarms only once
  // they are, so the plugin goes on holding them until then
  let disarm = false;
  const starting = new Map<string, number>();
  const uploads = new Map<string, number | undefined>();
  // Whether the file on disk holds what's kept here
  let saved = false;

  const write = Effect.suspend(() => {
    const next = `${file}.new`;

    return fs.makeDirectory(root, { recursive: true, mode: 0o700 }).pipe(
      Effect.andThen(
        fs.writeFileString(next, encodeKept(kept), { mode: 0o600 }),
      ),
      Effect.andThen(fs.rename(next, file)),
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning(`Couldn't write ${file}: ${error.message}`).pipe(
          Effect.as(false),
        ),
      ),
      Effect.tap((written) =>
        Effect.sync(() => {
          saved = written;
        }),
      ),
    );
  });

  yield* write;

  const update = (change: (kept: Kept) => Kept) =>
    writing.withPermit(
      Effect.suspend(() => {
        const next = change(kept);

        if (saved && encodeKept(next) === encodeKept(kept))
          return Effect.succeed(true);

        kept = next;

        return write;
      }),
    );

  const servicePid = Registration.read.pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.map((registration) => registration.pid),
    Effect.orElseSucceed(() => undefined),
  );

  const capable = Effect.gen(function* () {
    if (!options.enabled) return false;

    const loaded = yield* fs.readFileString(mark).pipe(
      Effect.map((text) => Option.getOrUndefined(decodeMark(text))),
      Effect.orElseSucceed(() => undefined),
    );

    return loaded !== undefined && loaded.pid === (yield* servicePid);
  });

  const byPlugin = fs.readDirectory(markers).pipe(
    Effect.orElseSucceed((): Array<string> => []),
    Effect.flatMap((names) =>
      Effect.forEach(
        names.filter((name) => sessionName.test(name)),
        (name) =>
          fs.readFileString(path.join(markers, name)).pipe(
            Effect.map((text) => text.trim()),
            Effect.orElseSucceed(() => ""),
            Effect.map(
              (of) => [name, sessionName.test(of) ? of : name] as const,
            ),
          ),
      ),
    ),
    Effect.map(Object.fromEntries<string>),
  );

  return Guard.of({
    read: Effect.sync(() => kept),
    update,
    capable,
    telling: (value) =>
      value
        ? Effect.flatMap(Clock.currentTimeMillis, (now) => {
            disarm = false;

            return update((old) =>
              old.armed ? old : { ...old, armed: true, heard: now },
            );
          })
        : Effect.void,
    told: (value) =>
      Effect.suspend(() => {
        if (value) return Effect.void;

        if (!Latch.isOpen(latch)) {
          disarm = true;

          return Effect.void;
        }

        return update((old) => ({ ...old, armed: false }));
      }),
    byPlugin,
    forgetPlugin: (sessions) =>
      Effect.forEach(
        sessions.filter((session) => sessionName.test(session)),
        (session) =>
          fs
            .remove(path.join(markers, session), { force: true })
            .pipe(Effect.ignore),
        { discard: true },
      ),
    settled: latch.await,
    isSettled: Effect.sync(() => Latch.isOpen(latch)),
    close: Effect.asVoid(latch.close),
    open: Effect.suspend(() => {
      const late = disarm;
      disarm = false;

      return Effect.andThen(
        late ? update((old) => ({ ...old, armed: false })) : Effect.void,
        Effect.asVoid(latch.open),
      );
    }),
    hold: (session) =>
      update((old) => ({
        ...old,
        held: [...new Set([...old.held, session])],
        stopped: { ...old.stopped, [session]: session },
      })),
    carried: (sessions) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        for (const session of sessions)
          starting.set(session, now + startingFor);
      }),
    quiet: (session, of, active) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        const ids = of === undefined ? [session] : [session, of];

        if (
          ids.some(
            (id) => kept.stopped[id] !== undefined || kept.held.includes(id),
          )
        )
          return true;

        if (active || (starting.get(session) ?? 0) <= now)
          starting.delete(session);

        return starting.has(session);
      }),
    copying: (session) =>
      Effect.suspend(() => {
        uploads.set(session, undefined);

        return update((old) => ({
          ...old,
          covered: [...new Set([...old.covered, session])],
          spared: old.spared.filter((id) => id !== session),
        }));
      }),
    copied: (session) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        uploads.set(session, now);
      }),
    sending: (since) =>
      Effect.sync(() => {
        for (const [session, done] of uploads)
          if (done !== undefined && done < since) uploads.delete(session);

        return [...uploads.keys()];
      }),
  });
});

export const layer = (options: Options) => Layer.effect(Guard, make(options));

/** Where there's no OpenCode, and in tests of other parts: nothing is kept or held back. */
export const layerNone = Layer.succeed(
  Guard,
  Guard.of({
    read: Effect.succeed(empty),
    update: () => Effect.succeed(true),
    capable: Effect.succeed(false),
    telling: () => Effect.void,
    told: () => Effect.void,
    byPlugin: Effect.succeed({}),
    forgetPlugin: () => Effect.void,
    settled: Effect.void,
    isSettled: Effect.succeed(true),
    close: Effect.void,
    open: Effect.void,
    hold: () => Effect.void,
    carried: () => Effect.void,
    quiet: () => Effect.succeed(false),
    copying: () => Effect.void,
    copied: () => Effect.void,
    sending: () => Effect.succeed([]),
  }),
);
