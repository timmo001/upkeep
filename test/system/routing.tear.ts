/**
 * Proof 4 of the trial, routing, over the real server and two real workers
 * (`fixtures/kit.ts` says how they run): sample work routes as the remits in
 * `spec/coordinators.md` say, System Bridge's Core integration included; a
 * worker started by a worker inherits its owner and nothing unowned is
 * guessed; a handover declined once goes back to its sender, then to General,
 * then holds one decision for him; an FYI wakes nobody.
 *
 * Each trial runs every scenario once, in an order the seed picks:
 *
 * - `ranks`: a subject for each rank of `route` (open work, named, repo, repo
 *   path, owner glob at two lengths, machine, topic, none), and the Core
 *   integration's path against the rest of Core.
 * - `inherit`: a session started from another, on the other worker, and a
 *   third from that, keep the work and coordinator; a session with no owner
 *   goes to General flagged and held for him; an unknown parent is refused.
 * - `declines`: a handover declined once, with a reason, returns to its
 *   sender; declining it again is `AlreadyDeclined`; a second decline in the
 *   same chain bounces it to General; General's decline holds one decision.
 * - `fyi`: an FYI to a coordinator with a live session wakes it no more than
 *   the handover sent after it does, and waits unread in its brief.
 *
 * Across the trial: every routed answer is one the rank says, and no session
 * is unowned unless the suite made it so.
 */
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import type { Routed, RouteSubject } from "@upkeep/api/coordinators/Schema";
import { CoordinatorId, RepoSlug, SessionId } from "@upkeep/api/ids";
import { Service as Held } from "@upkeep/api/held/Service";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Service as Work } from "@upkeep/api/work/Service";
import { Effect, Predicate, Result, Schema } from "effect";
import {
  type App,
  closeApp,
  machineId,
  newWork,
  on,
  openApp,
  promptsTo,
  startSession,
  workerA,
  workerB,
} from "./fixtures/kit.ts";
import { waitFor } from "./local.ts";

const scenarios = ["ranks", "inherit", "declines", "fyi"] as const;

type Scenario = (typeof scenarios)[number];

type Act = { readonly op: Scenario };

interface State {
  readonly done: Array<Scenario>;
}

const coordinatorId = Schema.decodeSync(CoordinatorId);
const repoSlug = Schema.decodeSync(RepoSlug);
const sessionId = Schema.decodeSync(SessionId);

const kestrel = coordinatorId("kestrel");
const groundwork = coordinatorId("groundwork");
const general = coordinatorId("general");
const machines = coordinatorId("machines");
const systemBridge = coordinatorId("system-bridge");
const homeAssistant = coordinatorId("home-assistant");

/** A machine the Machines coordinator's remit is given for the `machine` rank. */
const hosted = machineId("worker-a");

interface Case {
  readonly name: string;
  readonly subject: RouteSubject;
  readonly expected: Routed;
}

type Reply =
  | {
      readonly op: "ranks";
      readonly cases: ReadonlyArray<{
        readonly name: string;
        readonly got: Routed;
        readonly expected: Routed;
      }>;
    }
  | {
      readonly op: "inherit";
      readonly child: { readonly owner: string; readonly work: string };
      readonly grandchild: { readonly owner: string; readonly work: string };
      readonly expectedWork: string;
      readonly parentOf: string;
      readonly onOtherWorker: boolean;
      readonly stray: {
        readonly owner: string;
        readonly flagged: string | undefined;
        readonly held: number;
      };
      readonly unknownParent: string;
    }
  | {
      readonly op: "declines";
      readonly firstState: string;
      readonly workStayed: boolean;
      readonly again: string;
      readonly secondState: string;
      readonly generalGot: number;
      readonly generalState: string;
      readonly decisions: number;
      readonly keepChoice: boolean;
    }
  | {
      readonly op: "fyi";
      readonly woken: ReadonlyArray<string>;
      readonly unread: ReadonlyArray<string>;
    };

interface Snap {
  readonly last: Reply | undefined;
  /** Sessions flagged unowned that the suite didn't make so. */
  readonly flagged: number;
  readonly flaggedMade: number;
}

interface Routing extends App {
  last: Reply | undefined;
  flaggedMade: number;
}

const open = async (ctx: { readonly seed: bigint }): Promise<Routing> => {
  const app = await openApp(ctx, {
    pages: { "coordinators/kestrel.md": "# Kestrel coordinator\n\nNotes.\n" },
  });

  return Object.assign(app, { last: undefined, flaggedMade: 0 });
};

