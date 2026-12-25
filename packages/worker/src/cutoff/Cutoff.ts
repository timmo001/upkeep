/**
 * The worker's side of a handover's deadline. The server hands a machine's
 * sessions over once it has been away five minutes; a worker that hasn't
 * heard from the server for four stops them itself, by the wall clock, and
 * ends the commands they left in the background (`commands.ts`). A wall clock
 * set back counts as cut off too. When the link is back it asks whose each one
 * is before anything carries on: one that's still this machine's is nudged
 * once, one that isn't is archived, and anything it can't tell about stays
 * stopped.
 */
import type { Stopping } from "@upkeep/api/machines/Schema";
import type { Session } from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import { OpenCode } from "@upkeep/opencode-client/Client";
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect";
import { Hello, Identity, State } from "../runtime/Hello.ts";
import * as Commands from "./commands.ts";
import { Guard, type Kept } from "./Guard.ts";
import { archiveHere, rootsIn, treeOf, whoseOf, type Whose } from "./whose.ts";

/** How often the server is asked for this machine's sessions, which is also how it's heard from. */
export const beatEvery = Duration.seconds(10);

const every = Duration.seconds(1);

export const carryText =
  "Upkeep stopped your turn while this machine was out of touch with its server. Carry on from where you were.";

/** Added when commands it had running were ended with the turn. */
export const endedText =
  "The commands you had running, background ones included, were ended: start again any you still need.";

