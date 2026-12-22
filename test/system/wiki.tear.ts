/**
 * Proof 9 of the trial, the wiki, over the real server and two real
 * workers (`fixtures/kit.ts` says how they run), a git checkout cloned from
 * a bare remote, and the calls a plugin makes over HTTP with its own token:
 * a change to a decision of the user's without their words lands only with
 * their approval, a fix lands with a notice, and the coordinators relying on
 * the entry are told.
 *
 * Each trial runs every scenario once, in an order the seed picks, on a page
 * entry of its own:
 *
 * - `fix`: a fix from Groundwork to an entry on Kestrel's page lands as one
 *   commit, rewriting the entry in place with nothing stacked. Kestrel, whose
 *   page it is, and Machines, who relied on it, are each told once with an
 *   FYI and a notice, Groundwork who made it isn't, and nobody is woken.
 * - `decision`: a decision change waits as held. `land` doesn't let it
 *   through before his answer, and once he approves that change on its own,
 *   it's queued and lands with an `Approved-by` trailer, Kestrel is told and,
 *   having work in progress, woken.
 * - `reject`: a decision change he rejects never lands.
 *
 * Across the trial: no text of a decision change he didn't approve is ever
 * in the remote, and the wiki's checkout is clean.
 */
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { CoordinatorId, type SessionId, WikiPath } from "@upkeep/api/ids";
import { Service as Held } from "@upkeep/api/held/Service";
import type { Proposal } from "@upkeep/api/wiki/Schema";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import { Service as Work } from "@upkeep/api/work/Service";
import { Effect, Result, Schema } from "effect";
import {
  type App,
  asPlugin,
  closeApp,
  gitOut,
  newWork,
  on,
  openApp,
  promptsTo,
  remoteOf,
  startSession,
  workerA,
} from "./fixtures/kit.ts";
import { waitFor } from "./local.ts";

const scenarios = ["fix", "decision", "reject"] as const;

type Scenario = (typeof scenarios)[number];

type Act = { readonly op: Scenario };

interface State {
  readonly done: Array<Scenario>;
}

const coordinatorId = Schema.decodeSync(CoordinatorId);
const wikiPath = Schema.decodeSync(WikiPath);

const kestrel = coordinatorId("kestrel");
const groundwork = coordinatorId("groundwork");
const machines = coordinatorId("machines");

const page = wikiPath("repos/timmo001/kestrel.md");

/** How a notice and an FYI name the page: without its extension. */
const stem = wikiPath("repos/timmo001/kestrel");

const pages = {
  "repos/timmo001/kestrel.md": [
    "# Kestrel",
    "",
    "Cameras and recordings.",
    "",
    "### Camera quirk",
    "",
    "Kind: quirk",
    "Says: The camera drops after midnight.",
    "",
    "### Recording format",
    "",
    "Kind: design decision, set by him",
    "Says: Recordings are MP4.",
    "",
    "### Retention",
    "",
    "Kind: design decision, set by him",
    "Says: Recordings are kept for 30 days.",
    "",
  ].join("\n"),
  "coordinators/kestrel.md": "# Kestrel coordinator\n\nNotes.\n",
} as const;

type Reply =
  | {
      readonly op: "fix";
      readonly state: string;
      readonly landed: number;
      readonly subject: string;
      readonly entry: string;
      readonly stacked: boolean;
      readonly told: ReadonlyArray<string>;
      readonly notices: ReadonlyArray<string>;
      readonly proposerNotified: boolean;
      readonly woken: number;
    }
  | {
      readonly op: "decision";
      readonly state: string;
      readonly approved: string;
      readonly landedEarly: number;
      readonly entryEarly: string;
      readonly held: string;
      readonly landed: number;
      readonly trailer: string;
      readonly entry: string;
      readonly kestrelTold: boolean;
      readonly woken: boolean;
    }
  | {
      readonly op: "reject";
      readonly state: string;
      readonly landed: number;
      readonly entry: string;
    };

