/**
 * The worker's side of a handover's deadline. The server hands a machine's
 * sessions over once it has been away five minutes; a worker that hasn't
 * heard from the server for four stops them itself, by the wall clock. When
 * the link is back it asks whose each one is before anything carries on: one
 * that's still this machine's is nudged once, one that isn't is archived, and
 * anything it can't tell about stays stopped.
 */
import type { Stopping } from "@upkeep/api/machines/Schema";
import type { Session } from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import { OpenCode } from "@upkeep/opencode-client/Client";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect";
import { Hello, Identity, State } from "../runtime/Hello.ts";
import { Guard, type Kept } from "./Guard.ts";
import { archiveHere, treeOf, whoseOf, type Whose } from "./whose.ts";

/** How often the server is asked for this machine's sessions, which is also how it's heard from. */
export const beatEvery = Duration.seconds(10);

const every = Duration.seconds(1);

export const carryText =
  "Upkeep stopped your turn while this machine was out of touch with its server. Carry on from where you were.";

const live = ["starting", "running", "waiting", "idle", "compacting"] as const;

/** Which of the server's sessions here it could hand over: a worker's, with a copy, or one on its way. */
const coverageOf = (
  list: ReadonlyArray<Session>,
  sending: ReadonlyArray<string>,
) => {
  const covered = new Set<string>(sending);

  for (const session of list)
    if (
      session.role !== "coordinator" &&
      session.owner.run === undefined &&
      (session.snapshot?.bytes ?? 0) > 0
    )
      covered.add(session.id);

  return {
    covered: [...covered],
    spared: list.flatMap((session) =>
      covered.has(session.id) ? [] : [session.id],
    ),
  };
};

const rootsOf = (stopped: Kept["stopped"]) => new Set(Object.values(stopped));

const without = (
  stopped: Kept["stopped"],
  roots: ReadonlySet<string>,
): Kept["stopped"] =>
  Object.fromEntries(
    Object.entries(stopped).filter(([, root]) => !roots.has(root)),
  );

export class Cutoff extends Context.Service<
  Cutoff,
  {
    /** The worker is being stopped, for this reason when systemd says. */
    readonly goingDown: (reason: Stopping | undefined) => Effect.Effect<void>;
  }
>()("@upkeep/worker/cutoff/Cutoff") {}

