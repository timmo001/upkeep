/**
 * The Live service: who's running, on what, why and why still there, for
 * every session not ended, every open run and every running check. It owns no
 * table. The view is held in memory and built from the services' change
 * streams (`Sessions.changes`, `Runs.changes`, `Checks.changes`, and
 * `Coordinators.changes` to re-route checks when a remit changes), each
 * applied to it as it arrives; nothing polls. Each subscriber to `changes`
 * gets an `Upsert` for a new or changed item and a `Remove` for one that's
 * gone or no longer matches its filter, so a snapshot followed by those
 * changes, applied in order, is the later snapshot.
 */
import * as Checks from "@upkeep/api/checks/Service";
import { type Check, Ran } from "@upkeep/api/checks/Schema";
import * as Coordinators from "@upkeep/api/coordinators/Service";
import * as Machines from "@upkeep/api/machines/Service";
import { CoordinatorChange } from "@upkeep/api/coordinators/Schema";
import type { SessionId } from "@upkeep/api/ids";
import {
  Explained,
  LiveChange,
  LiveItem,
  LiveItemGone,
  type LiveFilter,
  type LiveKey,
} from "@upkeep/api/live/Schema";
import { Service } from "@upkeep/api/live/Service";
import type { Machine } from "@upkeep/api/machines/Schema";
import { foldedText } from "@upkeep/api/runs/folded";
import type { Run } from "@upkeep/api/runs/Schema";
import { Fired, RunChange } from "@upkeep/api/runs/Schema";
import * as Runs from "@upkeep/api/runs/Service";
import { waitsForRoom, type Session } from "@upkeep/api/sessions/Schema";
import * as Sessions from "@upkeep/api/sessions/Service";
import {
  DateTime,
  Effect,
  Layer,
  Option,
  PubSub,
  Ref,
  Semaphore,
  Stream,
} from "effect";
import { takesOwnRun } from "../machines/load.ts";
import { Started } from "../runs/Sql.ts";
import { ServerConfig } from "../store/Config.ts";

/** An item as it was and as it is now, either missing when the item wasn't or isn't there. */
interface Moved {
  readonly key: string;
  readonly before: LiveItem | undefined;
  readonly after: LiveItem | undefined;
}

const liveStates = [
  "starting",
  "running",
  "waiting",
  "idle",
  "compacting",
] as const;

const two = (value: number) => String(value).padStart(2, "0");

const matches = (filter: LiveFilter, item: LiveItem) =>
  (filter.coordinator === undefined ||
    item.coordinator === filter.coordinator) &&
  (filter.work === undefined || item.work === filter.work);

const same = (a: LiveItem | undefined, b: LiveItem | undefined) =>
  JSON.stringify(a) === JSON.stringify(b);

const sessionItem = (session: Session): LiveItem =>
  LiveItem.cases.Session.make({
    coordinator: session.owner.coordinator,
    ...(session.owner.work !== undefined && { work: session.owner.work }),
    ...(!waitsForRoom(session) && { machine: session.machine }),
    why: session.why,
    ...(session.until !== undefined && { until: session.until }),
    since: session.startedAt,
    session: session.id,
    title: session.title,
    role: session.role,
    state: session.state,
    ...(session.owner.parent !== undefined && { parent: session.owner.parent }),
    ...(session.activity !== undefined && { activity: session.activity }),
    ...(session.contextPct !== undefined && {
      contextPct: session.contextPct,
    }),
    ...(session.stateSince !== undefined && {
      stateSince: session.stateSince,
    }),
    ...(session.stopped !== undefined && { stopped: true }),
    ...(session.queued === true && { queued: true }),
  });

const checkItem = (
  check: Check,
  coordinator: LiveItem["coordinator"],
  work: LiveItem["work"],
) =>
  LiveItem.cases.Check.make({
    coordinator,
    ...(work !== undefined && { work }),
    why: `${check.name} on ${check.repo}@${check.commit.slice(0, 7)}`,
    since: check.startedAt,
    check: check.id,
    name: check.name,
    repo: check.repo,
  });

/** What a waiting run's text reads off its machine, so no other change to the machine rewrites it. */
const waitingOn = (machine: Machine) =>
  JSON.stringify([
    machine.name,
    machine.connected,
    machine.hold === "battery" || machine.hold === "fullscreen"
      ? machine.hold
      : null,
  ]);