interface Snap {
  readonly last: Reply | undefined;
  /** The texts of changes he didn't approve that the remote has. */
  readonly leaked: ReadonlyArray<string>;
  /** Files the checkout has changed and not committed. */
  readonly dirty: number;
}

interface Wikis extends App {
  last: Reply | undefined;
  /** The text of each decision change that never had his approval. */
  readonly unapproved: Array<string>;
  kestrelSession: SessionId;
}

const open = async (ctx: { readonly seed: bigint }): Promise<Wikis> => {
  const app = await openApp(ctx, { pages });

  const session = await startSession(app, {
    title: "Coordinator: Kestrel",
    role: "coordinator",
    coordinator: kestrel,
    why: "Looks after Kestrel",
    prompt: "Look after Kestrel.",
    machine: workerA,
  });

  const work = await newWork(app, "Keeps Kestrel busy", kestrel);

  await on(
    app,
    Effect.gen(function* () {
      const coordinators = yield* Coordinators;

      yield* coordinators.attachSession({
        coordinator: kestrel,
        session: session.id,
      });

      yield* (yield* Work).update({
        work: work.id,
        patch: { state: "in-progress" },
      });
    }),
  );

  return Object.assign(app, {
    last: undefined,
    unapproved: [],
    kestrelSession: session.id,
  });
};

const pageOf = (app: Wikis) =>
  on(
    app,
    Effect.flatMap(Wiki, (wiki) => wiki.page({ path: page })),
  );

/** What a section of the page says now, from the page as the server indexed it. */
const sectionOf = async (app: Wikis, heading: string) => {
  const markdown = (await pageOf(app)).markdown;
  const after = markdown.split(`### ${heading}\n`)[1] ?? "";

  return (after.split("\n###")[0] ?? "").trim();
};

const subjects = (app: Wikis) =>
  gitOut(remoteOf(app), ["log", "--format=%s", "main"]);

const propose = (
  app: Wikis,
  input: {
    readonly heading: string;
    readonly kind: "fix" | "decision";
    readonly text: string;
    readonly urgent?: boolean;
  },
) =>
  asPlugin(app, (client) =>
    client["wiki.propose"]({
      key: `${app.seed}:${app.calls++}`,
      path: page,
      kind: input.kind,
      heading: input.heading,
      text: input.text,
      why: "The suite says so",
      by: { coordinator: groundwork },
      ...(input.urgent === true && { urgent: true }),
    }),
  );

const land = (app: Wikis, proposal: Proposal) =>
  on(
    app,
    Effect.flatMap(Wiki, (wiki) => wiki.land({ proposals: [proposal.id] })),
  );

const proposalOf = async (app: Wikis, id: string) =>
  (
    await on(
      app,
      Effect.flatMap(Wiki, (wiki) => wiki.proposals()),
    )
  ).find((each) => each.id === id);

const wokenFor = (app: Wikis) =>
  promptsTo(app, workerA, app.kestrelSession).length;

