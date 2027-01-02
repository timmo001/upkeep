/**
 * Proof 8 of the trial, fresh sessions, over the real server and two real
 * workers (`fixtures/kit.ts` says how they run), with the plugin's calls
 * made over HTTP with its own token: a coordinator is asked for a checkpoint
 * when its work ends, gets a fresh session from its saved state page, and
 * its rebuilt brief has its remit's wiki pages either way.
 *
 * Each trial runs both scenarios once, in an order the seed picks, each on
 * a coordinator of its own:
 *
 * - `compacts`: Kestrel's session going idle while its work is still in
 *   progress is left alone; once its work is done it's asked for a
 *   checkpoint, once, and not again at the next idle. The brief the plugin
 *   reads after has Kestrel's pages.
 * - `fresh`: Groundwork saves its state page and hands over to a fresh
 *   session, which replaces the old one (kept, ended), is the coordinator's
 *   session from then on, and is given the state page and the handover text
 *   as its prompt, beside the same brief pages.
 *
 * Across the trial: a coordinator has at most one session that isn't ended,
 * and a brief always has its coordinator's own page.
 */
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { CoordinatorId } from "@upkeep/api/ids";
import type { SessionId } from "@upkeep/api/ids";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import { Service as Work } from "@upkeep/api/work/Service";
import { Effect, Schema } from "effect";
import {
  type App,
  asPlugin,
  closeApp,
  newWork,
  on,
  openApp,
  promptsTo,
  startSession,
  workerA,
} from "./fixtures/kit.ts";
import { pause, waitFor } from "./local.ts";

const scenarios = ["compacts", "fresh"] as const;

type Scenario = (typeof scenarios)[number];

type Act = { readonly op: Scenario };

interface State {
  readonly done: Array<Scenario>;
}

const kestrel = Schema.decodeSync(CoordinatorId)("kestrel");
const groundwork = Schema.decodeSync(CoordinatorId)("groundwork");

const pages = {
  "coordinators/kestrel.md": "# Kestrel coordinator\n\nStanding notes.\n",
  "repos/timmo001/kestrel.md": "# Kestrel\n\nCameras and recordings.\n",
  "coordinators/groundwork.md": "# Groundwork coordinator\n\nStanding notes.\n",
  "repos/timmo001/groundwork.md": "# Groundwork\n\nThe design system.\n",
  "repos/timmo001/upkeep.md": "# Upkeep\n\nKeeps repositories current.\n",
} as const;

const kestrelPages = ["coordinators/kestrel", "repos/timmo001/kestrel"];

const stateText = (marker: string) =>
  [
    "## Open work",
    marker,
    "## Workers",
    "None running.",
    "## Waiting on the user",
    "Nothing.",
    "## Promised",
    "Nothing.",
    "## The user's direction",
    "Carry on.",
    "## Kept branches and builds",
    "None.",
    "## Later",
    "Nothing.",
  ].join("\n\n") + "\n";

const groundworkPages = [
  "coordinators/groundwork",
  "repos/timmo001/groundwork",
];

interface Step {
  readonly state: string;
  /** How many checkpoint prompts the coordinator's session has had since the scenario began. */
  readonly asked: number;
}

type Reply =
  | {
      readonly op: "compacts";
      /** `marked`: whether a checkpoint is pending, set before its prompt is sent in the background. */
      readonly whileWorking: Step & { readonly marked: boolean };
      readonly whenDone: Step;
      readonly idleAgain: number;
      readonly wiki: ReadonlyArray<string>;
    }
  | {
      readonly op: "fresh";
      readonly replaces: string | undefined;
      readonly was: string;
      readonly started: string;
      readonly owner: string;
      readonly oldState: string;
      readonly current: string | undefined;
      readonly promptedWithHandover: boolean;
      readonly before: ReadonlyArray<string>;
      readonly after: ReadonlyArray<string>;
      readonly handoverUnread: boolean;
    };

interface Snap {
  readonly last: Reply | undefined;
  /** Sessions not ended, by coordinator. */
  readonly live: Readonly<Record<string, number>>;
}

interface Fresh extends App {
  last: Reply | undefined;
}

const sessionOf = (app: Fresh, session: SessionId) =>
  on(
    app,
    Effect.flatMap(Sessions, (sessions) => sessions.get({ session })),
  );

/** A coordinator's own session, as the Coordinators service would have started it. */
const coordinatorSession = async (app: Fresh, coordinator: CoordinatorId) => {
  const session = await startSession(app, {
    title: `Coordinator: ${coordinator}`,
    role: "coordinator",
    coordinator,
    why: `Looks after ${coordinator}`,
    prompt: `Look after ${coordinator}.`,
    machine: workerA,
  });

  await on(
    app,
    Effect.flatMap(Coordinators, (coordinators) =>
      coordinators.attachSession({ coordinator, session: session.id }),
    ),
  );

  return session;
};

const checkpointPrompts = (app: Fresh, session: SessionId) =>
  promptsTo(app, workerA, session).filter((prompt) =>
    prompt.text.startsWith("Checkpoint ("),
  ).length;

/** The worker reports the session going idle, as it does when OpenCode says so. */
const goesIdle = (app: Fresh, session: SessionId) =>
  on(
    app,
    Effect.gen(function* () {
      const sessions = yield* Sessions;

      yield* sessions.observe({ session, state: "running" });
      yield* sessions.observe({ session, state: "idle" });
    }),
  );

const briefOf = (app: Fresh, coordinator: CoordinatorId) =>
  asPlugin(app, (client) => client["coordinators.brief"]({ coordinator }));