/** Why a queued run for one machine hasn't been taken: the machine itself, or else a lane. */
const waitingFor = (machine: Machine | undefined, byHand: boolean) => {
  const lane = "Waiting for a free lane";

  if (machine === undefined) return lane;

  const name = machine.name ?? machine.id;

  if (!machine.connected) return `Waiting for ${name} to come on`;

  if (takesOwnRun(machine, byHand)) return lane;

  return machine.hold === "battery"
    ? `Waiting for ${name} to be plugged in`
    : `Waiting for ${name}'s full-screen app to close`;
};

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const sessions = yield* Sessions.Service;
    const runs = yield* Runs.Service;
    const checks = yield* Checks.Service;
    const coordinators = yield* Coordinators.Service;
    const machines = yield* Machines.Service;
    const started = yield* Started;
    const { zone } = yield* ServerConfig;

    const view = yield* Ref.make<ReadonlyMap<string, LiveItem>>(new Map());
    const lock = yield* Semaphore.make(1);

    const feed = yield* Effect.acquireRelease(
      PubSub.unbounded<Moved>(),
      PubSub.shutdown,
    );

    const clock = (at: DateTime.Utc) => {
      const parts = DateTime.toParts(DateTime.setZone(at, zone));

      return `${two(parts.hour)}:${two(parts.minute)}`;
    };

    const firedText = (fired: Fired) =>
      Fired.match(fired, {
        Schedule: (value) => `Scheduled ${clock(value.due)}`,
        GitHub: (value) =>
          value.event === "push"
            ? `push to ${value.repo}`
            : `${value.event} on ${value.repo}`,
        Upkeep: (value) =>
          value.repo === undefined
            ? value.event
            : `${value.event} on ${value.repo}`,
        ByHand: (value) => `Started by hand from the ${value.by}`,
        TryIt: () => "Trial",
      });

    const untilText = (run: Run) => {
      switch (run.state) {
        case "queued":
          return "Waiting for a free lane";
        case "deferred":
          return run.deferredUntil === undefined
            ? "Deferred"
            : `Deferred until ${clock(run.deferredUntil)}`;
        case "leased":
          return run.lease === undefined
            ? "Starting"
            : `Starting on ${run.lease.machine}`;
        case "running":
          return `Step ${(run.step ?? 0) + 1}`;
      }
    };

    const pinnedText = Effect.fnUntraced(function* (
      run: Run,
      listed: ReturnType<typeof machines.list>,
    ) {
      const machine = (yield* listed).find((each) => each.id === run.machine);

      return waitingFor(machine, yield* started.byHand(run.id));
    });

    const runItem = Effect.fnUntraced(function* (
      run: Run,
      work: LiveItem["work"],
      listed = machines.list(),
    ) {
      const machine = run.lease?.machine ?? run.machine;
      const step = run.step === undefined ? undefined : run.steps[run.step];

      const until =
        run.state === "queued" && run.machine !== undefined
          ? yield* pinnedText(run, listed)
          : untilText(run);

      return LiveItem.cases.Run.make({
        coordinator: run.coordinator,
        ...(work !== undefined && { work }),
        ...(machine !== undefined && { machine }),
        why: `${run.definition.title}: ${firedText(run.fired)}${foldedText(run)}`,
        until,
        since: run.startedAt ?? run.queuedAt,
        run: run.id,
        automation: run.automation,
        ...(step !== undefined && { step: step._tag }),
        ...(run.bindings.repo !== undefined && { repo: run.bindings.repo }),
      });
    });

    /** The work a session belongs to, if it's still there and has one. */
    const workOf = (session: SessionId | undefined) =>
      session === undefined
        ? Effect.succeed(undefined)
        : sessions.get({ session }).pipe(
            Effect.option,
            Effect.map((found) =>
              Option.getOrUndefined(
                Option.flatMapNullishOr(found, (own) => own.owner.work),
              ),
            ),
          );

    /** A run carries the work of the session that started it by hand. */
    const runWork = (run: Run) =>
      workOf(Fired.guards.ByHand(run.fired) ? run.fired.session : undefined);

    /** A check carries the work of the session that ran it, or of the one that started the run that did. */
    const checkWork = (check: Check) =>
      Ran.match(check.ran, {
        Session: (ran) => workOf(ran.session),
        Run: (ran) =>
          runs.get({ run: ran.run }).pipe(
            Effect.option,
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.succeed(undefined),
                onSome: runWork,
              }),
            ),
          ),
        Ci: () => Effect.succeed(undefined),
      });

    /** Sets or clears one item, telling subscribers if it changed. Callers hold the lock. */
    const put = (key: string, next: LiveItem | undefined) =>
      Effect.gen(function* () {
        const before = (yield* Ref.get(view)).get(key);

        if (same(before, next)) return;

        yield* Ref.update(view, (items) => {
          const updated = new Map(items);

          if (next === undefined) updated.delete(key);
          else updated.set(key, next);

          return updated;
        });
        yield* PubSub.publish(feed, { key, before, after: next });
      });

    const locked = <A, E>(effect: Effect.Effect<A, E>) =>
      lock.withPermits(1)(effect);

    const onSession = (session: Session) =>
      locked(
        put(
          `session:${session.id}`,
          session.state === "ended" ? undefined : sessionItem(session),
        ),
      );

    /** Builds and sets a run's item. Callers hold the lock. `listed` is the machines a change brought, which any later change follows; without it they're read now, so what its machine says is current. */
    const putRun = (
      run: Run,
      work: LiveItem["work"],
      listed?: ReturnType<typeof machines.list>,
    ) =>
      runItem(run, work, listed).pipe(
        Effect.flatMap((item) => put(`run:${run.id}`, item)),
      );

    const onRun = (change: RunChange) =>
      RunChange.match(change, {
        Ended: (ended) => locked(put(`run:${ended.run}`, undefined)),
        Changed: (changed) =>
          runWork(changed.run).pipe(
            Effect.flatMap((work) => locked(putRun(changed.run, work))),
          ),
      });

    /** A machine was renamed, came, went or was held back, so what waits for it may say something else. Runs are read under the lock, so one that moved on isn't brought back. */
    const rewait = ({
      all,
      changed,
    }: {
      readonly all: ReadonlyArray<Machine>;
      readonly changed: ReadonlySet<Machine["id"]>;
    }) =>
      locked(
        Effect.gen(function* () {
          for (const run of yield* runs.list({ states: ["queued"] }))
            if (run.machine !== undefined && changed.has(run.machine))
              yield* putRun(run, yield* runWork(run), Effect.succeed(all));
        }),
      );

    const route = (repo: Check["repo"]) =>
      coordinators
        .route({ repo })
        .pipe(Effect.map((routed) => routed.coordinator));

    const onCheck = (check: Check) =>
      check.state === "running"
        ? Effect.all([route(check.repo), checkWork(check)]).pipe(
            Effect.flatMap(([coordinator, work]) =>
              locked(
                put(`check:${check.id}`, checkItem(check, coordinator, work)),
              ),
            ),
          )
        : locked(put(`check:${check.id}`, undefined));

    /**
     * A remit changed: every check in the view goes to whoever routes its
     * repository now. It reads the view under the lock, never the checks
     * table, so a check that finished meanwhile isn't brought back.
     */
    const rerouteChecks = locked(
      Effect.gen(function* () {
        const items = [...(yield* Ref.get(view)).entries()];

        for (const [key, item] of items) {
          if (!LiveItem.guards.Check(item)) continue;

          const coordinator = yield* route(item.repo);

          yield* put(key, Object.assign({}, item, { coordinator }));
        }
      }),
    );

    const listen = <A>(
      stream: Stream.Stream<A>,
      handle: (item: A) => Effect.Effect<void>,
    ) =>
      stream.pipe(
        Stream.runForEach((item) =>
          handle(item).pipe(
            Effect.catchCause((cause) =>
              Effect.logError("Live: applying a change failed", cause),
            ),
          ),
        ),
        Effect.forkScoped,
      );

    yield* listen(sessions.changes(), onSession);
    yield* listen(runs.changes(), onRun);
    yield* listen(checks.changes(), onCheck);
    yield* listen(
      machines.changes().pipe(
        Stream.mapAccum(
          () => new Map<Machine["id"], string>(),
          (before, all) => {
            const after = new Map(
              all.map((each) => [each.id, waitingOn(each)]),
            );

            const changed = new Set(
              [...before.keys(), ...after.keys()].filter(
                (id) => before.get(id) !== after.get(id),
              ),
            );

            return [after, changed.size === 0 ? [] : [{ all, changed }]];
          },
        ),
      ),
      rewait,
    );
    yield* listen(
      coordinators
        .changes()
        .pipe(Stream.filter(CoordinatorChange.guards.Coordinator)),
      () => rerouteChecks,
    );
    yield* Effect.yieldNow;

    yield* locked(
      Effect.gen(function* () {
        for (const session of yield* sessions.list({ states: liveStates }))
          yield* put(`session:${session.id}`, sessionItem(session));

        for (const run of yield* runs.list({}))
          yield* putRun(run, yield* runWork(run));

        for (const check of yield* checks.list({
          states: ["running"],
          limit: 200,
        }))
          yield* put(
            `check:${check.id}`,
            checkItem(check, yield* route(check.repo), yield* checkWork(check)),
          );
      }),
    );

    /** A coordinator's session says where its workers go, read as it's asked for, so an edited list shows at once. */
    const naming = Effect.fnUntraced(function* (
      items: ReadonlyArray<LiveItem>,
    ) {
      if (
        !items.some(
          (item) =>
            LiveItem.guards.Session(item) && item.role === "coordinator",
        )
      )
        return items;

      const listed = new Map(
        (yield* coordinators.list()).map((each) => [
          each.id,
          each.workerMachines ?? [],
        ]),
      );

      const names = new Map(
        (yield* machines.list()).map((each) => [each.id, each.name ?? each.id]),
      );

      return items.map((item): LiveItem => {
        if (!LiveItem.guards.Session(item) || item.role !== "coordinator")
          return item;

        const list = listed.get(item.coordinator) ?? [];

        return list.length === 0
          ? item
          : {
              ...item,
              workerMachines: list.map((id) => names.get(id) ?? id),
            };
      });
    });

    const snapshot = Effect.fn("Live.snapshot")(function* (filter: LiveFilter) {
      const items = yield* Ref.get(view);

      return yield* naming(
        [...items.entries()]
          .filter(([, item]) => matches(filter, item))
          .toSorted(
            ([aKey, a], [bKey, b]) =>
              DateTime.toEpochMillis(a.since) -
                DateTime.toEpochMillis(b.since) ||
              (aKey < bKey ? -1 : aKey > bKey ? 1 : 0),
          )
          .map(([, item]) => item),
      );
    });

    const changes = (filter: LiveFilter): Stream.Stream<LiveChange> =>
      Stream.fromPubSub(feed).pipe(
        Stream.flatMap((moved): Stream.Stream<LiveChange> => {
          const after = moved.after;

          if (after !== undefined && matches(filter, after))
            return Stream.fromEffect(
              naming([after]).pipe(
                Effect.map(([item = after]) =>
                  LiveChange.cases.Upsert.make({ item }),
                ),
              ),
            );

          if (moved.before !== undefined && matches(filter, moved.before))
            return Stream.make(
              LiveChange.cases.Remove.make({ key: moved.key }),
            );

          return Stream.empty;
        }),
      );

    const explain = Effect.fn("Live.explain")(function* (input: LiveKey) {
      const item = (yield* Ref.get(view)).get(input.key);

      if (item === undefined)
        return yield* new LiveItemGone({ key: input.key });

      if (!LiveItem.guards.Session(item))
        return Explained.make({ item, chain: [] });

      const chain: Array<LiveItem> = [];

      let top = yield* sessions
        .get({ session: item.session })
        .pipe(Effect.option);

      let parent = item.parent;

      while (parent !== undefined) {
        const found = yield* sessions
          .get({ session: parent })
          .pipe(Effect.option);

        if (Option.isNone(found)) break;

        chain.push(sessionItem(found.value));
        top = found;
        parent = found.value.owner.parent;
      }

      const run = Option.flatMapNullishOr(top, (session) => session.owner.run);

      if (Option.isSome(run)) {
        const found = yield* runs.get({ run: run.value }).pipe(Effect.option);

        if (Option.isSome(found))
          chain.push(yield* runItem(found.value, yield* runWork(found.value)));
      }

      return Explained.make({
        item: (yield* naming([item]))[0] ?? item,
        chain: yield* naming(chain),
      });
    });

    return Service.of({ snapshot, changes, explain });
  }),
);
