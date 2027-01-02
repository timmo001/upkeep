/**
 * The hooks that break the cycle between Coordinators and the services that
 * need it: Sessions wakes and starts coordinator sessions, and the brief's
 * enrichment (the wiki's pages, the workers, the repository scan, pull
 * requests) reads Sessions, Wiki, Machines and GitHub, all above it, as do the
 * server's own status rows for a coordinator. A coordinator's list of
 * machines is checked and named against Machines, built above too. The Wiki
 * also gives back a coordinator's state page, and Requests says who answers
 * requests. None can be a dependency of the
 * Coordinators layer, so this is a registry the later parts fill in when
 * their layers build. Until then waking only logs, a brief has nothing but
 * what Coordinators holds, General answers requests, there is no state
 * page and a fresh session fails with `NoRunner`.
 */
import type {
  Brief,
  Coordinator,
  FreshSession,
  Tile,
} from "@upkeep/api/coordinators/Schema";
import type {
  CannotSleep,
  CoordinatorNotFound,
  CoordinatorRetired,
} from "@upkeep/api/coordinators/Schema";
import { CoordinatorId, type SessionId } from "@upkeep/api/ids";
import * as Log from "@upkeep/api/log/Service";
import type { Machine } from "@upkeep/api/machines/Schema";
import type { NotDelivered } from "@upkeep/api/requests/Schema";
import {
  type LinkFailed,
  NoRunner,
  type Session,
} from "@upkeep/api/sessions/Schema";
import type { Work } from "@upkeep/api/work/Schema";
import { Context, type Duration, Effect, Layer, Ref } from "effect";

export interface Wake {
  readonly coordinator: CoordinatorId;
  readonly reason: "handover" | "ask" | "reply" | "check";
  readonly message: string;
  /** Request files that go with it, by id, read as it's delivered. */
  readonly files?: ReadonlyArray<string> | undefined;
  /** The sender starts a fresh session if this can't be woken. */
  readonly startsFresh?: boolean;
  /** A checkpoint request, which is only for the session it's sent to. */
  readonly checkpoint?: boolean;
}

export interface StartFresh {
  readonly coordinator: CoordinatorId;
  readonly handover: string;
  /** `wake` for one started by something sent to it while it slept. */
  readonly reason: FreshSession["reason"] | "wake";
  readonly replaces?: SessionId;
  /** Files that go with the handover, by id. */
  readonly files?: ReadonlyArray<string> | undefined;
  /**
   * Asked once the new session is launched, before anything of the old one
   * changes. False once the caller has given up: the new session is then ended
   * and archived, and the start fails. True means the caller waits it out.
   */
  readonly commit: Effect.Effect<boolean>;
}

/** Something sent to a coordinator that may be asleep. */
export interface WakeUp {
  readonly coordinator: CoordinatorId;
  readonly message: string;
  readonly files?: ReadonlyArray<string> | undefined;
}

export interface Sleep {
  readonly coordinator: CoordinatorId;
  /** A few words for why, kept on the ended session. */
  readonly reason: string;
  /** Only when its session has been idle this long. */
  readonly idleFor?: Duration.Duration;
  /** Records it as asleep, just before its session ends. */
  readonly mark: Effect.Effect<void>;
}

export type SleepOutcome =
  | { readonly busy: CannotSleep["reason"] }
  | { readonly busy: undefined; readonly rest: Effect.Effect<void> };

/** Starts a sleeping coordinator a session with the message; false when it isn't asleep. */
type WakeAsleep = (
  input: WakeUp,
) => Effect.Effect<
  boolean,
  | CoordinatorNotFound
  | CoordinatorRetired
  | NoRunner
  | LinkFailed
  | NotDelivered
>;

interface SessionsImpl {
  /** Ends a coordinator's session so it sleeps, unless something is still going on. */
  readonly sleep: (s: Sleep) => Effect.Effect<SleepOutcome>;
  /** Whether the wake was sent or stored. */
  readonly wake: (w: Wake) => Effect.Effect<boolean>;
  readonly startFresh: (
    s: StartFresh,
  ) => Effect.Effect<Session, NoRunner | LinkFailed>;
  /**
   * After a coordinator's fresh session is attached: the old session's
   * running workers report to the new one. Answers with what's left, which
   * archives the coordinator's idle sessions and the old one.
   */
  readonly settleFresh: (s: {
    readonly replaced: SessionId;
    readonly successor: SessionId;
  }) => Effect.Effect<Effect.Effect<void>>;
  /** The models a limit holds off now, as `<provider>/<id>`. */
  readonly cooled: Effect.Effect<ReadonlySet<string>>;
  readonly session: (id: SessionId) => Effect.Effect<Session | undefined>;
}