const ranks = async (app: Routing): Promise<Reply> => {
  const work = await newWork(app, "Route me", kestrel);

  // The remits the spec gives, plus two entries the suite adds so every rank
  // has a subject: a longer owner glob for Kestrel and a machine for Machines
  await on(
    app,
    Effect.gen(function* () {
      const coordinators = yield* Coordinators;
      const kestrelNow = yield* coordinators.get({ coordinator: kestrel });
      const machinesNow = yield* coordinators.get({ coordinator: machines });

      yield* coordinators.update({
        coordinator: kestrel,
        remit: {
          ...kestrelNow.remit,
          ownerGlobs: [...kestrelNow.remit.ownerGlobs, "timmo001/ha-cameras-*"],
        },
      });

      yield* coordinators.update({
        coordinator: machines,
        remit: {
          ...machinesNow.remit,
          machines: [...machinesNow.remit.machines, hosted],
        },
      });
    }),
  );

  const cases: ReadonlyArray<Case> = [
    {
      name: "open work",
      subject: { work: work.id, repo: repoSlug("timmo001/upkeep") },
      expected: { coordinator: kestrel, by: "open-work" },
    },
    {
      name: "named",
      subject: { coordinator: groundwork, repo: repoSlug("timmo001/upkeep") },
      expected: { coordinator: groundwork, by: "named" },
    },
    {
      name: "repo",
      subject: { repo: repoSlug("timmo001/kestrel"), topic: "System Bridge" },
      expected: { coordinator: kestrel, by: "repo" },
    },
    {
      name: "core integration path",
      subject: {
        repo: repoSlug("home-assistant/core"),
        path: "homeassistant/components/system_bridge/sensor.py",
      },
      expected: { coordinator: systemBridge, by: "repo-path" },
    },
    {
      name: "rest of core by path",
      subject: {
        repo: repoSlug("home-assistant/core"),
        path: "homeassistant/components/hue/light.py",
      },
      expected: { coordinator: homeAssistant, by: "owner-glob" },
    },
    {
      name: "rest of core",
      subject: { repo: repoSlug("home-assistant/core") },
      expected: { coordinator: homeAssistant, by: "owner-glob" },
    },
    {
      name: "longer owner glob",
      subject: { repo: repoSlug("timmo001/ha-cameras-card") },
      expected: { coordinator: kestrel, by: "owner-glob" },
    },
    {
      name: "shorter owner glob",
      subject: { repo: repoSlug("timmo001/ha-light-card") },
      expected: { coordinator: homeAssistant, by: "owner-glob" },
    },
    {
      name: "machine",
      subject: { machine: hosted },
      expected: { coordinator: machines, by: "machine" },
    },
    {
      name: "topic",
      subject: { topic: "cameras" },
      expected: { coordinator: kestrel, by: "topic" },
    },
    {
      name: "none",
      subject: { repo: repoSlug("acme/unclaimed") },
      expected: { coordinator: general, by: "general" },
    },
    {
      name: "nothing to go on",
      subject: {},
      expected: { coordinator: general, by: "general" },
    },
  ];

  const got = await on(
    app,
    Effect.flatMap(Coordinators, (coordinators) =>
      Effect.forEach(cases, (each) => coordinators.route(each.subject)),
    ),
  );

  return {
    op: "ranks",
    cases: cases.map((each, index) => ({
      name: each.name,
      expected: each.expected,
      got: got[index] ?? { coordinator: general, by: "general" },
    })),
  };
};