/** A wall clock this far behind the last time heard was set back, so how long it's been is unknown. */
const setBackBy = 5_000;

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
    /**
     * The worker is being stopped, for this reason when systemd says. `tell`
     * gives the server the reason, once it's safe for it to act on, and says
     * whether the server took it.
     */
    readonly goingDown: <E, R>(
      reason: Stopping | undefined,
      tell: (reason: Stopping | undefined) => Effect.Effect<boolean, E, R>,
    ) => Effect.Effect<void, E, R>;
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
  let beatAt: bigint | undefined;
  // The last pass failed, so the next one isn't a second later
  let failed = false;
  // The failure last logged, until a pass goes through
  let logged: string | undefined;

  /** A pass has heard from the server and written it down. */
  const through = Effect.suspend(() => {
    listed = true;

    if (logged === undefined) return Effect.void;

    logged = undefined;

    return Effect.logInfo("Checked the sessions here with the server again");
  });

  const connected = SubscriptionRef.get(hello.state).pipe(
    Effect.map(State.$is("Connected")),
  );

  const cutOff = Effect.gen(function* () {
    const kept = yield* guard.read;
    const since = (yield* Clock.currentTimeMillis) - kept.heard;

    return (
      kept.armed &&
      !kept.byHand &&
      (since > kept.stopAfter || since < -setBackBy)
    );
  });

  const recheck = Effect.gen(function* () {
    // A new ask doesn't wait out a failed pass. One already owed does: a cut
    // off worker asks again every second
    if (!unchecked) beatAt = undefined;

    unchecked = true;
    owed ||= (yield* guard.read).armed;
    yield* guard.close;
  });

  const stopCovered = Effect.gen(function* () {
    const active = yield* oc.active();

    if (active.length > 0) {
      const rootOf = rootsIn(yield* oc.list());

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
    }

    // After the interrupts, which end the commands the turns were waiting on.
    // An idle session's are ended too.
    const { commands, failed } = yield* Commands.running(oc);

    // The next pass tries those folders again
    if (failed.length > 0)
      yield* Effect.logWarning(
        "Couldn't list the commands of every folder",
        ...failed,
      );

    if (commands.length === 0) return;

    const rootOf = rootsIn(yield* oc.list());

    for (const command of commands) {
      const root = rootOf(command.session);

      if (!(yield* guard.read).covered.includes(root)) continue;

      yield* guard.update((old) => ({
        ...old,
        stopped: { ...old.stopped, [command.session]: root },
        ended: [...new Set([...old.ended, root])],
      }));

      yield* oc
        .removeShell(command.directory, command.shell)
        .pipe(Effect.ignore);
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Couldn't stop the sessions here", cause),
    ),
  );

  /**
   * Ends what a session that's gone left running and gives back its tree when
   * there was something. Ending a command wakes its session, so the tree is
   * held first, for the plugin to refuse that turn.
   */
  const endGone = Effect.fnUntraced(function* (root: string) {
    if (!(yield* guard.read).armed) return [];

    const tree = treeOf(yield* oc.list(), root);

    const found = yield* Commands.running(oc);

    // Not done while a folder might hold one of its commands
    if (found.failed[0] !== undefined)
      return yield* Effect.fail(found.failed[0]);

    const commands = found.commands.filter((command) =>
      tree.includes(command.session),
    );

    if (commands.length === 0) return [];

    yield* guard.update((old) => ({
      ...old,
      held: [...new Set([...old.held, ...tree])],
    }));

    yield* Effect.forEach(
      commands,
      (command) => oc.removeShell(command.directory, command.shell),
      { discard: true },
    );

    return tree;
  });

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
          // A shutdown under way holds the time back
          heard: going ? 0 : asked,
          ...coverageOf(list.value, sending),
        }));

        yield* through;
      }),
    );
  });

  /** Asks whose the stopped and held sessions are, and with `all`, the covered ones too. */
  const check = Effect.fnUntraced(function* (all: boolean) {
    const link = links;
    const asked = yield* Clock.currentTimeMillis;
    const theirs = Object.entries(yield* guard.byPlugin);

    if (theirs.length > 0) {
      // The plugin marks a session whose parents it couldn't read as its own
      // root, so the real one is looked up here
      const rootOf = rootsIn(yield* oc.list());

      yield* guard.update((old) => ({
        ...old,
        stopped: {
          ...old.stopped,
          ...Object.fromEntries(
            theirs.map(([session, root]) => [session, rootOf(root)]),
          ),
        },
      }));

      yield* guard.forgetPlugin(theirs.map(([session]) => session));
    }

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

    // Held one more check, so the turn that ending a command wakes is refused
    const woken: Array<string> = [];

    for (const [root, whose] of verdicts) {
      if (whose !== "gone") continue;

      const tree = yield* endGone(root).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`Couldn't end the commands of ${root}`, cause).pipe(
            Effect.as(undefined),
          ),
        ),
      );

      if (tree === undefined || !(yield* archiveHere(oc, root)))
        verdicts.set(root, "cant");
      else woken.push(...tree);
    }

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
          heard: going ? 0 : asked,
          covered: coverage.covered.filter((id) => !done.has(id)),
          spared: coverage.spared,
          held: [...new Set([...held, ...woken])],
          stopped: without(old.stopped, done),
          ended: old.ended.filter((id) => !done.has(id)),
        }));

        unchecked = false;

        if (all) owed = false;

        yield* through;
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
            const ended = (yield* guard.read).ended.includes(root);

            // Off the list first, so it's never nudged twice
            yield* guard.update((old) => ({
              ...old,
              stopped: without(old.stopped, new Set([root])),
              ended: old.ended.filter((id) => id !== root),
            }));

            yield* guard.carried([...members, root]);

            if (active.includes(root)) return;

            yield* oc
              .prompt(root, ended ? `${carryText} ${endedText}` : carryText)
              .pipe(
                Effect.catchTag("SessionGone", () => Effect.void),
                Effect.onError(() =>
                  guard.update((old) => ({
                    ...old,
                    stopped: {
                      ...old.stopped,
                      ...Object.fromEntries(members.map((id) => [id, root])),
                    },
                    ended: ended ? [...old.ended, root] : old.ended,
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

    // By the monotonic clock, so setting the wall clock back doesn't stall it
    const now = yield* Clock.monotonicTimeNanos;

    if (
      (!unchecked || failed) &&
      beatAt !== undefined &&
      Duration.isLessThan(Duration.nanos(now - beatAt), beatEvery)
    )
      return;

    beatAt = now;
    failed = false;

    if (unchecked) yield* check(true);
    else {
      const kept = yield* guard.read;

      if (
        kept.held.length > 0 ||
        Object.keys(kept.stopped).length > 0 ||
        // The plugin marked one after the last check had read its marks
        Object.keys(yield* guard.byPlugin).length > 0
      )
        yield* check(false);
      else yield* beat;
    }

    yield* carry;
  });

  const dropped = Effect.gen(function* () {
    links += 1;
    unchecked = true;
    beatAt = undefined;

    const kept = yield* guard.read;

    if (
      kept.armed ||
      kept.held.length > 0 ||
      Object.keys(kept.stopped).length > 0
    )
      yield* recheck;
  });

  const goingDown = <E, R>(
    reason: Stopping | undefined,
    tell: (reason: Stopping | undefined) => Effect.Effect<boolean, E, R>,
  ) =>
    Effect.gen(function* () {
      if (reason === "stopped") {
        // Only once the server has it: one that didn't hear hands them over,
        // so the guards still have to stop them
        if (yield* tell(reason))
          yield* guard.update((old) => ({ ...old, byHand: true }));

        return;
      }

      if (
        (reason !== "shutting-down" && reason !== "rebooting") ||
        !(yield* guard.read).armed
      ) {
        yield* tell(reason);

        return;
      }

      going = true;

      // On disk first, so the plugin holds them whether or not the interrupts
      // land, and before the server hears it may hand them over sooner
      const written = yield* guard.update((old) => ({ ...old, heard: 0 }));

      yield* recheck;
      yield* Effect.all(
        [
          tell(written ? reason : undefined),
          stopCovered.pipe(Effect.timeoutOption("2 seconds")),
        ],
        { concurrency: "unbounded", discard: true },
      );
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
    Effect.catchCause((cause) => {
      failed = true;

      // The same failure again says nothing new
      const failure = String(Cause.squash(cause));

      if (failure === logged) return Effect.void;

      logged = failure;

      const error = Cause.findErrorOption(cause);

      // OpenCode not running here is expected, so it gets no stack trace
      return Option.isSome(error) &&
        Predicate.isTagged(error.value, "OpenCodeUnavailable")
        ? Effect.logWarning(
            `Couldn't check the sessions here with the server: ${error.value.message}`,
          )
        : Effect.logWarning(
            "Couldn't check the sessions here with the server",
            cause,
          );
    }),
    Effect.andThen(Effect.sleep(every)),
    Effect.forever,
    Effect.forkScoped,
  );

  return Cutoff.of({ goingDown });
});

export const layer = Layer.effect(Cutoff, make);

export const layerNone = Layer.succeed(
  Cutoff,
  Cutoff.of({ goingDown: (reason, tell) => Effect.asVoid(tell(reason)) }),
);