/** What Coordinators knows when it asks for the rest of a brief. */
export interface BriefAsk {
  readonly coordinator: Coordinator;
  /** The coordinator's own open work. */
  readonly work: ReadonlyArray<Work>;
  /** The commits to list are those after this; none when it has never checkpointed. */
  readonly since: Brief["lastCheckpointAt"];
}

/** What the higher services add to a brief. */
export type BriefMore = Pick<
  Brief,
  "state" | "decisions" | "workers" | "repos" | "otherRepos" | "wiki"
>;

export const noMore: BriefMore = {
  decisions: [],
  workers: [],
  repos: [],
  otherRepos: [],
  wiki: [],
};

type EnrichBrief = (ask: BriefAsk) => Effect.Effect<BriefMore>;

/** The server's status rows for a coordinator, each read afresh; `marked` is what it says is running that isn't a worker. */
type ServerTiles = (
  coordinator: Coordinator,
  marked: ReadonlyArray<Tile>,
) => Effect.Effect<ReadonlyArray<Tile>>;

/** The machines Upkeep knows, for a coordinator's list of them. */
type Machines = Effect.Effect<ReadonlyArray<Machine>>;

/** A coordinator's saved state page, as the wiki has it now. */
type WikiState = (c: CoordinatorId) => Effect.Effect<string | undefined>;

/** The coordinator that answers requests now, the user's own included. */
type Home = Effect.Effect<CoordinatorId>;

/** Clears the mark of a checkpoint request that was dropped, stored `at`. */
type DropCheckpoint = (
  coordinator: CoordinatorId,
  at: string,
) => Effect.Effect<void>;

export class CoordinatorHooks extends Context.Service<
  CoordinatorHooks,
  {
    readonly registerBrief: (impl: EnrichBrief) => Effect.Effect<void>;
    readonly registerState: (state: WikiState) => Effect.Effect<void>;
    readonly registerTiles: (tiles: ServerTiles) => Effect.Effect<void>;
    readonly registerMachines: (read: Machines) => Effect.Effect<void>;
    readonly machines: Machines;
    readonly registerHome: (home: Home) => Effect.Effect<void>;
    readonly home: Home;
    readonly registerCheckpoints: (drop: DropCheckpoint) => Effect.Effect<void>;
    readonly dropCheckpoint: DropCheckpoint;
    readonly registerSessions: (impl: SessionsImpl) => Effect.Effect<void>;
    readonly registerWakeUp: (wake: WakeAsleep) => Effect.Effect<void>;
    readonly wakeUp: WakeAsleep;
    readonly sleep: SessionsImpl["sleep"];
    readonly enrichBrief: EnrichBrief;
    readonly wikiState: (c: CoordinatorId) => Effect.Effect<string | undefined>;
    readonly serverTiles: ServerTiles;
    readonly wake: (w: Wake) => Effect.Effect<boolean>;
    readonly startFresh: (
      s: StartFresh,
    ) => Effect.Effect<Session, NoRunner | LinkFailed>;
    readonly settleFresh: SessionsImpl["settleFresh"];
    readonly cooled: Effect.Effect<ReadonlySet<string>>;
    readonly session: (id: SessionId) => Effect.Effect<Session | undefined>;
  }
>()("@upkeep/server/coordinators/Hooks") {}