const inherit = async (app: Routing): Promise<Reply> => {
  const n = ++app.turn;
  const work = await newWork(app, `Split change ${n}`, kestrel);

  const parent = await startSession(app, {
    title: `Lead ${n}`,
    role: "builder",
    why: "Splits a change",
    prompt: "Split the change and hand part of it on.",
    work: work.id,
    machine: workerA,
  });

  const child = await startSession(app, {
    title: `Helper ${n}`,
    role: "quick",
    why: "Takes part of its parent's change",
    prompt: "Do your part.",
    parent: parent.id,
    machine: workerB,
  });

  const grandchild = await startSession(app, {
    title: `Sub-helper ${n}`,
    role: "quick",
    why: "Takes part of its parent's part",
    prompt: "Do a smaller part.",
    parent: child.id,
    machine: workerA,
  });

  const stray = await startSession(app, {
    title: `Stray ${n}`,
    role: "quick",
    why: "Started with nothing to say whose it is",
    prompt: "Wait.",
    machine: workerA,
  });

  app.flaggedMade += 1;

  const held = await on(
    app,
    Effect.flatMap(Held, (each) =>
      each.list({ kinds: ["unowned-session"], coordinator: general }),
    ),
  );

  const unknown = await on(
    app,
    Effect.flatMap(Sessions, (sessions) =>
      sessions.start({
        title: "Orphan",
        role: "quick",
        why: "Names a parent that isn't there",
        prompt: "Wait.",
        parent: sessionId("ses_missing"),
      }),
    ).pipe(Effect.result),
  );

  const ownerOf = (session: typeof child) => ({
    owner: session.owner.coordinator,
    work: session.owner.work ?? "none",
  });

  return {
    op: "inherit",
    child: ownerOf(child),
    grandchild: ownerOf(grandchild),
    expectedWork: work.id,
    parentOf: `${child.owner.parent ?? "none"}|${grandchild.owner.parent ?? "none"}`,
    onOtherWorker:
      child.machine === workerB &&
      app.opencode.get(workerB)?.fake.sessions.has(child.id) === true,
    stray: {
      owner: stray.owner.coordinator,
      flagged: stray.owner.flagged,
      held: held.filter((item) => item.about.session === stray.id).length,
    },
    unknownParent: Result.isFailure(unknown)
      ? Predicate.isTagged(unknown.failure, "LinkFailed")
        ? `LinkFailed ${unknown.failure.reason}`
        : unknown.failure._tag
      : "started",
  };
};

const declines = async (app: Routing): Promise<Reply> => {
  const n = ++app.turn;
  const work = await newWork(app, `Hand over ${n}`, kestrel);

  const result = await on(
    app,
    Effect.gen(function* () {
      const coordinators = yield* Coordinators;
      const works = yield* Work;

      const first = yield* coordinators.send({
        kind: "handover",
        from: kestrel,
        to: groundwork,
        work: work.id,
        body: `Take this library fix ${n}`,
      });

      const declined = yield* coordinators.decline({
        message: first.id,
        by: groundwork,
        reason: "It's an app change, not the library",
      });

      const stayed = (yield* works.get({ work: work.id })).coordinator;

      const again = yield* coordinators
        .decline({
          message: first.id,
          by: groundwork,
          reason: "Still not the library",
        })
        .pipe(Effect.result);

      const second = yield* coordinators.send({
        kind: "handover",
        from: kestrel,
        to: groundwork,
        work: work.id,
        body: `Take this library fix, again ${n}`,
      });

      const bounced = yield* coordinators.decline({
        message: second.id,
        by: groundwork,
        reason: "Same answer",
      });

      const toGeneral = (yield* coordinators.messages({
        coordinator: general,
      })).filter(
        (message) =>
          message.kind === "handover" &&
          message.from === kestrel &&
          message.work === work.id &&
          message.state === "open",
      );

      const forwarded = toGeneral[0];

      if (forwarded === undefined)
        return yield* Effect.die("The bounce reached no one");

      const last = yield* coordinators.decline({
        message: forwarded.id,
        by: general,
        reason: "It stays with Kestrel",
      });

      const held = yield* (yield* Held).list({
        kinds: ["decision"],
        coordinator: general,
      });

      const mine = held.filter((item) => item.about.work === work.id);

      return {
        firstState: declined.state,
        stayed: stayed === kestrel,
        again: Result.isFailure(again) ? again.failure._tag : "declined again",
        secondState: bounced.state,
        generalGot: toGeneral.length,
        generalState: last.state,
        decisions: mine.length,
        keepChoice: mine.some((item) =>
          item.choices.some((each) => each.id === "keep"),
        ),
      };
    }),
  );

  return {
    op: "declines",
    firstState: result.firstState,
    workStayed: result.stayed,
    again: result.again,
    secondState: result.secondState,
    generalGot: result.generalGot,
    generalState: result.generalState,
    decisions: result.decisions,
    keepChoice: result.keepChoice,
  };
};