const compacts = async (app: Fresh): Promise<Reply> => {
  const n = ++app.turn;

  const work = await newWork(app, `Keeps Kestrel busy ${n}`, kestrel);

  await on(
    app,
    Effect.flatMap(Work, (works) =>
      works.update({ work: work.id, patch: { state: "in-progress" } }),
    ),
  );

  const session = await coordinatorSession(app, kestrel);
  const asked = () => checkpointPrompts(app, session.id);

  await goesIdle(app, session.id);

  const coordinator = await on(
    app,
    Effect.flatMap(Coordinators, (each) => each.get({ coordinator: kestrel })),
  );

  const whileWorking = {
    state: (await sessionOf(app, session.id)).state,
    marked: coordinator.checkpoint?.pending !== undefined,
    asked: asked(),
  };

  await on(
    app,
    Effect.flatMap(Work, (works) =>
      works.update({ work: work.id, patch: { state: "done" } }),
    ),
  );

  await goesIdle(app, session.id);

  await waitFor("the checkpoint to be asked for", () =>
    asked() > 0 ? true : undefined,
  );

  const whenDone = {
    state: (await sessionOf(app, session.id)).state,
    asked: asked(),
  };

  await goesIdle(app, session.id);
  // Long enough for a second prompt to arrive, if one was sent
  await pause(1000);

  return {
    op: "compacts",
    whileWorking,
    whenDone,
    idleAgain: asked(),
    wiki: (await briefOf(app, kestrel)).wiki.map(String).toSorted(),
  };
};

const fresh = async (app: Fresh): Promise<Reply> => {
  const n = ++app.turn;
  const old = await coordinatorSession(app, groundwork);
  const before = (await briefOf(app, groundwork)).wiki.map(String).toSorted();
  const handover = `Handover ${n}: carry on with the tokens fix`;
  const marker = `State ${n}: the tokens fix is half done`;

  await on(
    app,
    Effect.flatMap(Wiki, (wiki) =>
      wiki.saveState({
        coordinator: groundwork,
        text: stateText(marker),
      }),
    ),
  );

  const started = await asPlugin(app, (client) =>
    client["coordinators.freshSession"]({
      coordinator: groundwork,
      handover,
      reason: "by-hand",
    }),
  );

  const after = await briefOf(app, groundwork);

  const current = await on(
    app,
    Effect.flatMap(Coordinators, (coordinators) =>
      coordinators.get({ coordinator: groundwork }),
    ),
  );

  return {
    op: "fresh",
    replaces: started.replaces,
    was: old.id,
    started: started.id,
    owner: started.owner.coordinator,
    oldState: (await sessionOf(app, old.id)).state,
    current: current.session,
    promptedWithHandover: promptsTo(app, workerA, started.id).some(
      (prompt) =>
        prompt.text.includes(handover) && prompt.text.includes(marker),
    ),
    before,
    after: after.wiki.map(String).toSorted(),
    handoverUnread: after.unreadMessages.some((message) =>
      message.body.includes(handover),
    ),
  };
};

const scenario: Record<Scenario, (app: Fresh) => Promise<Reply>> = {
  compacts,
  fresh,
};

const observe = async (app: Fresh): Promise<Snap> => {
  const sessions = await on(
    app,
    Effect.flatMap(Sessions, (each) =>
      each.list({
        states: ["starting", "running", "waiting", "idle", "compacting"],
      }),
    ),
  );

  const live: Record<string, number> = {};

  for (const session of sessions)
    if (session.role === "coordinator")
      live[session.owner.coordinator] =
        (live[session.owner.coordinator] ?? 0) + 1;

  return { last: app.last, live };
};

const system = host<Fresh, Act, Reply, Snap>({
  open: async (ctx) =>
    Object.assign(await openApp(ctx, { pages }), { last: undefined }),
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
    case "compacts":
      expect(
        reply.whileWorking.marked,
        "idle-while-working-isnt-marked",
      ).toEqual(false);
      expect(reply.whileWorking.asked, "idle-while-working-isnt-asked").toEqual(
        0,
      );
      expect(reply.whenDone.asked, "work-done-asks-for-one-checkpoint").toEqual(
        1,
      );
      expect(reply.idleAgain, "idle-again-doesnt-ask-again").toEqual(1);
      expect(reply.wiki, "brief-after-checkpoint-has-the-remits-pages").toEqual(
        kestrelPages,
      );

      return;
    case "fresh":
      expect(reply.replaces, "fresh-session-replaces-the-old").toEqual(
        reply.was,
      );
      expect(reply.owner, "fresh-session-keeps-its-coordinator").toEqual(
        groundwork,
      );
      expect(reply.oldState, "the-old-session-ended").toEqual("ended");
      expect(reply.current, "the-coordinators-session-is-the-new-one").toEqual(
        reply.started,
      );
      assert(
        reply.promptedWithHandover,
        "fresh-session-is-given-the-state-page-and-handover",
        "its first prompt lacks one",
      );
      expect(reply.after, "brief-after-handover-has-the-remits-pages").toEqual(
        groundworkPages,
      );
      expect(reply.before, "brief-before-and-after-agree").toEqual(reply.after);
      assert(
        !reply.handoverUnread,
        "handover-isnt-a-message-to-itself",
        "it waits in the brief as well as the prompt",
      );
  }
};

export default test<Act, State, { system: typeof system }>({
  id: "fresh",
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

    for (const [coordinator, count] of Object.entries(snap.live))
      assert(
        count <= 1,
        "a-coordinator-has-one-live-session",
        `${coordinator} has ${count}`,
      );
  },
});
