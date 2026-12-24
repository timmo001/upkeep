/**
 * The coordinator Settings picks to answer Just ask and the speakers
 * (`homeCoordinator`), followed once for the whole page: every list of
 * coordinators reads it from `homeContext` to order itself. What was last known
 * is kept in the browser, so a list draws in its order at once on the next
 * visit.
 */
import { createContext } from "@lit/context";
import { CoordinatorId } from "@upkeep/api/ids";
import type { Settings } from "@upkeep/api/infra/Schema";
import * as Infra from "@upkeep/api/infra/Service";
import { unauthorized } from "@upkeep/api/remote";
import { Effect, Fiber, Option, Schedule, Stream } from "effect";
import type { Home } from "./order.ts";
import type { Remote } from "./remote.ts";

export const homeContext = createContext<Home>(Symbol("upkeep.home"));

const storageKey = "upkeep.home-coordinator";

export const lastHome = (): Home => {
  const stored = localStorage.getItem(storageKey);

  if (stored === null) return undefined;

  return stored === "" ? null : CoordinatorId.make(stored);
};

/**
 * Follows the `homeCoordinator` setting, keeping each value for the next visit
 * and handing it to `emit`. With nothing kept yet, a failure or 3 seconds
 * without the setting hands over `null` without keeping it, so no list of
 * coordinators waits blank on the server.
 */
export const followHome = (emit: (home: Home) => void) => {
  const take = (settings: Settings) => {
    const home = settings.homeCoordinator ?? null;

    localStorage.setItem(storageKey, home ?? "");
    emit(home);
  };

  const fallBack = Effect.sync(() => {
    if (lastHome() === undefined) emit(null);
  });

  const follow = Effect.gen(function* () {
    const infra = yield* Infra.Service;

    yield* infra
      .changes()
      .pipe(Stream.runForEach((settings) => Effect.sync(() => take(settings))));
  }).pipe(
    Effect.tapCause(() => fallBack),
    Effect.sandbox,
    // A refused token stays refused until the page pairs again
    Effect.retry({
      schedule: Schedule.spaced("5 seconds"),
      while: (cause) => Option.isNone(unauthorized(cause)),
    }),
    Effect.repeat(Schedule.spaced("1 second")),
    Effect.ignore,
  );

  return Effect.all([follow, Effect.delay(fallBack, "3 seconds")], {
    concurrency: "unbounded",
    discard: true,
  });
};

/** Runs `followHome` on `remote`. */
export class HomeFeed {
  private watching: Fiber.Fiber<void> | undefined;

  constructor(private readonly emit: (home: Home) => void) {}

  stop() {
    if (this.watching !== undefined)
      void Effect.runFork(Fiber.interrupt(this.watching));

    this.watching = undefined;
  }

  start(remote: Remote | undefined) {
    this.stop();

    if (remote === undefined) return;

    this.watching = remote.runFork(followHome(this.emit));
  }
}