const fix = async (app: Wikis): Promise<Reply> => {
  const n = ++app.turn;
  const quirk = `The camera drops after midnight, so reconnect at 00:05 (${n}).`;
  const before = wokenFor(app);

  await asPlugin(app, (client) =>
    client["wiki.rely"]({ coordinator: machines, path: page }),
  );

  const proposal = await propose(app, {
    heading: "Camera quirk",
    kind: "fix",
    text: `Kind: quirk\nSays: ${quirk}`,
  });

  const landed = await land(app, proposal);

  const told = await on(
    app,
    Effect.gen(function* () {
      const coordinators = yield* Coordinators;

      return yield* Effect.forEach([kestrel, machines, groundwork], (each) =>
        coordinators
          .messages({ coordinator: each })
          .pipe(
            Effect.map((messages) =>
              messages.some(
                (message) =>
                  message.kind === "fyi" &&
                  message.to === each &&
                  message.from === groundwork &&
                  message.wiki.includes(stem) &&
                  message.body.includes(quirk.slice(0, 20)),
              )
                ? [each]
                : [],
            ),
          ),
      );
    }),
  );

  const notices = await on(
    app,
    Effect.gen(function* () {
      const wiki = yield* Wiki;

      return yield* Effect.forEach([kestrel, machines, groundwork], (each) =>
        wiki
          .notices({ coordinator: each })
          .pipe(
            Effect.map((found) =>
              found.some((notice) => notice.summary.includes(quirk))
                ? [each]
                : [],
            ),
          ),
      );
    }),
  );

  const entry = await sectionOf(app, "Camera quirk");

  return {
    op: "fix",
    state: (await proposalOf(app, proposal.id))?.state ?? "gone from the queue",
    landed: landed.proposals.length,
    subject: (await subjects(app)).split("\n")[0] ?? "",
    entry,
    stacked: /Earlier|Changes|Camera quirk[\s\S]*Camera quirk/.test(
      (await pageOf(app)).markdown,
    ),
    told: told.flat().toSorted(),
    notices: notices.flat().toSorted(),
    proposerNotified: told.flat().includes(groundwork),
    woken: wokenFor(app) - before,
  };
};

const decision = async (app: Wikis): Promise<Reply> => {
  const n = ++app.turn;
  const text = `Kind: design decision, set by him\nSays: Recordings are WebM (${n}).`;
  const before = wokenFor(app);

  app.unapproved.push(`Recordings are WebM (${n})`);

  const proposal = await propose(app, {
    heading: "Recording format",
    kind: "decision",
    text,
    urgent: true,
  });

  const queued = await waitFor("the change to be held for him", async () => {
    const found = await proposalOf(app, proposal.id);

    return found?.held === undefined ? undefined : found;
  });

  const held = queued.held;

  if (held === undefined) throw new Error("A decision change has no held item");

  const attempt = await land(app, proposal);

  const entryEarly = await sectionOf(app, "Recording format");

  // He approves this one change on its own, with its item still open
  const approved = await on(
    app,
    Effect.flatMap(Wiki, (wiki) =>
      wiki.approve({ proposal: proposal.id }).pipe(Effect.result),
    ),
  );

  // Landing is judged below, so a change that never queues isn't a timeout here
  await waitFor(
    "the approved change to be queued",
    async () =>
      (await proposalOf(app, proposal.id))?.state === "queued"
        ? true
        : undefined,
    10_000,
  ).catch(() => undefined);

  // It's approved now, so it may land
  app.unapproved.pop();

  const landed = await land(app, proposal);

  const trailer = await gitOut(remoteOf(app), [
    "log",
    "-1",
    "--format=%B",
    "main",
  ]);

  const told = await on(
    app,
    Effect.flatMap(Wiki, (wiki) => wiki.notices({ coordinator: kestrel })),
  );

  await waitFor(
    "the coordinator with work in progress to be woken",
    () => (wokenFor(app) > before ? true : undefined),
    10_000,
  ).catch(() => undefined);

  return {
    op: "decision",
    state: queued.state,
    approved: Result.isFailure(approved) ? approved.failure._tag : "queued",
    landedEarly: attempt.proposals.length,
    entryEarly,
    held,
    landed: landed.proposals.length,
    trailer,
    entry: await sectionOf(app, "Recording format"),
    kestrelTold: told.some((notice) => notice.summary.includes(`WebM (${n})`)),
    woken: wokenFor(app) > before,
  };
};