const fyi = async (app: Routing): Promise<Reply> => {
  const n = ++app.turn;

  const session = await startSession(app, {
    title: "Coordinator: Groundwork",
    role: "coordinator",
    coordinator: groundwork,
    why: "Looks after Groundwork",
    prompt: "Look after Groundwork.",
    machine: workerA,
  });

  await on(
    app,
    Effect.flatMap(Coordinators, (coordinators) =>
      coordinators.attachSession({
        coordinator: groundwork,
        session: session.id,
      }),
    ),
  );

  const before = promptsTo(app, workerA, session.id).length;
  const note = `FYI ${n}: the docs moved`;
  const handover = `Handover ${n}: take the tokens fix`;

  await on(
    app,
    Effect.gen(function* () {
      const coordinators = yield* Coordinators;

      yield* coordinators.send({
        kind: "fyi",
        from: kestrel,
        to: groundwork,
        body: note,
      });

      yield* coordinators.send({
        kind: "handover",
        from: kestrel,
        to: groundwork,
        body: handover,
      });
    }),
  );

  // A wake is delivered in the order it was made, so the handover's reaching
  // the session shows any wake the FYI made has been delivered before it
  await waitFor("the handover to wake the session", () =>
    promptsTo(app, workerA, session.id).some((prompt) =>
      prompt.text.includes(handover),
    )
      ? true
      : undefined,
  );

  const unread = await on(
    app,
    Effect.flatMap(Coordinators, (coordinators) =>
      coordinators.messages({ coordinator: groundwork, unreadOnly: true }),
    ),
  );

  return {
    op: "fyi",
    woken: promptsTo(app, workerA, session.id)
      .slice(before)
      .map((prompt) => prompt.text),
    unread: unread.map((message) => message.body),
  };
};

const scenario: Record<Scenario, (app: Routing) => Promise<Reply>> = {
  ranks,
  inherit,
  declines,
  fyi,
};

const observe = async (app: Routing): Promise<Snap> => {
  const flagged = await on(
    app,
    Effect.flatMap(Sessions, (sessions) => sessions.list({ flagged: true })),
  );

  return {
    last: app.last,
    flagged: flagged.length,
    flaggedMade: app.flaggedMade,
  };
};

const system = host<Routing, Act, Reply, Snap>({
  open,
  act: async (app, a) => {
    app.last = await scenario[a.op](app);

    return app.last;
  },
  observe,
  close: closeApp,
});

/** The latest scenario's reply, judged once, at the check after it. */
const judge = (reply: Reply) => {
  switch (reply.op) {
    case "ranks":
      for (const each of reply.cases)
        expect(each.got, `routes-${each.name.replaceAll(" ", "-")}`).toEqual(
          each.expected,
        );

      return;
    case "inherit":
      expect(reply.child.owner, "child-coordinator-inherited").toEqual(kestrel);
      expect(reply.child.work, "child-work-inherited").toEqual(
        reply.expectedWork,
      );
      expect(
        reply.grandchild.owner,
        "grandchild-coordinator-inherited",
      ).toEqual(kestrel);
      expect(reply.grandchild.work, "grandchild-work-inherited").toEqual(
        reply.expectedWork,
      );
      assert(
        reply.parentOf.split("|").every((each) => each !== "none"),
        "children-linked-to-their-parents",
        reply.parentOf,
      );
      assert(
        reply.onOtherWorker,
        "child-on-the-worker-asked-for",
        "the child isn't in worker-b's OpenCode",
      );
      expect(reply.stray.owner, "stray-goes-to-general").toEqual(general);
      expect(reply.stray.flagged, "stray-flagged-unowned").toEqual("unowned");
      expect(reply.stray.held, "stray-held-for-him").toEqual(1);
      expect(reply.unknownParent, "unknown-parent-fails-loudly").toEqual(
        "LinkFailed parent-unknown",
      );

      return;
    case "declines":
      expect(reply.firstState, "first-decline-declined").toEqual("declined");
      assert(
        reply.workStayed,
        "first-decline-leaves-work-with-sender",
        "the work moved",
      );
      expect(reply.again, "declining-twice-refused").toEqual("AlreadyDeclined");
      expect(reply.secondState, "second-decline-bounces").toEqual("bounced");
      expect(reply.generalGot, "bounce-reaches-general-once").toEqual(1);
      expect(reply.generalState, "general-decline-closes-it").toEqual(
        "declined",
      );
      expect(reply.decisions, "general-decline-holds-one-decision").toEqual(1);
      assert(reply.keepChoice, "decision-offers-keeping-it", "no keep choice");

      return;
    case "fyi":
      expect(
        reply.woken.length,
        "fyi-wakes-nobody-the-handover-wakes-once",
      ).toEqual(1);
      assert(
        reply.woken.every((text) => text.includes("Handover")),
        "only-the-handover-woke-it",
        reply.woken.join(" | "),
      );
      assert(
        reply.unread.some((text) => text.startsWith("FYI")),
        "fyi-waits-unread",
        reply.unread.join(" | "),
      );
  }
};

export default test<Act, State, { system: typeof system }>({
  id: "routing",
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

    expect(snap.flagged, "no-session-unowned-but-the-strays").toEqual(
      snap.flaggedMade,
    );
  },
});