export const layer = Layer.effect(
  CoordinatorHooks,
  Effect.gen(function* () {
    const log = yield* Log.Service;
    const brief = yield* Ref.make<EnrichBrief | undefined>(undefined);
    const state = yield* Ref.make<WikiState | undefined>(undefined);
    const tiles = yield* Ref.make<ServerTiles | undefined>(undefined);
    const sessions = yield* Ref.make<SessionsImpl | undefined>(undefined);
    const known = yield* Ref.make<Machines | undefined>(undefined);
    const answering = yield* Ref.make<Home | undefined>(undefined);
    const checkpoints = yield* Ref.make<DropCheckpoint | undefined>(undefined);
    const waking = yield* Ref.make<WakeAsleep | undefined>(undefined);

    const home = Effect.gen(function* () {
      const read = yield* Ref.get(answering);

      return read ? yield* read : CoordinatorId.make("general");
    });

    const machines = Effect.gen(function* () {
      const read = yield* Ref.get(known);

      return read ? yield* read : [];
    });

    const enrichBrief = Effect.fn("CoordinatorHooks.enrichBrief")(function* (
      ask: BriefAsk,
    ) {
      const impl = yield* Ref.get(brief);

      return impl ? yield* impl(ask) : noMore;
    });

    const wikiState = Effect.fn("CoordinatorHooks.wikiState")(function* (
      c: CoordinatorId,
    ) {
      const read = yield* Ref.get(state);

      return read ? yield* read(c) : undefined;
    });

    const serverTiles = Effect.fn("CoordinatorHooks.serverTiles")(function* (
      coordinator: Coordinator,
      marked: ReadonlyArray<Tile>,
    ) {
      const read = yield* Ref.get(tiles);

      return read ? yield* read(coordinator, marked) : [];
    });

    const dropCheckpoint = Effect.fn("CoordinatorHooks.dropCheckpoint")(
      function* (coordinator: CoordinatorId, at: string) {
        const drop = yield* Ref.get(checkpoints);

        if (drop) yield* drop(coordinator, at);
      },
    );

    const cooled = Effect.gen(function* () {
      const impl = yield* Ref.get(sessions);

      return impl ? yield* impl.cooled : new Set<string>();
    });

    const wake = Effect.fn("CoordinatorHooks.wake")(function* (w: Wake) {
      const impl = yield* Ref.get(sessions);

      if (impl) return yield* impl.wake(w);

      yield* log.append({
        kind: "system",
        text: `Couldn't wake ${w.coordinator}: sessions aren't running`,
        notable: true,
        level: "warn",
        coordinator: w.coordinator,
      });

      return false;
    });

    const startFresh = Effect.fn("CoordinatorHooks.startFresh")(function* (
      s: StartFresh,
    ) {
      const impl = yield* Ref.get(sessions);

      if (impl) return yield* impl.startFresh(s);

      return yield* new NoRunner({});
    });

    const settleFresh = Effect.fn("CoordinatorHooks.settleFresh")(function* (
      s: Parameters<SessionsImpl["settleFresh"]>[0],
    ) {
      const impl = yield* Ref.get(sessions);

      return impl ? yield* impl.settleFresh(s) : Effect.void;
    });

    const session = Effect.fn("CoordinatorHooks.session")(function* (
      id: SessionId,
    ) {
      const impl = yield* Ref.get(sessions);

      return impl ? yield* impl.session(id) : undefined;
    });

    const wakeUp = Effect.fn("CoordinatorHooks.wakeUp")(function* (
      input: WakeUp,
    ) {
      const impl = yield* Ref.get(waking);

      return impl ? yield* impl(input) : false;
    });

    const sleep = Effect.fn("CoordinatorHooks.sleep")(function* (s: Sleep) {
      const impl = yield* Ref.get(sessions);

      if (impl) return yield* impl.sleep(s);

      return { busy: "not-running" as const };
    });

    return CoordinatorHooks.of({
      session,
      registerBrief: (impl) => Ref.set(brief, impl),
      registerState: (read) => Ref.set(state, read),
      registerTiles: (read) => Ref.set(tiles, read),
      registerMachines: (read) => Ref.set(known, read),
      machines,
      registerHome: (read) => Ref.set(answering, read),
      home,
      registerCheckpoints: (drop) => Ref.set(checkpoints, drop),
      dropCheckpoint,
      registerSessions: (impl) => Ref.set(sessions, impl),
      registerWakeUp: (wake) => Ref.set(waking, wake),
      wakeUp,
      sleep,
      enrichBrief,
      wikiState,
      serverTiles,
      wake,
      startFresh,
      settleFresh,
      cooled,
    });
  }),
);