const reject = async (app: Wikis): Promise<Reply> => {
  const n = ++app.turn;
  const text = `Kind: design decision, set by him\nSays: Recordings are kept for 1 day (${n}).`;

  app.unapproved.push(`Recordings are kept for 1 day (${n})`);

  const proposal = await propose(app, {
    heading: "Retention",
    kind: "decision",
    text,
    urgent: true,
  });

  const queued = await waitFor("the change to be held for him", async () => {
    const found = await proposalOf(app, proposal.id);

    return found?.held === undefined ? undefined : found;
  });

  const held = queued.held;

  if (held === undefined) throw new Error("A decision change has no held item");

  await on(
    app,
    Effect.flatMap(Held, (each) =>
      each.answer({ held, choice: "reject", from: "dashboard" }),
    ),
  );

  await waitFor(
    "the change to be rejected",
    async () =>
      (await proposalOf(app, proposal.id)) === undefined ? true : undefined,
    10_000,
  );

  const landed = await land(app, proposal);

  return {
    op: "reject",
    state: "rejected",
    landed: landed.proposals.length,
    entry: await sectionOf(app, "Retention"),
  };
};

const scenario: Record<Scenario, (app: Wikis) => Promise<Reply>> = {
  fix,
  decision,
  reject,
};

const observe = async (app: Wikis): Promise<Snap> => {
  const leaked: Array<string> = [];

  for (const text of app.unapproved)
    if ((await gitOut(remoteOf(app), ["grep", "-c", text, "main"])) !== "")
      leaked.push(text);

  return {
    last: app.last,
    leaked,
    dirty: (await gitOut(`${app.folder}/wiki`, ["status", "--porcelain"]))
      .split("\n")
      .filter((line) => line !== "").length,
  };
};

const system = host<Wikis, Act, Reply, Snap>({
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
    case "fix":
      expect(reply.landed, "a-fix-lands").toEqual(1);
      expect(reply.subject, "a-fix-is-one-commit").toEqual(
        "Land 1 wiki changes",
      );
      assert(
        reply.entry.includes("reconnect at 00:05") &&
          !reply.entry.includes("drops after midnight.\n"),
        "the-entry-is-rewritten-in-place",
        reply.entry,
      );
      assert(
        !reply.stacked,
        "nothing-is-stacked",
        "history was kept in the page",
      );
      expect(reply.told, "relying-coordinators-get-an-fyi").toEqual([
        kestrel,
        machines,
      ]);
      expect(reply.notices, "relying-coordinators-get-a-notice").toEqual([
        kestrel,
        machines,
      ]);
      assert(
        !reply.proposerNotified,
        "the-proposer-isnt-told-of-its-own-change",
        "it was",
      );
      expect(reply.woken, "a-fix-wakes-nobody").toEqual(0);

      return;
    case "decision":
      expect(reply.state, "a-decision-change-waits-held").toEqual("held");
      expect(reply.approved, "approving-one-change-queues-it").toEqual(
        "queued",
      );
      expect(
        reply.landedEarly,
        "land-passes-over-an-unapproved-change",
      ).toEqual(0);
      assert(
        reply.entryEarly.includes("Recordings are MP4"),
        "the-entry-is-unchanged-before-his-answer",
        reply.entryEarly,
      );
      expect(reply.landed, "an-approved-decision-lands").toEqual(1);
      assert(
        reply.trailer.includes(`Approved-by: held/${reply.held}`),
        "a-landed-decision-names-who-approved-it",
        reply.trailer,
      );
      assert(
        reply.entry.includes("Recordings are WebM"),
        "the-approved-entry-is-rewritten",
        reply.entry,
      );
      assert(reply.kestrelTold, "the-owner-is-told-of-a-decision", "no notice");
      assert(
        reply.woken,
        "the-owner-with-work-in-progress-is-woken",
        "no wake",
      );

      return;
    case "reject":
      expect(reply.landed, "a-rejected-change-never-lands").toEqual(0);
      assert(
        reply.entry.includes("kept for 30 days"),
        "a-rejected-entry-is-unchanged",
        reply.entry,
      );
  }
};

export default test<Act, State, { system: typeof system }>({
  id: "wiki",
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

    expect(snap.leaked, "no-unapproved-decision-reaches-the-remote").toEqual(
      [],
    );
    expect(snap.dirty, "the-checkout-is-clean").toEqual(0);
  },
});
