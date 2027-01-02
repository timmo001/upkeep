/**
 * The moves and the machines they go between, followed once for the whole
 * page: the left column's rows and menus, the chat's banner and header menu,
 * and the Machines card and strip all read them from `movingContext` rather
 * than each opening streams of their own. As with the held feed, it subscribes
 * to `moves.changes` first, then loads `moves.list` and `machines.list` and
 * applies any change that landed in between over them; after that it applies
 * one move at a time, and takes the machines from each `machines.changes`,
 * which carries the whole list. The targets have no stream, so they and the
 * moves are loaded again when a session menu opens (`refresh`); loads never
 * overlap, one waits behind the one running. A dropped stream reconnects and
 * loads the lists again.
 */
import { createContext } from "@lit/context";
import type { MachineId } from "@upkeep/api/ids";
import * as MachinesService from "@upkeep/api/machines/Service";
import type { Machine } from "@upkeep/api/machines/Schema";
import type { Move, Moves } from "@upkeep/api/moves/Schema";
import * as MovesService from "@upkeep/api/moves/Service";
import { unauthorized } from "@upkeep/api/remote";
import type { Session } from "@upkeep/api/sessions/Schema";
import * as SessionsService from "@upkeep/api/sessions/Service";
import {
  type Cause,
  DateTime,
  Duration,
  Effect,
  Fiber,
  Latch,
  Option,
  Schedule,
  Stream,
} from "effect";
import { applyMove } from "../sessions/moves.ts";
import type { Connection } from "./held.ts";
import type { Remote } from "./remote.ts";

export interface Moving {
  readonly moves: ReadonlyArray<Move>;
  /** The machines a session can move to. */
  readonly targets: ReadonlyArray<MachineId>;
  /** When the server started, and the machine holding the session copies, as `moves.list` says. */
  readonly since?: DateTime.Utc | undefined;
  readonly keeper?: MachineId | undefined;
  readonly machines: ReadonlyArray<Machine>;
  /** Sessions that asked for one machine and started on another, the last hour's among them once listed. */
  readonly wished: ReadonlyArray<Session>;
  /** Whether the last hour's are listed, so what's drawn from `wished` won't change as they arrive. */
  readonly wishedListed: boolean;
  /** Lists the last hour's, which only Settings, Machines asks for. */
  readonly listWished: () => void;
  readonly connection: Connection;
  /** Loads the moves and targets again, for a menu that is about to open. */
  readonly refresh: () => void;
}

export const emptyMoving: Moving = {
  moves: [],
  targets: [],
  machines: [],
  wished: [],
  wishedListed: false,
  listWished: () => undefined,
  connection: "unpaired",
  refresh: () => undefined,
};

export const movingContext = createContext<Moving>(Symbol("upkeep.moving"));

/** Every move the list tells of: the recent ones, and older ones that still leave a session where it is. */
const known = (list: Moves) => [...list.moves, ...(list.leftThere ?? [])];

/** Follows the moves and machines on `remote` and hands each new state to `emit`. */
export class MovesFeed {
  private watching: Fiber.Fiber<void> | undefined;
  private remote: Remote | undefined;
  private state: Moving;
  private loading = false;
  private queued = false;
  private generation = 0;
  // Stays open once asked, so a reconnect lists them again
  private readonly wishedAsked = Latch.makeUnsafe();

  constructor(private readonly emit: (state: Moving) => void) {
    this.state = {
      ...emptyMoving,
      refresh: () => this.load(),
      listWished: () => {
        this.wishedAsked.openUnsafe();
      },
    };
  }

  private set(state: Moving) {
    this.state = state;
    this.emit(state);
  }

  stop() {
    if (this.watching !== undefined)
      void Effect.runFork(Fiber.interrupt(this.watching));

    this.watching = undefined;
  }

  /** Loads the moves and targets, once the feed has listed them. */
  private load() {
    const { remote } = this;

    if (remote === undefined || this.state.connection !== "connected") return;

    // One load in flight and at most one waiting behind it
    if (this.loading) {
      this.queued = true;

      return;
    }

    this.loading = true;

    const generation = this.generation;

    void remote.runFork(
      Effect.gen({ self: this }, function* () {
        const moves = yield* MovesService.Service;
        const listed = yield* moves.list();

        if (generation === this.generation)
          this.set({
            ...this.state,
            targets: listed.targets,
            since: listed.since,
            keeper: listed.keeper,
            moves: known(listed).reduce(applyMove, this.state.moves),
          });
      }).pipe(
        Effect.ignore,
        Effect.ensuring(
          Effect.sync(() => {
            if (generation !== this.generation) return;

            const again = this.queued;

            this.loading = false;
            this.queued = false;

            if (again) this.load();
          }),
        ),
      ),
    );
  }

