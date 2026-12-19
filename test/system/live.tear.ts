/**
 * Proof 7 of the trial, Now, over the real server and two real workers
 * (`fixtures/kit.ts` says how they run): `live.snapshot` has every running
 * session, run and check, each with its why, and a run with what it is
 * waiting for. It owns no table and is built from the other services'
 * changes, so the suite starts the real things, a session under another, a
 * run placed on a machine that isn't there so it stays queued, and a check
 * that hasn't finished, and reads Now back.
 *
 * Each trial runs every scenario once, in an order the seed picks:
 *
 * - `everything`: a builder, its helper on the other worker, a queued run and
 *   a running check are all in Now, each with a why, the run with what it
 *   waits for, and a snapshot followed by the changes made since is the
 *   later snapshot.
 * - `explain`: the helper's explanation names its parent, and a run that
 *   isn't there any more is gone.
 * - `leaves`: a session that ends, a run that is cancelled and a check that
 *   finishes are no longer in Now, and a coordinator's filter shows only its
 *   own.
 *
 * Across the trial: nothing in Now is an ended session, and every item has a
 * why.
 */
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { Ran } from "@upkeep/api/checks/Schema";
import { Service as Checks } from "@upkeep/api/checks/Service";
import {
  AutomationId,
  CoordinatorId,
  MachineId,
  RepoSlug,
  RunId,
  Sha,
} from "@upkeep/api/ids";
import type { LiveChange, LiveItem } from "@upkeep/api/live/Schema";
import { Service as Live } from "@upkeep/api/live/Service";
import { Fired } from "@upkeep/api/runs/Schema";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Effect, Fiber, Predicate, Result, Schema, Stream } from "effect";
import {
  type App,
  closeApp,
  newWork,
  on,
  openApp,
  startSession,
  workerA,
  workerB,
} from "./fixtures/kit.ts";
import { waitFor } from "./local.ts";

const scenarios = ["everything", "explain", "leaves"] as const;

type Scenario = (typeof scenarios)[number];

type Act = { readonly op: Scenario };

interface State {
  readonly done: Array<Scenario>;
}

const kestrel = Schema.decodeSync(CoordinatorId)("kestrel");
const groundwork = Schema.decodeSync(CoordinatorId)("groundwork");
const repo = Schema.decodeSync(RepoSlug)("timmo001/kestrel");
const nowhere = Schema.decodeSync(MachineId)("nowhere");

const sha = (n: number) =>
  Schema.decodeSync(Sha)(n.toString(16).padStart(40, "0"));

const keyOf = (item: LiveItem) =>
  Predicate.isTagged(item, "Session")
    ? `session:${item.session}`
    : Predicate.isTagged(item, "Run")
      ? `run:${item.run}`
      : `check:${item.check}`;

interface Item {
  readonly key: string;
  readonly why: string;
  readonly until: string | undefined;
}

const itemOf = (item: LiveItem): Item => ({
  key: keyOf(item),
  why: item.why,
  until: item.until,
});

type Reply =
  | {
      readonly op: "everything";
      /** What the suite started that Now doesn't have. */
      readonly missing: ReadonlyArray<string>;
      readonly mine: ReadonlyArray<Item>;
      readonly replayed: boolean;
    }
  | {
      readonly op: "explain";
      readonly chain: ReadonlyArray<string>;
      readonly parent: string;
      readonly gone: string;
    }
  | {
      readonly op: "leaves";
      readonly stillThere: ReadonlyArray<string>;
      readonly kestrelOnly: boolean;
      readonly othersKept: boolean;
    };

interface Snap {
  readonly last: Reply | undefined;
  readonly noWhy: number;
}

interface Now extends App {
  last: Reply | undefined;
}

const snapshot = (app: Now, coordinator?: CoordinatorId) =>
  on(
    app,
    Effect.flatMap(Live, (live) =>
      live.snapshot(coordinator === undefined ? {} : { coordinator }),
    ),
  );

/** Applies the changes to a snapshot, as the dashboard does. */
const applied = (
  start: ReadonlyArray<LiveItem>,
  changes: ReadonlyArray<LiveChange>,
) => {
  const view = new Map(start.map((item) => [keyOf(item), item]));

  for (const change of changes)
    if (Predicate.isTagged(change, "Upsert"))
      view.set(keyOf(change.item), change.item);
    else view.delete(change.key);

  return [...view.keys()].toSorted();
};