export const make = Effect.gen(function* () {
  const guard = yield* Guard;
  const oc = yield* OpenCode;
  const sessions = yield* Sessions.Service;
  const identity = yield* Identity;
  const hello = yield* Hello;

  // Stopping and renewing the time take turns, so neither undoes the other
  const turn = yield* Semaphore.make(1);
  let links = 0;
  let unchecked = true;
  // The covered sessions are asked about too, whatever the hello after a
  // dropped link says
  let owed = (yield* guard.read).armed;
  let listed = false;
  let going = false;
  let beatAt = Number.NEGATIVE_INFINITY;

  const connected = SubscriptionRef.get(hello.state).pipe(
    Effect.map(State.$is("Connected")),
  );

  const cutOff = Effect.gen(function* () {
    const kept = yield* guard.read;

    return (
      kept.armed &&
      !kept.byHand &&
      (yield* Clock.currentTimeMillis) - kept.heard > kept.stopAfter
    );
  });

  const recheck = Effect.gen(function* () {
    unchecked = true;
    owed ||= (yield* guard.read).armed;
    yield* guard.close;
  });

  const stopCovered = Effect.gen(function* () {
    const active = yield* oc.active();

    if (active.length === 0) return;

    const parents = new Map(
      (yield* oc.list()).map((info) => [info.id, info.parentID] as const),
    );

    const rootOf = (session: string) => {
      const seen = new Set([session]);
      let at = session;

      for (;;) {
        const parent: string | null | undefined = parents.get(at);

        if (parent === undefined || parent === null || seen.has(parent))
          return at;

        seen.add(parent);
        at = parent;
      }
    };

    for (const session of active) {
      const root = rootOf(session);
      const kept = yield* guard.read;

      // Not listed since this worker started: stopped unless it's known that
      // the server has no reason to hand it over
      if (
        !kept.covered.includes(root) &&
        (listed || kept.spared.includes(root))
      )
        continue;

      yield* guard.update((old) => ({
        ...old,
        stopped: { ...old.stopped, [session]: root },
      }));

      yield* oc.interrupt(session).pipe(Effect.ignore);
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Couldn't stop the sessions here", cause),
    ),
  );

  const stopIfCut = turn.withPermit(
    Effect.gen(function* () {
      if (!(yield* cutOff)) return;

      yield* recheck;
      yield* stopCovered;
    }),
  );

  const listHere = sessions
    .list({ machine: identity.machine, states: [...live] })
    .pipe(
      Effect.timeout("8 seconds"),
      Effect.map(Option.some),
      Effect.catchCause(() => Effect.succeed(Option.none())),
    );

  const beat = Effect.gen(function* () {
    const link = links;
    const asked = yield* Clock.currentTimeMillis;
    const list = yield* listHere;

    if (Option.isNone(list)) return;

    const sending = yield* guard.sending(asked);

    yield* turn.withPermit(
      Effect.gen(function* () {
        if (link !== links || going || !(yield* connected)) return;

        // Heard again only after the deadline, as after sleep: check first
        if (yield* cutOff) return yield* recheck;

        yield* guard.update((old) => ({
          ...old,
          heard: asked,
          ...coverageOf(list.value, sending),
        }));

        listed = true;
      }),
    );
  });

  /** Asks whose the stopped and held sessions are, and with `all`, the covered ones too. */
  const check = Effect.fnUntraced(function* (all: boolean) {
    const link = links;
    const asked = yield* Clock.currentTimeMillis;
    const theirs = yield* guard.byPlugin;

    yield* guard.update((old) => ({
      ...old,
      stopped: { ...old.stopped, ...theirs },
    }));

    yield* guard.forgetPlugin(Object.keys(theirs));

    const kept = yield* guard.read;

    const roots = new Set([
      ...kept.held,
      ...rootsOf(kept.stopped),
      ...(all && (owed || kept.armed) ? kept.covered : []),
    ]);

    const verdicts = new Map<string, Whose>(
      yield* Effect.forEach(
        roots,
        (root) =>
          whoseOf(sessions, identity.machine, root).pipe(
            Effect.map((whose) => [root, whose] as const),
          ),
        { concurrency: 4 },
      ),
    );

    for (const [root, whose] of verdicts)
      if (whose === "gone" && !(yield* archiveHere(oc, root)))
        verdicts.set(root, "cant");

    const list = yield* listHere;

    if (Option.isNone(list)) return;

    const sending = yield* guard.sending(asked);

    const listedHere = yield* oc.list();

    yield* turn.withPermit(
      Effect.gen(function* () {
        if (link !== links || going || !(yield* connected)) return;

        // Slept past the deadline since the last full check: that one first
        if (!all && (yield* cutOff)) return yield* recheck;

        const now = yield* guard.read;

        // Stopped while the others were asked about: the next check asks
        if ([...rootsOf(now.stopped)].some((root) => !verdicts.has(root)))
          return;

        const held = [...verdicts].flatMap(([root, whose]) =>
          whose === "leaving" || whose === "cant"
            ? treeOf(listedHere, root)
            : [],
        );

        const done = new Set(
          [...verdicts].flatMap(([root, whose]) =>
            whose === "gone" || whose === "arriving" ? [root] : [],
          ),
        );

        const coverage = coverageOf(list.value, sending);

        yield* guard.update((old) => ({
          ...old,
          heard: asked,
          covered: coverage.covered.filter((id) => !done.has(id)),
          spared: coverage.spared,
          held,
          stopped: without(old.stopped, done),
        }));

        unchecked = false;

        if (all) owed = false;

        listed = true;
        yield* guard.open;
      }),
    );
  });

  const carry = Effect.gen(function* () {
    const kept = yield* guard.read;

    const targets = [...rootsOf(kept.stopped)].filter(
      (root) => !kept.held.includes(root),
    );

    for (const root of targets)
      yield* turn
        .withPermit(
          Effect.gen(function* () {
            if (unchecked || (yield* cutOff)) return;

            const before = (yield* guard.read).stopped;

            const members = Object.keys(before).filter(
              (id) => before[id] === root,
            );

            if (members.length === 0) return;

            const active = yield* oc.active();

            // Off the list first, so it's never nudged twice
            yield* guard.update((old) => ({
              ...old,
              stopped: without(old.stopped, new Set([root])),
            }));

            yield* guard.carried([...members, root]);

            if (active.includes(root)) return;

            yield* oc.prompt(root, carryText).pipe(
              Effect.catchTag("SessionGone", () => Effect.void),
              Effect.onError(() =>
                guard.update((old) => ({
                  ...old,
                  stopped: {
                    ...old.stopped,
                    ...Object.fromEntries(members.map((id) => [id, root])),
                  },
                })),
              ),
            );
          }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(`Couldn't carry ${root} on`, cause),
          ),
        );
  });

  const heard = Effect.gen(function* () {
    if (!(yield* connected)) return;

    const now = yield* Clock.currentTimeMillis;

    if (unchecked) yield* check(true);
    else {
      if (now - beatAt < Duration.toMillis(beatEvery)) return;

      beatAt = now;

      const kept = yield* guard.read;

      if (kept.held.length > 0 || Object.keys(kept.stopped).length > 0)
        yield* check(false);
      else yield* beat;
    }

    yield* carry;
  });

  const dropped = Effect.gen(function* () {
    links += 1;
    unchecked = true;

    const kept = yield* guard.read;

    if (
      kept.armed ||
      kept.held.length > 0 ||
      Object.keys(kept.stopped).length > 0
    )
      yield* recheck;
  });

  const goingDown = Effect.fnUntraced(function* (reason: Stopping | undefined) {
    if (reason === "stopped")
      return yield* guard.update((old) => ({ ...old, byHand: true }));

    if (reason !== "shutting-down" && reason !== "rebooting") return;

    if (!(yield* guard.read).armed) return;

    going = true;

    // First, so the plugin holds them whether or not the interrupts land
    yield* guard.update((old) => ({ ...old, heard: 0 }));
    yield* recheck;
    yield* stopCovered.pipe(Effect.timeoutOption("2 seconds"));
  });

  yield* SubscriptionRef.changes(hello.state).pipe(
    Stream.runForEach((state) =>
      State.$is("Down")(state) ? dropped : Effect.void,
    ),
    Effect.forkScoped,
  );

  yield* stopIfCut.pipe(
    Effect.andThen(Effect.sleep(every)),
    Effect.forever,
    Effect.forkScoped,
  );

  yield* heard.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning(
        "Couldn't check the sessions here with the server",
        cause,
      ),
    ),
    Effect.andThen(Effect.sleep(every)),
    Effect.forever,
    Effect.forkScoped,
  );

  return Cutoff.of({ goingDown });
});

export const layer = Layer.effect(Cutoff, make);

export const layerNone = Layer.succeed(
  Cutoff,
  Cutoff.of({ goingDown: () => Effect.void }),
);