  start(remote: Remote | undefined) {
    this.stop();
    this.remote = remote;
    this.generation += 1;
    this.loading = false;
    this.queued = false;

    if (remote === undefined) {
      const { refresh, listWished } = this.state;

      this.set({ ...emptyMoving, refresh, listWished });

      return;
    }

    this.set({ ...this.state, connection: "connecting" });

    const apply = (move: Move) => {
      const moves = applyMove(this.state.moves, move);

      if (moves !== this.state.moves) this.set({ ...this.state, moves });
    };

    const failed = (cause: Cause.Cause<unknown>) => {
      this.set({
        ...this.state,
        connection: Option.isSome(unauthorized(cause))
          ? "refused"
          : "unreachable",
      });
    };

    // Kept over a reconnect, so a card doesn't lose its line while they're listed again
    const wished = new Map<string, Session>();

    const follow = Effect.gen({ self: this }, function* () {
      const moves = yield* MovesService.Service;
      const machines = yield* MachinesService.Service;
      const sessions = yield* SessionsService.Service;

      const keep = (all: ReadonlyArray<Session>) => {
        const found = all.filter((each) => each.wished !== undefined);

        if (found.length === 0) return false;

        for (const each of found) wished.set(each.id, each);

        return true;
      };

      // Changes that land before the lists do are applied over them
      const early: Array<Move> = [];
      let latest: ReadonlyArray<Machine> | undefined;
      let listed = false;

      const following = yield* moves.changes().pipe(
        Stream.runForEach((move) =>
          Effect.sync(() => (listed ? apply(move) : early.push(move))),
        ),
        Effect.forkChild({ startImmediately: true }),
      );

      const watching = yield* machines.changes().pipe(
        Stream.runForEach((all) =>
          Effect.sync(() => {
            latest = all;

            if (listed) this.set({ ...this.state, machines: all });
          }),
        ),
        Effect.forkChild({ startImmediately: true }),
      );

      const starting = yield* sessions.changes().pipe(
        Stream.runForEach((session) =>
          Effect.sync(() => {
            if (keep([session]) && listed)
              this.set({ ...this.state, wished: [...wished.values()] });
          }),
        ),
        Effect.forkChild({ startImmediately: true }),
      );

      const [list, all] = yield* Effect.all([moves.list(), machines.list()], {
        concurrency: 2,
      });

      this.set({
        ...this.state,
        moves: known(list).reduce<ReadonlyArray<Move>>(applyMove, []),
        targets: list.targets,
        since: list.since,
        keeper: list.keeper,
        machines: latest ?? all,
        wished: [...wished.values()],
        connection: "connected",
      });

      for (const move of early) apply(move);

      listed = true;

      const show = Effect.sync(() =>
        this.set({
          ...this.state,
          wished: [...wished.values()],
          wishedListed: true,
        }),
      );

      const wishing = this.wishedAsked.await.pipe(
        Effect.andThen(DateTime.now),
        Effect.flatMap((now) =>
          sessions.list({
            since: DateTime.subtractDuration(now, Duration.hours(1)),
          }),
        ),
        // The cards aren't held back for a list that fails
        Effect.tapError(() => show),
        Effect.retry(Schedule.spaced("5 seconds")),
        Effect.tap((recent) => Effect.sync(() => keep(recent))),
        Effect.andThen(show),
        Effect.andThen(Effect.never),
      );

      yield* Effect.raceFirst(
        wishing,
        Effect.raceFirst(
          Fiber.join(following),
          Effect.raceFirst(Fiber.join(watching), Fiber.join(starting)),
        ),
      );
    }).pipe(
      Effect.tapCause((cause) => Effect.sync(() => failed(cause))),
      Effect.sandbox,
      // A refused token stays refused until the page pairs again
      Effect.retry({
        schedule: Schedule.spaced("5 seconds"),
        while: (cause) => Option.isNone(unauthorized(cause)),
      }),
      // A stream the server ended reconnects and loads the lists again
      Effect.repeat(Schedule.spaced("1 second")),
      Effect.ignore,
    );

    this.watching = remote.runFork(follow);
  }
}