const queueRun = (app: Now) =>
  on(
    app,
    Effect.flatMap(Runs, (runs) =>
      runs.queue({
        automation: Schema.decodeSync(AutomationId)("daily-summary"),
        fired: Fired.cases.ByHand.make({ by: "cli" }),
        machine: nowhere,
      }),
    ),
  );

const startCheck = (app: Now, name: string) =>
  on(
    app,
    Effect.flatMap(Checks, (checks) =>
      checks.start({
        key: `live:${app.seed}:${app.calls++}`,
        repo,
        commit: sha(app.turn),
        name,
        kind: "test",
        speed: "full",
        inputs: "lock",
        ran: Ran.cases.Run.make({ run: Schema.decodeSync(RunId)("run_x2") }),
      }),
    ),
  );

/** A builder under Kestrel's work, and a helper it started on the other worker. */
const pair = async (app: Now, n: number) => {
  const work = await newWork(app, `Change ${n}`, kestrel);

  const lead = await startSession(app, {
    title: `Lead ${n}`,
    role: "builder",
    why: "Makes the change",
    prompt: "Make the change.",
    work: work.id,
    machine: workerA,
  });

  const helper = await startSession(app, {
    title: `Helper ${n}`,
    role: "quick",
    why: "Takes part of the change",
    prompt: "Do your part.",
    parent: lead.id,
    machine: workerB,
  });

  return { lead, helper };
};

const everything = async (app: Now): Promise<Reply> => {
  const n = ++app.turn;
  const start = await snapshot(app);
  const seen: Array<LiveChange> = [];

  const collector = app.server.runFork(
    Effect.flatMap(Live, (live) =>
      Stream.runForEach(live.changes({}), (change) =>
        Effect.sync(() => seen.push(change)),
      ),
    ),
  );

  // The stream's subscription is made when it starts running
  await Bun.sleep(300);

  const { lead, helper } = await pair(app, n);
  const queued = await queueRun(app);
  const run = queued.run;
  const check = await startCheck(app, `mise run test ${n}`);

  const expected = [
    `session:${lead.id}`,
    `session:${helper.id}`,
    ...(run === undefined ? [] : [`run:${run.id}`]),
    `check:${check.id}`,
  ];

  const later = await waitFor("Now to have everything", async () => {
    const found = await snapshot(app);
    const keys = found.map(keyOf);

    return expected.every((key) => keys.includes(key)) ? found : undefined;
  });

  const replayed = await waitFor(
    "the changes to rebuild the snapshot",
    () =>
      JSON.stringify(applied(start, seen)) ===
      JSON.stringify(later.map(keyOf).toSorted())
        ? true
        : undefined,
    5_000,
  ).catch(() => false);

  await Effect.runPromise(Fiber.interrupt(collector));

  return {
    op: "everything",
    missing: expected.filter((key) => !later.map(keyOf).includes(key)),
    mine: later.map(itemOf).filter((item) => expected.includes(item.key)),
    replayed,
  };
};

const explain = async (app: Now): Promise<Reply> => {
  const n = ++app.turn;
  const { lead, helper } = await pair(app, n);
  const queued = await queueRun(app);

  const explained = await on(
    app,
    Effect.flatMap(Live, (live) =>
      live.explain({ key: `session:${helper.id}` }),
    ),
  );

  await on(
    app,
    Effect.flatMap(Runs, (runs) =>
      queued.run === undefined
        ? Effect.void
        : runs.cancel({ run: queued.run.id }),
    ),
  );

  const gone = await on(
    app,
    Effect.flatMap(Live, (live) =>
      live.explain({ key: `run:${queued.run?.id ?? ""}` }),
    ).pipe(Effect.result),
  );

  return {
    op: "explain",
    chain: explained.chain.map(keyOf),
    parent: `session:${lead.id}`,
    gone: Result.isFailure(gone) ? gone.failure._tag : "still there",
  };
};

