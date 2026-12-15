/**
 * Follows the coordinator's headless workers on other machines for its
 * watcher, without asking those machines over and over: for each machine it
 * holds the stream of that machine's session events through the server and
 * its channel, and reads the machine's workers once when the stream opens and
 * again only when an event says one may have changed, or when the sessions
 * there linked to open tasks change, such as one just taken on. When the stream ends,
 * as it does when the machine goes offline, the machine is unreachable and
 * its workers keep their last known states until it's back.
 */
import type { Api } from "@upkeep/api";
import { Duration, Effect, Fiber, Ref, type Scope, Stream } from "effect";
import type { Observed } from "./Remote";

/** What's known of one machine's headless workers. */
export interface MachineView {
  /** Whether its events are flowing and its workers were last read. */
  readonly reachable: boolean;
  readonly workers: ReadonlyArray<Observed>;
}

export interface FollowOptions<E1, E2, E3> {
  /** The machine's events, `Connected` first, ending when it goes offline. */
  readonly events: (
    machine: string,
  ) => Effect.Effect<Stream.Stream<Api.MachineEvent, E1>, E2>;
  /** Read the machine's headless workers once, with `linked`, its sessions linked to open tasks. */
  readonly observe: (
    machine: string,
    linked: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<Observed>, E3>;
  /** How long after a stream ends it's opened again, doubling while it can't open, up to `longest`. */
  readonly initial?: Duration.Input;
  readonly longest?: Duration.Input;
}

/**
 * A follower: `follow` sets which machines are followed, each with its
 * sessions linked to open tasks, starting and stopping their streams, and
 * `views` is what's known of each now.
 */
export const make = Effect.fnUntraced(function* <E1, E2, E3>(
  options: FollowOptions<E1, E2, E3>,
): Effect.fn.Return<
  {
    readonly follow: (
      machines: ReadonlyMap<string, ReadonlyArray<string>>,
    ) => Effect.Effect<void>;
    readonly views: Effect.Effect<ReadonlyMap<string, MachineView>>;
  },
  never,
  Scope.Scope
> {
  const scope = yield* Effect.scope;
  const views = yield* Ref.make<ReadonlyMap<string, MachineView>>(new Map());
  const fibers = new Map<string, Fiber.Fiber<void>>();
  const linkedOf = new Map<string, ReadonlyArray<string>>();
  const initial = Duration.fromInputUnsafe(options.initial ?? "2 seconds");
  const longest = Duration.fromInputUnsafe(options.longest ?? "1 minute");

  const set = (machine: string, update: (before: MachineView) => MachineView) =>
    Ref.update(views, (before) => {
      const found = before.get(machine);

      // One no longer followed stays gone
      if (found === undefined) return before;

      return new Map(before).set(machine, update(found));
    });

  const unreachable = (machine: string) =>
    set(machine, (before) => ({ ...before, reachable: false }));

  /** Read the machine's workers; a failed read leaves them as last known. */
  const refresh = (machine: string) =>
    options.observe(machine, linkedOf.get(machine) ?? []).pipe(
      Effect.flatMap((workers) =>
        set(machine, () => ({ reachable: true, workers })),
      ),
      Effect.catchCause((cause) =>
        Effect.logDebug(`Couldn't read ${machine}'s workers`, cause).pipe(
          Effect.andThen(unreachable(machine)),
        ),
      ),
    );

  const followOne = (machine: string) =>
    Effect.gen(function* () {
      const wait = yield* Ref.make(initial);

      const once = Effect.gen(function* () {
        const stream = yield* options.events(machine);

        yield* stream.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              // Flowing again, so the next time it ends starts the wait afresh
              if (event.type === "Connected") yield* Ref.set(wait, initial);

              yield* refresh(machine);
            }),
          ),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug(`${machine}'s events stopped`, cause),
        ),
        Effect.andThen(unreachable(machine)),
      );

      yield* once.pipe(
        Effect.andThen(Ref.get(wait)),
        Effect.flatMap((delay) =>
          Effect.sleep(delay).pipe(
            Effect.andThen(
              Ref.update(wait, (current) =>
                Duration.min(Duration.times(current, 2), longest),
              ),
            ),
          ),
        ),
        Effect.forever,
      );
    });

  const follow = (wanted: ReadonlyMap<string, ReadonlyArray<string>>) =>
    Effect.gen(function* () {
      for (const [machine, fiber] of fibers) {
        if (wanted.has(machine)) continue;

        fibers.delete(machine);
        linkedOf.delete(machine);
        yield* Fiber.interrupt(fiber);
        yield* Ref.update(views, (before) => {
          const next = new Map(before);

          next.delete(machine);

          return next;
        });
      }

      for (const [machine, linked] of wanted) {
        const before = linkedOf.get(machine);

        linkedOf.set(machine, linked);

        if (fibers.has(machine)) {
          // A session linked or let go there since, such as one taken on, is
          // read once now rather than at the machine's next event
          if (before?.join("\n") !== linked.join("\n"))
            yield* Effect.forkIn(refresh(machine), scope);

          continue;
        }

        yield* Ref.update(views, (views) =>
          new Map(views).set(machine, { reachable: false, workers: [] }),
        );

        fibers.set(machine, yield* Effect.forkIn(followOne(machine), scope));
      }
    });

  return { follow, views: Ref.get(views) };
});