const leaves = async (app: Now): Promise<Reply> => {
  const n = ++app.turn;
  const { lead, helper } = await pair(app, n);
  const queued = await queueRun(app);
  const check = await startCheck(app, `mise run lint ${n}`);

  const other = await newWork(app, `Other ${n}`, groundwork);

  const elsewhere = await startSession(app, {
    title: `Elsewhere ${n}`,
    role: "quick",
    why: "Looks after another coordinator's work",
    prompt: "Wait.",
    work: other.id,
    machine: workerB,
  });

  await on(
    app,
    Effect.gen(function* () {
      const sessions = yield* Sessions;
      const runs = yield* Runs;
      const checks = yield* Checks;

      yield* sessions.end({ session: helper.id });

      if (queued.run !== undefined) yield* runs.cancel({ run: queued.run.id });

      yield* checks.finish({ check: check.id, passed: true, summary: "Ran." });
    }),
  );

  const gone = [
    `session:${helper.id}`,
    ...(queued.run === undefined ? [] : [`run:${queued.run.id}`]),
    `check:${check.id}`,
  ];

  const later = await waitFor("the ended things to leave Now", async () => {
    const found = await snapshot(app);
    const keys = found.map(keyOf);

    return gone.every((key) => !keys.includes(key)) ? found : undefined;
  });

  const own = await snapshot(app, kestrel);

  return {
    op: "leaves",
    stillThere: gone.filter((key) => later.map(keyOf).includes(key)),
    kestrelOnly: own.every((item) => item.coordinator === kestrel),
    othersKept:
      later.map(keyOf).includes(`session:${lead.id}`) &&
      later.map(keyOf).includes(`session:${elsewhere.id}`) &&
      !own.map(keyOf).includes(`session:${elsewhere.id}`),
  };
};

const scenario: Record<Scenario, (app: Now) => Promise<Reply>> = {
  everything,
  explain,
  leaves,
};

const system = host<Now, Act, Reply, Snap>({
  open: async (ctx) =>
    Object.assign(await openApp(ctx, { automations: ["daily-summary"] }), {
      last: undefined,
    }),
  act: async (app, a) => {
    app.last = await scenario[a.op](app);

    return app.last;
  },
  observe: async (app) => ({
    last: app.last,
    noWhy: (await snapshot(app)).filter((item) => item.why === "").length,
  }),
  close: closeApp,
});

/** The latest scenario's reply, judged once, at the check after it. */
const judge = (reply: Reply) => {
  switch (reply.op) {
    case "everything":
      expect(reply.missing, "now-has-everything-running").toEqual([]);
      assert(
        reply.mine.every((item) => item.why !== ""),
        "every-item-says-why",
        JSON.stringify(reply.mine),
      );
      assert(
        reply.mine
          .filter((item) => item.key.startsWith("run:"))
          .every((item) => item.until !== undefined && item.until !== ""),
        "a-run-says-what-it-waits-for",
        JSON.stringify(reply.mine),
      );
      assert(
        reply.replayed,
        "a-snapshot-and-its-changes-are-the-later-snapshot",
        "the changes didn't rebuild it",
      );

      return;
    case "explain":
      assert(
        reply.chain.includes(reply.parent),
        "explain-names-the-parent",
        reply.chain.join(", "),
      );
      expect(reply.gone, "a-cancelled-run-is-gone").toEqual("LiveItemGone");

      return;
    case "leaves":
      expect(reply.stillThere, "what-ended-leaves-now").toEqual([]);
      assert(
        reply.kestrelOnly,
        "a-coordinators-filter-shows-its-own",
        "another coordinator's item was shown",
      );
      assert(
        reply.othersKept,
        "the-rest-stays-and-filters-hold",
        "a live session was lost or the filter leaked",
      );
  }
};

export default test<Act, State, { system: typeof system }>({
  id: "live",
  maxSteps: scenarios.length,
  hosts: { system },
  state: () => ({ done: [] }),
  choices(w) {
    return scenarios.flatMap((op) =>
      w.state.done.includes(op) ? [] : [choice<Act>({ op })],
    );
  },
  act(w, a) {
    w.state.done.push(a.op);
    w.hosts.system.send(a);
  },
  check(w) {
    const snap = w.snapshots.system;

    if (snap.last !== undefined) judge(snap.last);

    expect(snap.noWhy, "every-item-has-a-why").toEqual(0);
  },
});
