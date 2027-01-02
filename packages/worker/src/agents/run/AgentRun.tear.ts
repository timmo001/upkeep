/**
 * A Tear model of AgentRun: its real service, Held, Coordinators and Infra on
 * their `layerSql` over `:memory:`, Checkouts over real `git` with two bare
 * origins on `file://`, and the real Outages and RunLog, on a test clock set
 * before they build. Three stand in locally: Sessions, whose `start` is
 * where the scripted agent begins (the real one would need a machine and its
 * channel to place a session), and Wiki, which records proposals (the real one
 * needs a git checkout per app); OpenCode is that scripted agent behind the
 * `OpenCodeAccess` port, answering prompts, committing in its worktree, never
 * finishing, or going away and coming back. The port's bridge to W2's real
 * client is tested in `OpenCodeAccess.test.ts`.
 *
 * Each action is one `AgentRun.run`, seeded in its contract, what the agent
 * does (a valid block, a broken one, a repaired one, a question, nothing, or
 * the time-box expiring), what the reviewer says (pass, points, or points
 * once), whether the repository pushes first, whether the run holds, and
 * whether OpenCode is down at the start or drops out mid-turn, and for how
 * long. While something waits on the test clock the driver advances it a
 * minute at a time.
 *
 * It checks that a step key makes one builder session; that a broken block
 * always fails and never guesses; that nothing is pushed under hold or in a
 * review-first repository, and a push-first one pushes exactly when its change
 * passed through to a Push output; that a held outcome leaves its workspace
 * every success that isn't held removes the workspace and ends every
 * session, and a failure leaves the workspace; that a session stays open only while Held has something open; that
 * waiting out an outage is transient when it never ends; that a run handed
 * back (cut off while its builder works, its session and workspace left) is
 * picked up by the attempt after it on that session and workspace, with no
 * second builder; that an attempt after a failed one finds the commit and the
 * uncommitted file in the same place and is told of them; that a permission
 * open for longer than the time-box doesn't use it, across a hand-back too;
 * and that a session OpenCode drops out under mid-turn is
 * carried on, never ended or doubled, and replaced only when OpenCode comes
 * back without it.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the model's fixtures need synchronous real git and files, outside the service under test */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { Service as Held } from "@upkeep/api/held/Service";
import { CoordinatorId, RunId, SessionId } from "@upkeep/api/ids";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { InboxUnreachable } from "@upkeep/api/inbox/Schema";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import {
  NoRunner,
  Profile,
  SessionNotFound,
  type Role,
  type Session,
} from "@upkeep/api/sessions/Schema";
import type { Interface as SessionsInterface } from "@upkeep/api/sessions/Service";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Service as Summary } from "@upkeep/api/summary/Service";
import { Output, type OutputContract } from "@upkeep/api/steps";
import type { Proposal } from "@upkeep/api/wiki/Schema";
import type { Interface as WikiInterface } from "@upkeep/api/wiki/Service";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import { testLayer as coordinatorsLayer } from "@upkeep/server/coordinators/testing";
import { layerMemory as infraLayer } from "@upkeep/server/settings/testing";
import {
  Clock,
  DateTime,
  Effect,
  Exit,
  Fiber,
  Layer,
  ManagedRuntime,
  Option,
  Random,
  Schema,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import {
  layer as checkoutsLayer,
  messagesOn,
  originOf,
  outsidePush,
  removeRoot,
  repoSlug,
  seedOrigin,
  sh,
  tempRoot,
  tipOn,
  tryGit,
} from "../../checkouts/testing.ts";
import * as Recorded from "../../checkouts/Recorded.ts";
import * as Fixtures from "../../runtime/fixtures.ts";
import { WorkerConfig } from "../../runtime/Config.ts";
import { HandBack } from "../../runtime/HandBack.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { AgentRun, layer as agentRunLayer } from "./AgentRun.ts";
import { CheckRunner } from "./Checks.ts";
import {
  OpenCodeAccess,
  OpenCodeProblem,
  type Interface as OpenCodeInterface,
} from "./OpenCodeAccess.ts";
import { layerOf as outagesLayer } from "./Outages.ts";
import { defaultMinutes, graceMinutes, warning } from "./timebox.ts";

const widgets = "acme/widgets";
const gadgets = "acme/gadgets";

type Agent = "valid" | "broken" | "repaired" | "question" | "stuck" | "nothing";

type Reviewer =
  | "pass"
  | "points"
  | "points-then-pass"
  | "points-and-asks"
  | "broken"
  | "asks";

/**
 * `short` and `never` are down from the start. The rest drop while a turn is in
 * flight: `mid` comes back after a couple of probes, `blip` is back by the first
 * probe (a quick restart), `twice` drops again once back, `reworking` drops on
 * the builder's second turn, `lost` never comes back and `gone` comes back
 * without the session.
 */
type Outage =
  | "none"
  | "short"
  | "never"
  | "mid"
  | "blip"
  | "twice"
  | "reworking"
  | "lost"
  | "gone";

/** The outages a run carries its session through. */
const carriedThrough: ReadonlyArray<Outage> = [
  "mid",
  "blip",
  "twice",
  "reworking",
];

type Rework =
  "fix" | "half" | "revert" | "ask" | "large" | "amend" | "refuse" | "broken";

type End = "works" | "refused" | "drops";

type Contract = Exclude<OutputContract, "review">;

interface RunAct {
  readonly op: "run";
  readonly contract: Contract;
  readonly agent: Agent;
  readonly reviewer: Reviewer;
  /** What the builder does with the reviewer's points: commit a fix (`half` leaves an edit out of it), undo its commits, or ask a question. */
  readonly rework: Rework;
  /** Sessions can't be ended through the server (refused, or the link drops as a defect), so the worker stops and archives them itself. */
  readonly end: End;
  readonly repo: typeof widgets | typeof gadgets;
  readonly hold: boolean;
  readonly outage: Outage;
  /**
   * A drift rebase of a branch over a parent that moved, in place of a change:
   * the agent's rebase replays every commit as it was (`clean`, which lands
   * with nothing held) or resolves a conflict (`resolved`, which is held).
   */
  readonly rebase?: "clean" | "resolved";
  /**
   * What the repository's own check says of a resolved rebase: it passes or
   * fails; absent, the repository has no check, so nothing vouches for it.
   */
  /**
   * `fixed` fails on the change as first built and passes once it's reworked;
   * `uncommitted` passes, over an edit the agent left out of its commit;
   * `rewrites` is `fixed`, changing a tracked file each time it runs.
   */
  /** `breaks` passes on the change and fails on the fix of its review's points; `hang` never ends. */
  readonly checks?:
    "pass" | "breaks" | "fail" | "fixed" | "rewrites" | "uncommitted" | "hang";
  /** The worker restarts while the reviewer reads the push, the builder fixes its points, the reviewer reads a large fix, or the builder fixes a failed check. */
  readonly restart?: "review" | "fix" | "second" | "check";
  /** The builder's session is gone when the next attempt picks the run up. */
  readonly gone?: true;
  /** Someone else pushes to the branch while the builder fixes the points. */
  readonly moves?: "clean" | "conflict";
  /** The builder says people will notice its change. */
  readonly noticeable?: true;
  /** The coordinator has no session to wake. */
  readonly asleep?: true;
  /** Where the check comes from when the request names none: the repository's mise task, or Upkeep's settings for it. */
  readonly from?: "mise" | "settings" | "settings-cased";
  /** The worker hands the run back while the builder works, and the run's next attempt picks it up. */
  readonly handBack?: true;
  /** The attempt that fails is followed by another of the same run, as the step's retry is. */
  readonly retry?: true;
  /** The agent asks for a permission that's open for longer than its time-box, then works on a few minutes. Or (`fails`) it asks, the looks after the third only fail or hang, and it never goes idle. */
  readonly asks?: true | "fails";
  /** The first attempt is cut off part way through for a lost lease, which keeps its work, or a cancel, which doesn't. */
  readonly cut?: "lost" | "cancel";
  /** The hand-back or `cut` lands as the session has started, before the run waits on it. */
  readonly atStart?: true;
}

type Act = RunAct;

const Reply = Schema.Struct({
  op: Schema.Literal("run"),
  result: Schema.Literals(["ok", "failed"]),
  outcome: Schema.String,
  failure: Schema.NullOr(
    Schema.Struct({ transient: Schema.Boolean, message: Schema.String }),
  ),
  outputs: Schema.Array(Schema.String),
  builders: Schema.Number,
  reviewers: Schema.Number,
  builderEnded: Schema.Number,
  reviewerEnded: Schema.Number,
  workspaceExists: Schema.NullOr(Schema.Boolean),
  tipMoved: Schema.Boolean,
  proposals: Schema.Number,
  heldOpened: Schema.Number,
  heldSummaries: Schema.Array(Schema.String),
  /** What the first item opened recommends. */
  recommended: Schema.NullOr(Schema.String),
  /** What Approve on the held change runs first. */
  validateCmd: Schema.NullOr(Schema.String),
  heldWithSubject: Schema.Number,
  feedback: Schema.Number,
  /** Failed checks sent back to the builder. */
  checkFeedback: Schema.Number,
  /** The check commands run. */
  ran: Schema.Array(Schema.String),
  /** Builders ended while OpenCode had dropped mid-turn and they might still be running. */
  endedMidOutage: Schema.Number,
  reportId: Schema.NullOr(Schema.String),
  /** What the coordinator's session was woken with. */
  woken: Schema.Array(Schema.String),
  said: Schema.Array(Schema.String),
  recorded: Schema.Array(
    Schema.Struct({
      repo: Schema.String,
      branch: Schema.String,
      commit: Schema.String,
      visible: Schema.Boolean,
    }),
  ),
  /** The subjects of the commits the run added to the default branch, newest first. */
  added: Schema.Array(Schema.String),
  /** The pushes the outcome names, and its summary. */
  pushes: Schema.Array(Schema.String),
  summary: Schema.String,
  reworkedText: Schema.Boolean,
  /** Whether a held change says it's a rebase, "undefined" when it doesn't; null when the run held no change. */
  heldRebased: Schema.NullOr(Schema.String),
  /** What a rebase left on its branch and in the Log and the held review, null for any other run. */
  followed: Schema.NullOr(
    Schema.Struct({
      before: Schema.String,
      after: Schema.String,
      /** The branch's commit messages, newest first, down to where it left the parent. */
      messages: Schema.Array(Schema.String),
      onParent: Schema.Boolean,
      notable: Schema.Number,
      /** The notable row says the rebase landed after a review, not with nothing to review. */
      reviewed: Schema.Boolean,
      /** What the notable row keeps for Undo: the branch's tip before, and where it was pushed. */
      oldTip: Schema.NullOr(Schema.String),
      pushedTip: Schema.NullOr(Schema.String),
      held: Schema.NullOr(
        Schema.Struct({
          picked: Schema.Number,
          unchanged: Schema.Number,
          changed: Schema.Number,
          patchFiles: Schema.Number,
          heldBecause: Schema.NullOr(Schema.String),
        }),
      ),
    }),
  ),
  /** What stood between a hand-back and the attempt after it. */
  handedBack: Schema.NullOr(
    Schema.Struct({
      left: Schema.Number,
      workspaceKept: Schema.Boolean,
      sessionOpen: Schema.Boolean,
      attempts: Schema.Number,
    }),
  ),
  /** What was left of the workspace and session of an attempt that was cut off, and whether the next one took it up; null for any other run. */
  cut: Schema.NullOr(
    Schema.Struct({
      left: Schema.Number,
      ends: Schema.Number,
      workspaceKept: Schema.Boolean,
      uncommitted: Schema.Boolean,
      committed: Schema.Boolean,
      pickedUp: Schema.Boolean,
    }),
  ),
  /** How often the builder was looked at for an open permission. */
  looks: Schema.Number,
  /** How long ten of those looks took, from the fifth. */
  tenLooks: Schema.NullOr(Schema.Number),
  /** Warnings that its time was up, sent to any session. */
  warned: Schema.Number,
  /** What a retry found when it started its session, null for a run not tried again. */
  retried: Schema.NullOr(
    Schema.Struct({
      failedTransiently: Schema.Boolean,
      samePath: Schema.Boolean,
      uncommitted: Schema.Boolean,
      committed: Schema.Boolean,
      told: Schema.Boolean,
    }),
  ),
});

const decodeReply = Schema.decodeUnknownSync(Reply);

type Reply = typeof Reply.Type;

interface Seen {
  held: number;
  pushed: number;
  repaired: number;
  timedOut: number;
  outageBack: number;
  feedback: number;
  cleanRebases: number;
  resolvedRebases: number;
  vouchedRebases: number;
  handedBack: number;
  carried: number;
  retried: number;
  answered: number;
  unanswered: number;
  cutOff: number;
}

interface Snap {
  readonly openSessions: number;
  readonly heldOpen: number;
}

interface FakeSession {
  readonly id: SessionId;
  readonly role: Role;
  readonly directory: string;
  text: string;
  stuck: boolean;
  /** Working with no end until the model lets it finish: nothing waits on the clock. */
  parked: boolean;
  /** The run has waited on it while it's parked. */
  waited?: true;
  interrupted: boolean;
  ended: boolean;
  /** How often it's been told to end. */
  ends: number;
  /** OpenCode came back without it. */
  vanished: boolean;
  /** Set while it has a permission to ask for: how often it's been looked at, when, and what ends its turn. */
  asks?: {
    looks: number;
    readonly at: Array<number>;
    readonly failing: boolean;
    idle: () => void;
  };
}

interface App {
  readonly runtime: ReturnType<typeof newRuntime>;
  readonly root: string;
  readonly seed: string;
  readonly calls: { n: number };
  readonly sessions: Array<FakeSession>;
  readonly proposals: Array<string>;
  turn: number;
  commits: number;
  builderCommits: number;
  contract: Contract;
  agent: Agent;
  reviewer: Reviewer;
  rework: Rework;
  end: End;
  /** Sessions started next ask for a permission, or say they do and then can't be looked at. */
  asks: boolean | "fails";
  /** The next builder's run is interrupted as its session starts. */
  cutAtStart: boolean;
  warned: number;
  /** The prompt of the newest builder session. */
  prompted: string;
  /** Called as a builder session starts, with its directory. */
  starting: (directory: string) => void;
  reviewCount: number;
  feedback: number;
  up: boolean;
  recoverAfter: number | null;
  downProbes: number;
  stalled: boolean;
  outage: Outage;
  /** How many more of the builder's turns OpenCode drops under. */
  drops: number;
  /** A turn was dropped and no wait has answered since. */
  dropped: boolean;
  endedMidOutage: number;
  rebase: "none" | "clean" | "resolved";
  checks:
    | "none"
    | "pass"
    | "breaks"
    | "fail"
    | "fixed"
    | "rewrites"
    | "uncommitted"
    | "hang";
  /** The turn the worker is about to restart during. */
  stall: "review" | "fix" | "second" | "check" | undefined;
  moves: "clean" | "conflict" | undefined;
  asleep: boolean;
  woken: Array<string>;
  noticeable: boolean;
  /** What Upkeep tried to say in the Inbox, which is down. */
  said: Array<string>;
  /** The Daily summary's record: a row a commit, a later record filling gaps. */
  recorded: Map<
    string,
    { repo: string; branch: string; commit: string; visible: boolean }
  >;
  /** How often the request's check has run for this action. */
  checkRuns: number;
  checkFeedback: number;
  ran: Array<string>;
  from: "mise" | "settings" | "settings-cased" | undefined;
  /** New builder sessions are parked while this is set. */
  parking: boolean;
}

const block = (value: typeof Schema.Json.Type) =>
  `Here is my work.\n\n\`\`\`outcome\n${JSON.stringify(value)}\n\`\`\`\n`;

const question = {
  title: "Which way?",
  summary: "Two options",
  choices: [
    { id: "a", label: "A" },
    { id: "b", label: "B" },
  ],
  recommendation: "a",
};

const agentText = (contract: Contract, agent: Agent) => {
  const asked = agent === "question";
  const empty = agent === "nothing";

  switch (contract) {
    case "findings":
      return block({
        summary: "Looked",
        findings: empty
          ? []
          : [{ key: "stale:a", summary: "a is stale", repo: widgets }],
        ...(asked && { question }),
      });
    case "change":
      return block({
        summary: "Did it",
        result: asked ? "needs-you" : empty ? "nothing" : "changed",
        ...(asked && { question }),
      });
    case "answer":
      return block({ answer: "Yes" });
    case "report":
      return block({ title: "Weekly summary", markdown: "# Weekly" });
    case "wiki-proposals":
      return block({
        summary: "Checked",
        proposals: empty
          ? []
          : [
              {
                path: "repos/acme/widgets",
                kind: "fix",
                text: "Widgets builds with Bun.",
                why: "The lockfile says so",
              },
            ],
      });
  }
};

const reviewText = (passes: boolean) =>
  block(
    passes
      ? { summary: "Fine", verdict: "pass", findings: [] }
      : {
          summary: "One point",
          verdict: "changes",
          findings: [{ key: "p1", summary: "Handle the empty list" }],
        },
  );

const reworkedSummary = "Reworked it";

/** What the reviewer's reply is on its `count`th review: a "pass" with a question is the case that must never land. */
const reviewerSays = (reviewer: Reviewer, count: number) => {
  if (reviewer === "broken") return "I looked, but I forgot the block.";

  if (reviewer === "asks")
    return block({ summary: "Fine", verdict: "pass", findings: [], question });

  if (reviewer === "points-and-asks")
    return reviewText(false).replace(/\{.*\}/s, (json) =>
      JSON.stringify({ ...JSON.parse(json), question }),
    );

  return reviewText(
    reviewer === "pass" || (reviewer === "points-then-pass" && count > 1),
  );
};

const reworkedText = (rework: Rework) =>
  block({
    summary: reworkedSummary,
    result: rework === "ask" ? "needs-you" : "changed",
    ...(rework === "ask" && { question }),
  });

const commitIn = (app: App, directory: string) => {
  writeFileSync(
    `${directory}/agent-${app.commits++}.txt`,
    `change ${app.commits}\n`,
  );
  sh(directory, ["add", `agent-${app.commits - 1}.txt`]);

  // A change whose check is the repository's own has the task it comes from
  if (app.from === "mise") {
    writeFileSync(`${directory}/mise.toml`, '[tasks.check]\nrun = "true"\n');
    sh(directory, ["add", "mise.toml"]);
  }

  sh(directory, ["commit", "--quiet", "-m", "Agent change"]);
  app.builderCommits += 1;
};

const needsCommit = (app: App) =>
  app.contract === "change" &&
  (app.agent === "valid" || app.agent === "repaired");

/** The conflicting file a rebase act's branch and its parent both add, named for the act. */
const sharedOf = (turn: number) => `shared-${turn}.txt`;

/** The agent's rebase onto the parent's moved tip, and the resolution of its conflict when there is one. */
const rebaseIn = (app: App, directory: string) => {
  const stopped = tryGit(directory, [
    "rebase",
    "--quiet",
    "refs/remotes/origin/main",
  ]);

  if (stopped === 0) return;

  writeFileSync(`${directory}/${sharedOf(app.turn)}`, "parent\nown\n");
  sh(directory, ["add", "-A"]);
  sh(directory, ["-c", "core.editor=true", "rebase", "--continue"]);
};

const sessionIdOf = (value: string) => SessionId.make(value);

const Landed = Schema.Struct({
  oldTip: Schema.optionalKey(Schema.String),
  pushed: Schema.optionalKey(Schema.String),
});

const decodeLanded = Schema.decodeUnknownOption(Landed);

/** The tip before and after a landing, as its Log row's data keeps them, or null. */
const landedOf = (data: typeof Schema.Json.Type | undefined) => {
  const landed = decodeLanded(data);

  return {
    oldTip: Option.isSome(landed) ? (landed.value.oldTip ?? null) : null,
    pushedTip: Option.isSome(landed) ? (landed.value.pushed ?? null) : null,
  };
};

const newRuntime = (app: () => App, root: string) => {
  const opencode: OpenCodeInterface = {
    create: () => Effect.die("Sessions stands in for the start"),
    prompt: (id, text) =>
      Effect.sync(() => {
        const found = app().sessions.find((each) => each.id === id);

        if (found === undefined) return;

        const state = app();

        if (text === warning) state.warned += 1;

        if (text.startsWith("Your last message didn't end")) {
          if (state.agent === "repaired") {
            if (needsCommit(state)) commitIn(state, found.directory);

            found.text = agentText(state.contract, "valid");
          }
        } else if (text.startsWith("Nothing was pushed")) {
          state.checkFeedback += 1;

          // `ask` asks instead of fixing, `refuse` ends without a block
          if (state.rework === "ask") found.text = reworkedText("ask");
          else if (state.rework === "refuse") found.text = "I can't fix that.";
          else {
            commitIn(state, found.directory);
            found.text = reworkedText("fix");
          }
        } else if (text.startsWith("A reviewer raised")) {
          state.feedback += 1;

          if (state.rework === "fix" || state.rework === "half")
            commitIn(state, found.directory);

          if (state.rework === "half")
            writeFileSync(
              `${found.directory}/agent-${state.commits - 1}.txt`,
              "left uncommitted\n",
            );

          if (state.rework === "revert") {
            sh(found.directory, [
              "reset",
              "--hard",
              `HEAD~${state.builderCommits}`,
            ]);
            state.builderCommits = 0;
          }

          if (state.moves !== undefined) {
            const other = `${state.root}/other-${state.turn}`;

            const file =
              state.moves === "conflict"
                ? `agent-${state.commits - 1}.txt`
                : `other-${state.turn}.txt`;

            sh(state.root, [
              "clone",
              "--quiet",
              originOf(state.root, widgets),
              other,
            ]);
            writeFileSync(`${other}/${file}`, "someone else's\n");
            sh(other, ["add", file]);
            sh(other, ["commit", "--quiet", "-m", "Someone else"]);
            sh(other, ["push", "--quiet", "origin", "HEAD:main"]);
          }

          if (state.rework === "large") {
            for (const name of ["one", "two", "three"]) {
              writeFileSync(`${found.directory}/${name}.txt`, "fix\n");
              sh(found.directory, ["add", `${name}.txt`]);
            }

            sh(found.directory, ["commit", "--quiet", "-m", "Large fix"]);
          }

          if (state.rework === "amend") {
            sh(found.directory, [
              "commit",
              "--quiet",
              "--amend",
              "-m",
              "Amended",
            ]);
            commitIn(state, found.directory);
          }

          found.text =
            state.rework === "refuse"
              ? `Not fixed: the point is wrong, the list is never empty.\n${reworkedText("fix")}`
              : reworkedText(
                  state.rework === "large" || state.rework === "amend"
                    ? "fix"
                    : state.rework,
                );

          if (state.rework === "broken") found.text = "I'm done.";
        }
      }),
    wait: (id) =>
      Effect.suspend(() => {
        const state = app();
        const found = state.sessions.find((each) => each.id === id);

        // The turn the worker restarts during never ends for that attempt
        const builder = found?.role !== "reviewer";

        if (
          state.stall !== undefined &&
          {
            review: !builder,
            fix: builder && state.feedback > 0,
            second: !builder && state.feedback > 0,
            check: builder && state.checkFeedback > 0,
          }[state.stall]
        ) {
          state.stall = undefined;

          return Effect.never;
        }

        if (found?.parked === true) {
          found.waited = true;

          return Effect.never;
        }

        const asks = found?.asks;

        if (asks !== undefined) {
          app().stalled = true;

          return Effect.callback<void>((resume) => {
            asks.idle = () => {
              app().stalled = false;
              resume(Effect.void);
            };
          }).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                app().stalled = false;
              }),
            ),
          );
        }

        if (found?.vanished === true) {
          state.dropped = false;

          return Effect.fail(
            new OpenCodeProblem({ kind: "gone", message: `No session ${id}` }),
          );
        }

        if (
          state.drops > 0 &&
          found?.role !== "reviewer" &&
          (state.outage !== "reworking" || state.feedback > 0)
        ) {
          state.drops -= 1;
          state.dropped = true;
          state.downProbes = 0;
          state.up = state.outage === "blip";

          if (found !== undefined && state.outage === "gone")
            found.vanished = true;

          return Effect.fail(
            new OpenCodeProblem({
              kind: "unavailable",
              message: "Transport error",
            }),
          );
        }

        state.dropped = false;

        if (found?.stuck !== true) return Effect.void;

        app().stalled = true;

        return Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              app().stalled = false;
            }),
          ),
        );
      }),
    // Open for the first 100 looks, a minute apart; then 5 more of work. One
    // that fails says so for three, then only fails or hangs
    asking: (id) =>
      Effect.gen(function* () {
        const asks = app().sessions.find((each) => each.id === id)?.asks;

        if (asks === undefined) return false;

        asks.looks += 1;

        if (!asks.failing) {
          if (asks.looks === 105) asks.idle();

          return asks.looks <= 100;
        }

        asks.at.push(yield* Clock.currentTimeMillis);

        if (asks.looks <= 3) return true;

        // One nothing stops would go on for good
        if (asks.looks === 200) asks.idle();

        if (asks.looks % 2 === 0) return yield* Effect.never;

        return yield* new OpenCodeProblem({
          kind: "unavailable",
          message: "Transport error",
        });
      }),
    lastAssistantText: (id) =>
      Effect.sync(
        () => app().sessions.find((each) => each.id === id)?.text ?? "",
      ),
    lastTurn: () => Effect.succeed({}),
    interrupt: (id) =>
      Effect.sync(() => {
        const found = app().sessions.find((each) => each.id === id);

        if (found !== undefined) {
          found.stuck = false;
          found.interrupted = true;
        }
      }),
    archive: (id) =>
      Effect.sync(() => {
        const found = app().sessions.find((each) => each.id === id);

        if (found?.interrupted === true) found.ended = true;
      }),
    available: () => Effect.succeed(true),
  };

  const nope = () => Effect.die("not used by AgentRun");

  const sessions: SessionsInterface = {
    start: (spec) =>
      Effect.gen(function* () {
        const state = app();

        if (!state.up) return yield* new NoRunner({});

        const id = sessionIdOf(`ses_${state.sessions.length + 1}`);

        const created: FakeSession = {
          id,
          role: spec.role,
          directory: spec.directory ?? "/tmp",
          text: "",
          stuck: false,
          parked: false,
          interrupted: false,
          ended: false,
          ends: 0,
          vanished: false,
        };

        if (spec.role !== "reviewer") {
          state.prompted = spec.prompt;
          state.starting(created.directory);

          if (state.asks !== false)
            created.asks = {
              looks: 0,
              at: [],
              failing: state.asks === "fails",
              idle: () => {},
            };
        }

        if (spec.role === "reviewer") {
          state.reviewCount += 1;

          created.text = reviewerSays(state.reviewer, state.reviewCount);
        } else if (state.parking) {
          created.parked = true;
          created.text = "Working on it";
        } else if (state.agent === "stuck") {
          created.stuck = true;
          created.text = "Working on it";
        } else if (state.agent === "broken" || state.agent === "repaired") {
          created.text = "I did the work, but I forgot the block.";
        } else {
          if (state.rebase !== "none") rebaseIn(state, created.directory);
          else if (needsCommit(state)) commitIn(state, created.directory);

          if (state.checks === "uncommitted" && needsCommit(state))
            writeFileSync(
              `${created.directory}/agent-${state.commits - 1}.txt`,
              "left uncommitted\n",
            );

          created.text = agentText(state.contract, state.agent);

          if (state.noticeable)
            created.text = created.text.replace(/\{.*\}/s, (json) =>
              JSON.stringify({
                ...JSON.parse(json),
                noticeable: "The list now sorts by name",
              }),
            );
        }

        state.sessions.push(created);

        // The start can't be cut off, so this lands as soon as it has returned
        if (spec.role !== "reviewer" && state.cutAtStart) {
          state.cutAtStart = false;

          yield* Effect.withFiber((fiber) =>
            Effect.sync(() => fiber.interruptUnsafe()),
          );
        }

        return {
          id,
          title: spec.title,
          role: spec.role,
          owner: { coordinator: CoordinatorId.make("general") },
          why: spec.why,
          profile: Profile.make("github-copilot/claude-sonnet-5.5"),
          machine: Fixtures.machineId("worker-a"),
          runner: "headless",
          directory: created.directory,
          state: "running",
          startedAt: DateTime.makeUnsafe(0),
        } satisfies Session;
      }),
    end: ({ session }) =>
      Effect.suspend(() => {
        if (app().end === "refused")
          return Effect.fail(new SessionNotFound({ session }));

        if (app().end === "drops")
          return Effect.die(new Error("The server couldn't be reached"));

        const state = app();
        const found = state.sessions.find((each) => each.id === session);

        if (found === undefined) return Effect.succeed(undefined);

        if (state.dropped && found.role !== "reviewer" && !found.vanished)
          state.endedMidOutage += 1;

        found.ended = true;
        found.ends += 1;

        return Effect.succeed(undefined);
      }),
    wake: ({ message }) => Effect.sync(() => void app().woken.push(message)),
    interrupt: nope,
    rename: nope,
    focus: nope,
    models: nope,
    setModel: nope,
    get: nope,
    list: nope,
    ownerOf: nope,
    subagentModels: nope,
    link: nope,
    compact: nope,
    fresh: nope,
    observe: nope,
    failed: nope,
    scriptStuck: nope,
    nudgeFailed: nope,
    leftOvers: () => Effect.die("not used by AgentRun"),
    stopLeft: () => Effect.die("not used by AgentRun"),
    recordMedia: nope,
    transcript: nope,
    follow: () => Stream.die("not used by AgentRun"),
    message: () => Effect.die("not used by AgentRun"),
    say: nope,
    catalog: nope,
    command: nope,
    search: nope,
    changes: () => Stream.die("not used by AgentRun"),
  };

  const wiki: WikiInterface = {
    propose: (input) =>
      Effect.sync(() => {
        const key = input.key ?? `${input.path}#${input.heading ?? ""}`;

        if (!app().proposals.includes(key)) app().proposals.push(key);

        return {
          id: key,
          path: input.path,
          kind: input.kind,
          text: input.text,
          why: input.why,
          by: input.by,
          state: "queued",
          at: DateTime.makeUnsafe(0),
        } satisfies Proposal;
      }),
    index: nope,
    page: nope,
    saveState: nope,
    search: nope,
    brief: nope,
    proposals: nope,
    land: nope,
    reject: nope,
    approve: nope,
    rely: nope,
    notices: nope,
    stamp: nope,
    reindex: nope,
  };

  const probes = {
    github: () => Effect.succeed(true),
    opencode: Effect.sync(() => {
      const state = app();

      if (state.up) {
        state.stalled = false;

        return true;
      }

      state.downProbes += 1;

      if (
        state.recoverAfter !== null &&
        state.downProbes >= state.recoverAfter
      ) {
        state.up = true;
        state.stalled = false;

        return true;
      }

      state.stalled = true;

      return false;
    }),
  };

  const standIns = Layer.mergeAll(
    // Only a request that names a thread says anything in the Inbox
    Layer.mock(Inbox, {
      send: (input) =>
        Effect.suspend(() => {
          app().said.push(
            `${"subject" in input ? input.subject : ""}\n${input.body}`,
          );

          return Effect.fail(
            new InboxUnreachable({ message: "The Inbox is down" }),
          );
        }),
    }),
    Layer.mock(Summary)({
      record: ({ repo, branch, commit, visible }) =>
        Effect.sync(() => {
          const marked = app().recorded.get(commit)?.visible === true;

          app().recorded.set(commit, {
            repo,
            branch,
            commit,
            visible: marked || visible === true,
          });
        }),
    }),
    Layer.succeed(OpenCodeAccess, opencode),
    Layer.succeed(Sessions, sessions),
    Layer.succeed(Wiki, wiki),
    Layer.succeed(
      CheckRunner,
      CheckRunner.of({
        run: ({ worktree, command }) =>
          Effect.suspend(() => {
            if (app().checks !== "hang") return ran(worktree, command);

            app().ran.push(command);
            app().stalled = true;

            return Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  app().stalled = false;
                }),
              ),
            );
          }),
      }),
    ),
  );

  const ran = (worktree: { readonly path: string }, command: string) =>
    Effect.sync(() => {
      app().ran.push(command);

      if (app().checks === "rewrites")
        writeFileSync(`${worktree.path}/README.md`, "rewritten by the check\n");

      return {
        passed:
          app().checks === "pass" ||
          app().checks === "uncommitted" ||
          (app().checks === "breaks" && app().checkRuns++ === 0) ||
          ((app().checks === "fixed" || app().checks === "rewrites") &&
            app().checkRuns++ > 0),
        skipped: false,
        summary: "the model's check",
      };
    });

  // The general coordinator, with a session to wake unless the act takes it
  const coordinators = Layer.effect(
    Coordinators,
    Effect.map(Coordinators, (real) => ({
      ...real,
      get: (input: Parameters<typeof real.get>[0]) =>
        real.get(input).pipe(
          Effect.map((each) =>
            app().asleep
              ? each
              : Object.assign({}, each, {
                  session: SessionId.make("ses_coordinator"),
                }),
          ),
        ),
    })),
  );

  // Upkeep's settings on this machine: the `deps` step's checks for widgets,
  // where an action has some
  const config = Layer.succeed(
    WorkerConfig,
    WorkerConfig.of({
      path: "worker.json",
      token: Option.none(),
      selfUpdate: Option.none(),
      tools: Option.none(),
      steps: [],
      section: (_key, schema) =>
        Effect.orDie(
          Effect.suspend(() =>
            Schema.decodeUnknownEffect(schema)(
              app().from === "settings" || app().from === "settings-cased"
                ? {
                    checks: {
                      [app().from === "settings" ? widgets : "Acme/Widgets"]: [
                        "settings check",
                      ],
                    },
                  }
                : {},
            ),
          ),
        ),
    }),
  );

  const dependencies = Layer.mergeAll(
    standIns,
    config,
    coordinatorsLayer,
    infraLayer,
    runLogLayer,
    BunServices.layer,
  );

  return ManagedRuntime.make(
    agentRunLayer.pipe(
      Layer.provide(coordinators),
      Layer.provideMerge(outagesLayer(probes)),
      Layer.provideMerge(Recorded.layer),
      Layer.provideMerge(dependencies),
      Layer.provideMerge(checkoutsLayer(root)),
    ),
  );
};

/** Runs the effect while advancing the test clock a minute at a time whenever something waits on it. */
const drive = async <A, E>(
  app: App,
  effect: Effect.Effect<
    A,
    E,
    ManagedRuntime.ManagedRuntime.Services<App["runtime"]>
  >,
) => {
  const finished = app.runtime.runPromiseExit(effect);
  let done = false;

  void finished.then(() => {
    done = true;
  });

  while (!done) {
    if (app.stalled || app.dropped)
      await app.runtime.runPromise(TestClock.adjust("1 minute"));
    else await Bun.sleep(1);
  }

  return finished;
};

const searchPath = process.env["PATH"] ?? "";

export const agentHost = host<App, Act, Reply, Snap>({
  open: (ctx) => {
    const root = tempRoot();

    seedOrigin(root, widgets);
    seedOrigin(root, gadgets);
    // A stand-in `mise`, so setting up a change that has a mise config installs
    // nothing and doesn't wait on the real one
    mkdirSync(`${root}/bin`, { recursive: true });
    writeFileSync(`${root}/bin/mise`, "#!/bin/sh\n", { mode: 0o755 });
    Object.assign(process.env, {
      XDG_CACHE_HOME: `${root}/cache`,
      PATH: `${root}/bin:${searchPath}`,
    });

    let current: App | undefined;

    const get = () => {
      if (current === undefined) throw new Error("The app isn't open yet");

      return current;
    };

    const app: App = {
      runtime: newRuntime(get, root),
      root,
      seed: ctx.seed.toString(),
      calls: { n: 0 },
      sessions: [],
      proposals: [],
      turn: 0,
      commits: 0,
      builderCommits: 0,
      contract: "findings",
      agent: "valid",
      reviewer: "pass",
      rework: "fix",
      end: "works",
      reviewCount: 0,
      feedback: 0,
      up: true,
      recoverAfter: null,
      downProbes: 0,
      stalled: false,
      outage: "none",
      drops: 0,
      dropped: false,
      endedMidOutage: 0,
      rebase: "none",
      checks: "none",
      stall: undefined,
      moves: undefined,
      asleep: false,
      woken: [],
      noticeable: false,
      said: [],
      recorded: new Map(),
      checkRuns: 0,
      checkFeedback: 0,
      ran: [],
      from: undefined,
      parking: false,
      cutAtStart: false,
      asks: false,
      warned: 0,
      prompted: "",
      starting: () => {},
    };

    current = app;

    return app;
  },
  act: async (app, a): Promise<Reply> => {
    app.turn += 1;
    app.rebase = a.rebase ?? "none";
    app.checks = a.checks ?? "none";
    app.checkRuns = 0;
    app.stall = a.restart;
    app.moves = a.moves;
    app.asleep = a.asleep === true;
    app.woken = [];
    app.noticeable = a.noticeable === true;
    app.said = [];
    app.recorded = new Map();
    app.checkFeedback = 0;
    app.ran = [];
    app.from = a.from;
    app.contract = a.contract;
    app.agent = a.agent;
    app.reviewer = a.reviewer;
    app.rework = a.rework;
    app.end = a.end;
    app.builderCommits = 0;
    app.reviewCount = 0;
    app.feedback = 0;
    app.up = a.outage !== "short" && a.outage !== "never";
    app.recoverAfter = a.outage === "never" || a.outage === "lost" ? null : 2;
    app.downProbes = 0;
    app.stalled = false;
    app.outage = a.outage;
    app.drops =
      a.outage === "twice"
        ? 2
        : carriedThrough.includes(a.outage) ||
            a.outage === "lost" ||
            a.outage === "gone"
          ? 1
          : 0;
    app.dropped = false;
    app.endedMidOutage = 0;
    app.parking = false;
    app.cutAtStart = false;
    app.asks = a.asks ?? false;
    app.warned = 0;
    app.prompted = "";
    app.starting = () => {};

    const run = `run_${app.turn}`;
    const branch = `follow-${app.turn}`;
    const shared = sharedOf(app.turn);

    // A branch of two own commits (and, to conflict, one that adds what its parent then adds), over a parent that moves on by two
    if (a.rebase !== undefined) {
      const own = (file: string, text: string, message: string) =>
        outsidePush(app.root, a.repo, branch, file, text, message);

      // A repository with a check has the task in its first commit; the stand-in runner answers for it
      if (a.checks === undefined) own("own-1.txt", "1\n", "Own one");
      else own("mise.toml", '[tasks.check]\nrun = "true"\n', "Own one");
      own("own-2.txt", "2\n", "Own two");

      if (a.rebase === "resolved") own(shared, "own\n", "Own shared");

      outsidePush(
        app.root,
        a.repo,
        "main",
        `parent-${app.turn}.txt`,
        "p\n",
        "Parent one",
        "main",
      );
      outsidePush(
        app.root,
        a.repo,
        "main",
        a.rebase === "resolved" ? shared : `parent-${app.turn}-2.txt`,
        a.rebase === "resolved" ? "parent\n" : "p2\n",
        "Parent two",
        "main",
      );
    }

    const followBefore = tipOn(app.root, a.repo, branch);
    const firstSession = app.sessions.length;
    const proposals = app.proposals.length;
    const tipBefore = tipOn(app.root, a.repo, "main");
    const change = a.contract === "change";

    await app.runtime.runPromise(
      Effect.gen(function* () {
        const infra = yield* Infra;
        const current = yield* infra.settings();

        yield* infra.setSettings(
          Object.assign({}, current, { pushFirst: [repoSlug(widgets)] }),
        );
      }),
    );

    const heldBefore = await app.runtime.runPromise(
      Effect.flatMap(Held, (held) =>
        held.list({ states: ["open"], area: "all" }),
      ),
    );

    const current = Fixtures.makeCurrent(
      Fixtures.claimedRun({ id: run, leaseUntil: 0, hold: a.hold }),
      "agent",
    );

    const execution = Effect.gen(function* () {
      const agentRun = yield* AgentRun;

      return yield* Effect.scoped(
        agentRun.run({
          key: `${run}:0:${change ? a.repo : ""}@`,
          subject: `model:${run}`,
          role: change ? "builder" : "researcher",
          prompt: "Do the work",
          output: a.contract,
          title: `Work ${app.turn}`,
          why: "The model",
          ...(change && { repo: repoSlug(a.repo) }),
          findings: [],
          workspace: change ? "checkout" : "scratch",
          edits: change,
          // Its thread's Inbox is down, which must not fail the push
          ...(a.rebase === undefined &&
            a.checks !== undefined && {
              thread: `${a.repo}: security alerts`,
              ...(a.from === undefined && { checks: ["model check"] }),
            }),
          ...(a.rebase !== undefined && {
            ref: branch,
            onto: "main",
            force: true,
          }),
        }),
      );
    }).pipe(
      Effect.provideService(CurrentRun, current),
      Random.withSeed(`${app.seed}:${app.calls.n++}`),
    );

    // The first attempt is handed back mid-turn, and the run below picks it up
    if (a.restart !== undefined) {
      const first = app.runtime.runFork(
        execution.pipe(
          Effect.provideService(HandBack, {
            requested: Effect.succeed(true),
            leaseLost: Effect.succeed(false),
            leftWork: Effect.void,
          }),
        ),
      );

      while (app.stall !== undefined) await Bun.sleep(1);

      await app.runtime.runPromise(Fiber.interrupt(first));

      if (a.gone === true)
        for (const each of app.sessions)
          if (each.role !== "reviewer") each.vanished = true;
    }

    let handedBack: Reply["handedBack"] = null;
    /** How often an attempt that was cut off said it left work here. */
    let left = 0;

    if (a.handBack === true) {
      // The first attempt is cut off for a hand-back while its builder works,
      // as a draining worker does it; nothing here ends the builder's session
      let requested = a.atStart === true;

      app.parking = true;
      app.cutAtStart = a.atStart === true;

      const first = app.runtime.runFork(
        execution.pipe(
          Effect.provideService(HandBack, {
            requested: Effect.sync(() => requested),
            leaseLost: Effect.succeed(false),
            leftWork: Effect.sync(() => {
              left += 1;
            }),
          }),
        ),
      );

      if (a.atStart === true) await app.runtime.runPromise(Fiber.await(first));
      else {
        while (!app.sessions.slice(firstSession).some((each) => each.parked))
          await Bun.sleep(1);

        // The permission is open for an hour before the worker drains
        const asked = app.sessions.slice(firstSession)[0]?.asks;

        while (asked !== undefined && asked.looks < 60) {
          await app.runtime.runPromise(TestClock.adjust("1 minute"));
          await Bun.sleep(1);
        }

        requested = true;
        await app.runtime.runPromise(Fiber.interrupt(first));
      }

      const parked = app.sessions
        .slice(firstSession)
        .find((each) => each.parked);

      handedBack = {
        left,
        workspaceKept: parked !== undefined && existsSync(parked.directory),
        sessionOpen: parked !== undefined && !parked.ended,
        attempts: 1,
      };

      // The agent finishes while the worker is away
      app.parking = false;

      if (parked !== undefined) {
        parked.parked = false;

        if (needsCommit(app)) commitIn(app, parked.directory);

        parked.text = agentText(app.contract, app.agent);
      }
    }

    let cut: Reply["cut"] = null;

    if (a.cut !== undefined) {
      // The first attempt is cut off while its builder is part way through: a
      // commit made, a file not yet committed
      let where = "";
      let commit = "";

      const work = (directory: string) => {
        where = directory;
        commitIn(app, where);
        commit = `agent-${app.commits - 1}.txt`;
        writeFileSync(`${where}/half-done.txt`, "half done\n");
      };

      app.parking = true;

      if (a.atStart === true) {
        app.cutAtStart = true;
        app.starting = (directory) => {
          app.starting = () => {};

          work(directory);
        };
      }

      const first = app.runtime.runFork(
        execution.pipe(
          Effect.provideService(HandBack, {
            requested: Effect.succeed(false),
            leaseLost: Effect.succeed(a.cut === "lost"),
            leftWork: Effect.sync(() => {
              left += 1;
            }),
          }),
        ),
      );

      if (a.atStart === true) await app.runtime.runPromise(Fiber.await(first));
      else {
        while (!app.sessions.slice(firstSession).some((each) => each.waited))
          await Bun.sleep(1);

        work(app.sessions[firstSession]?.directory ?? "");
        await app.runtime.runPromise(Fiber.interrupt(first));
      }

      const parked = app.sessions
        .slice(firstSession)
        .find((each) => each.parked);

      const kept = existsSync(where);

      cut = {
        left,
        ends: parked?.ends ?? 0,
        workspaceKept: kept,
        uncommitted: existsSync(`${where}/half-done.txt`),
        committed:
          kept && tryGit(where, ["cat-file", "-e", `HEAD:${commit}`]) === 0,
        pickedUp: false,
      };

      app.parking = false;

      if (parked !== undefined) parked.parked = false;

      app.starting = (directory) => {
        app.starting = () => {};

        if (cut !== null)
          cut = {
            ...cut,
            pickedUp:
              directory === where &&
              app.prompted.includes("An earlier session worked here"),
          };
      };
    }

    let exit = await drive(app, execution);

    if (handedBack !== null) handedBack = { ...handedBack, attempts: 2 };

    let retried: Reply["retried"] = null;

    if (a.retry === true) {
      const failedTransiently =
        Exit.isFailure(exit) &&
        Option.getOrUndefined(Exit.findErrorOption(exit))?.transient === true;

      const left = app.sessions[firstSession]?.directory ?? "";
      const commit = `agent-${app.commits - 1}.txt`;

      writeFileSync(`${left}/half-done.txt`, "half done\n");
      app.up = true;
      app.outage = "none";
      app.drops = 0;
      app.dropped = false;
      app.stalled = false;
      app.starting = (directory) => {
        app.starting = () => {};

        retried = {
          failedTransiently,
          samePath: directory === left,
          uncommitted: existsSync(`${directory}/half-done.txt`),
          committed:
            !change ||
            tryGit(directory, ["cat-file", "-e", `HEAD:${commit}`]) === 0,
          told: app.prompted.includes("An earlier session worked here"),
        };
      };

      exit = await drive(app, execution);
    }

    const mine = app.sessions.slice(firstSession);
    const builders = mine.filter((each) => each.role !== "reviewer");
    const reviewers = mine.filter((each) => each.role === "reviewer");
    const directory = builders[0]?.directory;
    const asked = builders[0]?.asks;

    const heldAfter = await app.runtime.runPromise(
      Effect.flatMap(Held, (held) =>
        held.list({ states: ["open"], area: "all" }),
      ),
    );

    const fresh = heldAfter.filter(
      (each) => !heldBefore.some((old) => old.id === each.id),
    );

    const followed =
      a.rebase === undefined
        ? null
        : await app.runtime.runPromise(
            Effect.gen(function* () {
              const held = yield* Held;
              const log = yield* Log;

              const detail =
                fresh[0] === undefined
                  ? null
                  : yield* held.detail({ held: fresh[0].id });

              const entries = yield* log.read({
                run: RunId.make(run),
                notableOnly: true,
                limit: 20,
              });

              const rows = entries.entries.filter((each) =>
                each.text.includes("was rebased onto"),
              );

              return {
                before: followBefore ?? "",
                after: tipOn(app.root, a.repo, branch) ?? "",
                messages: messagesOn(app.root, a.repo, branch),
                onParent:
                  tryGit(originOf(app.root, a.repo), [
                    "merge-base",
                    "--is-ancestor",
                    "refs/heads/main",
                    `refs/heads/${branch}`,
                  ]) === 0,
                notable: rows.length,
                reviewed: rows.some((each) =>
                  each.text.includes("after a review"),
                ),
                ...landedOf(rows[0]?.data),
                held:
                  detail?.rebase === undefined
                    ? null
                    : {
                        picked: detail.rebase.picked.length,
                        unchanged: detail.rebase.unchanged,
                        changed: detail.rebase.changed.length,
                        patchFiles: (detail.patch.match(/^diff --git /gm) ?? [])
                          .length,
                        heldBecause: detail.heldBecause ?? null,
                      },
              };
            }),
          );

    const opened = fresh[0];

    const heldChange =
      opened === undefined
        ? null
        : await app.runtime.runPromise(
            Effect.flatMap(Held, (held) => held.detail({ held: opened.id })),
          );

    const base = {
      op: "run" as const,
      followed,
      heldRebased:
        heldChange?.worktree === undefined ? null : String(heldChange.rebased),
      builders: builders.length,
      reviewers: reviewers.length,
      builderEnded: builders.filter((each) => each.ended).length,
      reviewerEnded: reviewers.filter((each) => each.ended).length,
      workspaceExists: directory === undefined ? null : existsSync(directory),
      tipMoved: tipOn(app.root, a.repo, "main") !== tipBefore,
      woken: app.woken,
      said: app.said,
      recorded: [...app.recorded.values()],
      added: sh(originOf(app.root, a.repo), [
        "log",
        "--format=%s",
        `${tipBefore}..main`,
      ])
        .split("\n")
        .filter((line) => line !== ""),
      pushes: Exit.isSuccess(exit)
        ? exit.value.outcome.outputs
            .filter(Output.guards.Push)
            .map((p) => p.sha)
        : [],
      summary: Exit.isSuccess(exit) ? exit.value.outcome.summary : "",
      proposals: app.proposals.length - proposals,
      heldOpened: heldAfter.length - heldBefore.length,
      heldSummaries: heldAfter
        .filter((each) => !heldBefore.some((old) => old.id === each.id))
        .map((each) => each.summary),
      recommended: opened?.recommendation ?? null,
      validateCmd: heldChange?.validateCmd ?? null,
      heldWithSubject: heldAfter.filter(
        (each) =>
          !heldBefore.some((old) => old.id === each.id) &&
          each.about.subject === `model:${run}`,
      ).length,
      feedback: app.feedback,
      checkFeedback: app.checkFeedback,
      ran: app.ran,
      endedMidOutage: app.endedMidOutage,
      handedBack,
      warned: app.warned,
      retried,
      cut,
      looks: asked?.looks ?? 0,
      tenLooks:
        asked?.at[14] === undefined || asked.at[4] === undefined
          ? null
          : asked.at[14] - asked.at[4],
    };

    if (Exit.isSuccess(exit))
      return {
        ...base,
        result: "ok",
        outcome: exit.value.outcome.outcome,
        failure: null,
        outputs: exit.value.outcome.outputs.map((each) => each._tag),
        reportId:
          exit.value.outcome.outputs.find(Output.guards.Report)?.id ?? null,
        reworkedText: exit.value.text.includes(reworkedSummary),
      };

    const failure = Option.getOrUndefined(Exit.findErrorOption(exit));

    if (failure === undefined) throw new Error("AgentRun died");

    return {
      ...base,
      result: "failed",
      outcome: "failed",
      failure: { transient: failure.transient, message: failure.message },
      outputs: [],
      reportId: null,
      reworkedText: false,
    };
  },
  observe: async (app): Promise<Snap> => {
    const held = await app.runtime.runPromise(
      Effect.flatMap(Held, (service) =>
        service.list({ states: ["open"], area: "all" }),
      ),
    );

    return {
      openSessions: app.sessions.filter((each) => !each.ended).length,
      heldOpen: held.length,
    };
  },
  close: async (app) => {
    await app.runtime.dispose();
    removeRoot(app.root);
  },
});

const agents: ReadonlyArray<Agent> = [
  "valid",
  "broken",
  "repaired",
  "question",
  "stuck",
  "nothing",
];

const reviewers: ReadonlyArray<Reviewer> = [
  "pass",
  "points",
  "points-then-pass",
  "asks",
];

const reworks: ReadonlyArray<Rework> = ["fix", "revert", "ask"];

const plain = (contract: Contract, agent: Agent, hold: boolean): RunAct => ({
  op: "run",
  contract,
  agent,
  reviewer: "pass",
  rework: "fix",
  end: "works",
  repo: widgets,
  hold,
  outage: "none",
});

const runs: ReadonlyArray<RunAct> = [
  ...(["findings", "answer", "report", "wiki-proposals"] as const).flatMap(
    (contract) =>
      agents.flatMap((agent) => [
        plain(contract, agent, false),
        plain(contract, agent, true),
      ]),
  ),
  ...agents.flatMap((agent) =>
    reviewers.flatMap((reviewer) =>
      (reviewer === "pass" ? (["fix"] as const) : reworks).flatMap((rework) =>
        ([widgets, gadgets] as const).flatMap((repo) =>
          [false, true].map((hold): RunAct => ({
            op: "run",
            contract: "change",
            agent,
            reviewer,
            rework,
            end: "works",
            repo,
            hold,
            outage: "none",
          })),
        ),
      ),
    ),
  ),
  ...(["findings", "change"] as const).flatMap((contract) =>
    (["short", "never"] as const).map((outage): RunAct => ({
      ...plain(contract, "valid", false),
      outage,
    })),
  ),
  ...(["findings", "answer", "report"] as const).flatMap((contract) =>
    (["valid", "broken", "stuck"] as const).flatMap((agent) =>
      (["refused", "drops"] as const).map((end): RunAct => ({
        ...plain(contract, agent, false),
        end,
      })),
    ),
  ),
  ...(["valid", "broken"] as const).flatMap((agent) =>
    (["refused", "drops"] as const).map((end): RunAct => ({
      ...plain("change", agent, false),
      end,
    })),
  ),
  ...(["mid", "blip", "twice"] as const).flatMap((outage) =>
    (["findings", "change"] as const).map((contract): RunAct => ({
      ...plain(contract, "valid", false),
      outage,
    })),
  ),
  {
    ...plain("change", "valid", false),
    repo: gadgets,
    reviewer: "points-then-pass",
    outage: "reworking",
  },
  ...(["lost", "gone"] as const).map((outage): RunAct => ({
    ...plain("findings", "valid", false),
    outage,
  })),
  // widgets is push-first: a rebase that isn't clean is still held there, never pushed
  ...([gadgets, widgets] as const).flatMap((repo) => [
    ...(["clean", "resolved"] as const).map((rebase): RunAct => ({
      ...plain("change", "valid", false),
      repo,
      rebase,
    })),
    // A resolved rebase lands only when the review has no points and the repository's check passes
    ...(["pass", "fail"] as const).flatMap((checks) =>
      (["pass", "points", "broken", "asks"] as const).map(
        (reviewer): RunAct => ({
          ...plain("change", "valid", false),
          repo,
          rebase: "resolved",
          checks,
          reviewer,
        }),
      ),
    ),
  ]),
  // A push-first change with checks of its own, and a thread to say it landed in
  ...([widgets, gadgets] as const).flatMap((repo) =>
    (["pass", "fail", "uncommitted"] as const).map((checks): RunAct => ({
      ...plain("change", "valid", false),
      repo,
      checks,
    })),
  ),
  // The same with no check named: the repository's own runs
  ...(["mise", "settings"] as const).flatMap((from) =>
    (["pass", "fail", "fixed"] as const).map((checks): RunAct => ({
      ...plain("change", "valid", false),
      from,
      checks,
    })),
  ),
  // Push-first, its check failing as first built and passing once sent back,
  // and one that also leaves a tracked file changed each time
  ...(["fixed", "rewrites"] as const).map((checks): RunAct => ({
    ...plain("change", "valid", false),
    reviewer: "points-then-pass",
    checks,
  })),
  // A rework that leaves an edit uncommitted, on a change and on a resolved
  // rebase whose check passes
  {
    ...plain("change", "valid", false),
    repo: gadgets,
    reviewer: "points-then-pass",
    rework: "half",
  },
  ...(
    [
      ["pass", "half"],
      ["rewrites", "fix"],
    ] as const
  ).map(([checks, rework]): RunAct => ({
    ...plain("change", "valid", false),
    repo: gadgets,
    rebase: "resolved",
    reviewer: "points-then-pass",
    checks,
    rework,
  })),
  ...([false, true] as const).flatMap((hold) => [
    { ...plain("findings", "valid", hold), handBack: true as const },
    ...([widgets, gadgets] as const).map((repo): RunAct => ({
      ...plain("change", "valid", hold),
      repo,
      handBack: true,
    })),
  ]),
  ...(["findings", "change"] as const).flatMap((contract): Array<RunAct> => [
    { ...plain(contract, "valid", false), outage: "lost", retry: true },
    { ...plain(contract, "valid", false), asks: true },
  ]),
  {
    ...plain("change", "valid", false),
    repo: gadgets,
    outage: "lost",
    retry: true,
  },
  { ...plain("findings", "valid", false), handBack: true, asks: true },
  { ...plain("findings", "valid", false), asks: "fails" },
  ...(["lost", "cancel"] as const).flatMap((cut): Array<RunAct> => [
    { ...plain("change", "valid", false), cut },
    { ...plain("change", "valid", false), cut, atStart: true },
  ]),
  { ...plain("change", "valid", false), handBack: true, atStart: true },
];

export default test<Act, Seen, { agent: typeof agentHost }>({
  id: "agent-run",
  maxSteps: 6,
  hosts: { agent: agentHost },
  state: () => ({
    held: 0,
    pushed: 0,
    repaired: 0,
    timedOut: 0,
    outageBack: 0,
    feedback: 0,
    cleanRebases: 0,
    resolvedRebases: 0,
    vouchedRebases: 0,
    handedBack: 0,
    carried: 0,
    retried: 0,
    answered: 0,
    unanswered: 0,
    cutOff: 0,
  }),
  choices(): Array<Choice<Act>> {
    return runs.map((each) => choice<Act>(each));
  },
  act(w, a) {
    w.hosts.agent.send(a);
  },
  reply(w, sent, rawReply) {
    const reply = decodeReply(rawReply);
    const a = sent.action;
    const change = a.contract === "change";

    // A change still failing its checks once sent back, or leaving an edit
    // uncommitted, isn't pushed, even where changes push first
    const failingChecks =
      a.rebase === undefined &&
      (a.checks === "fail" || a.checks === "uncommitted");

    const sentForCheck =
      change &&
      a.repo === widgets &&
      !a.hold &&
      a.rebase === undefined &&
      (a.checks === "fail" || a.checks === "fixed" || a.checks === "rewrites");

    const policy =
      change && a.repo === widgets && !a.hold && !failingChecks
        ? "push-first"
        : "review-first";

    assert(
      reply.builders <=
        (a.outage === "gone" || a.retry === true || a.cut !== undefined
          ? 2
          : 1),
      "one-session-per-step-key",
      String(reply.builders),
    );
    expect(
      reply.endedMidOutage,
      "a-session-that-may-still-run-is-left-alone",
    ).toEqual(a.outage === "lost" ? 1 : 0);

    if (carriedThrough.includes(a.outage)) {
      expect(reply.failure, "a-run-carries-on-through-a-dropout").toEqual(null);
      expect(reply.builders, "on-the-session-it-had").toEqual(1);
      w.state.carried += 1;
    }

    if (a.outage === "lost" && a.retry !== true) {
      assert(reply.failure !== null, "a-session-lost-for-good-fails", "ok");
      expect(reply.failure?.transient, "and-is-transient").toEqual(true);
    }

    if (a.retry === true) {
      expect(reply.retried, "a-retry-finds-what-the-last-attempt-did").toEqual({
        failedTransiently: true,
        samePath: true,
        uncommitted: true,
        committed: true,
        told: true,
      });
      expect(reply.failure, "and-carries-it-on").toEqual(null);
      w.state.retried += 1;
    }

    if (a.asks === true) {
      expect(reply.failure, "an-asking-agent-is-never-out-of-time").toEqual(
        null,
      );
      expect(reply.warned, "nor-told-its-time-is-up").toEqual(0);
      expect(reply.builders, "on-the-one-session").toEqual(1);
      w.state.answered += 1;
    }

    if (a.asks === "fails") {
      // Three minutes it said yes to and one that carries the last of them
      expect(
        reply.looks,
        "a-look-that-only-fails-still-runs-out-of-time",
      ).toEqual(4 + defaultMinutes.researcher + graceMinutes);
      assert(
        reply.failure?.message.startsWith("Timed out after") === true,
        "and-says-so",
        reply.failure?.message ?? "",
      );
      expect(reply.warned, "and-was-warned-first").toEqual(1);
      expect(reply.tenLooks, "and-slow-looks-don't-stretch-the-box").toEqual(
        600_000,
      );
      w.state.unanswered += 1;
    }

    if (a.cut !== undefined) {
      const keeps = a.cut === "lost";

      expect(reply.cut, `a-${a.cut}-run-keeps-what-it-should`).toEqual({
        left: 0,
        ends: 1,
        workspaceKept: keeps,
        uncommitted: keeps,
        committed: keeps,
        pickedUp: keeps,
      });
      expect(reply.failure, "and-the-next-attempt-succeeds").toEqual(null);
      w.state.cutOff += 1;
    }

    if (a.outage === "gone") {
      expect(reply.failure, "a-vanished-session-is-replaced").toEqual(null);
      expect(reply.builders, "by-one-new-session").toEqual(2);
      expect(reply.builderEnded, "after-the-old-one-is-ended").toEqual(2);
    }

    if (a.handBack === true) {
      const between = reply.handedBack;

      assert(between !== null, "a-hand-back-is-seen", "no record");

      expect(between.left, "a-hand-back-says-work-was-left-here").toEqual(1);
      expect(between.workspaceKept, "a-hand-back-keeps-its-workspace").toEqual(
        true,
      );
      expect(between.sessionOpen, "a-hand-back-keeps-its-session").toEqual(
        true,
      );
      expect(reply.builders, "the-next-attempt-picks-up-the-session").toEqual(
        1,
      );
      expect(reply.failure, "a-handed-back-run-carries-on").toEqual(null);
      w.state.handedBack += 1;
    }

    if (a.outage === "never") {
      assert(reply.failure !== null, "a-lasting-outage-fails", reply.outcome);
      expect(reply.failure?.transient, "a-lasting-outage-is-transient").toEqual(
        true,
      );
      expect(reply.builders, "no-session-while-down").toEqual(0);
    }

    if (a.outage === "short") {
      expect(reply.failure, "a-short-outage-is-waited-out").toEqual(null);
      w.state.outageBack += 1;
    }

    if (a.outage === "none" && a.agent === "broken") {
      assert(reply.failure !== null, "a-broken-block-fails", reply.outcome);
      expect(
        reply.failure?.transient,
        "a-broken-block-is-not-transient",
      ).toEqual(false);
      assert(
        reply.failure?.message.startsWith("Broken output") === true,
        "a-broken-block-says-so",
        reply.failure?.message ?? "",
      );
      expect(reply.outputs, "a-broken-block-makes-no-output").toEqual([]);
      expect(reply.tipMoved, "a-broken-block-pushes-nothing").toEqual(false);
      expect(reply.proposals, "a-broken-block-proposes-nothing").toEqual(0);
      expect(reply.heldOpened, "a-broken-block-holds-nothing").toEqual(0);
    }

    if (a.outage === "none" && a.agent === "stuck") {
      assert(reply.failure !== null, "a-stuck-agent-times-out", reply.outcome);
      assert(
        reply.failure?.message.startsWith("Timed out after") === true,
        "a-timeout-says-so",
        reply.failure?.message ?? "",
      );
      expect(reply.failure?.transient, "a-timeout-is-not-transient").toEqual(
        false,
      );
      w.state.timedOut += 1;
    }

    if (
      a.outage === "none" &&
      a.asks !== "fails" &&
      (a.agent === "valid" ||
        a.agent === "repaired" ||
        a.agent === "nothing" ||
        a.agent === "question")
    )
      expect(reply.failure, "a-good-run-succeeds").toEqual(null);

    if (reply.heldRebased !== null)
      expect(reply.heldRebased, "a-held-change-says-if-it-is-a-rebase").toEqual(
        String(a.rebase !== undefined),
      );

    if (a.rebase !== undefined && reply.followed !== null) {
      const { followed } = reply;

      if (a.rebase === "clean") {
        expect(reply.outcome, "a-clean-rebase-is-done").toEqual("done");
        expect(reply.outputs, "a-clean-rebase-is-pushed").toEqual(["Push"]);
        expect(reply.heldOpened, "a-clean-rebase-holds-nothing").toEqual(0);
        expect(followed.notable, "a-clean-rebase-says-so-in-the-log").toEqual(
          1,
        );
        assert(
          followed.after !== followed.before,
          "a-clean-rebase-moves-the-branch",
          followed.after,
        );
        expect(followed.onParent, "a-clean-rebase-sits-on-the-parent").toEqual(
          true,
        );
        assert(
          /^Own two\n\nUpkeep-Run: run_\d+$/.test(followed.messages[0] ?? ""),
          "a-clean-rebase-stamps-its-head",
          followed.messages[0] ?? "",
        );
        expect(
          followed.messages[1],
          "a-clean-rebase-leaves-the-replayed-commits-as-they-were",
        ).toEqual("Own one");
        w.state.pushed += 1;
        w.state.cleanRebases += 1;
      } else if (a.reviewer === "points-then-pass") {
        // The second look is at what the rework left
        if (a.rework === "half") {
          expect(reply.outputs, "a-half-reworked-rebase-is-held").toEqual([
            "Held",
          ]);
          assert(
            followed.held?.heldBecause?.includes("left uncommitted") === true,
            "a-half-reworked-rebase-says-why",
            followed.held?.heldBecause ?? "",
          );
          w.state.held += 1;
        } else {
          expect(reply.outputs, "a-checks-own-edits-hold-nothing").toEqual([
            "Push",
          ]);
          w.state.pushed += 1;
        }
      } else if (a.checks === "pass" && a.reviewer === "pass") {
        expect(reply.outcome, "a-vouched-rebase-is-done").toEqual("done");
        expect(reply.outputs, "a-vouched-rebase-is-pushed").toEqual(["Push"]);
        expect(reply.heldOpened, "a-vouched-rebase-holds-nothing").toEqual(0);
        expect(followed.notable, "a-vouched-rebase-says-so-in-the-log").toEqual(
          1,
        );
        expect(
          followed.reviewed,
          "a-vouched-rebase-says-it-was-reviewed",
        ).toEqual(true);
        expect(followed.oldTip, "a-landing-keeps-the-old-tip").toEqual(
          followed.before,
        );
        expect(followed.pushedTip, "a-landing-keeps-the-new-tip").toEqual(
          followed.after,
        );
        assert(
          followed.after !== followed.before,
          "a-vouched-rebase-moves-the-branch",
          followed.after,
        );
        expect(
          followed.onParent,
          "a-vouched-rebase-sits-on-the-parent",
        ).toEqual(true);
        assert(
          /^Own shared\n\nUpkeep-Run: run_\d+$/.test(
            followed.messages[0] ?? "",
          ),
          "a-vouched-rebase-stamps-its-head",
          followed.messages[0] ?? "",
        );
        w.state.pushed += 1;
        w.state.vouchedRebases += 1;
      } else {
        expect(reply.outcome, "a-resolved-rebase-is-held").toEqual("held");
        expect(reply.outputs, "a-resolved-rebase-pushes-nothing").toEqual([
          "Held",
        ]);
        expect(
          followed.after,
          "a-resolved-rebase-leaves-the-branch-alone",
        ).toEqual(followed.before);
        expect(followed.notable, "a-resolved-rebase-isnt-logged-clean").toEqual(
          0,
        );

        // The card opens with why it is held
        const because = followed.held?.heldBecause ?? "";

        if (a.reviewer === "broken")
          assert(
            because.startsWith("The review couldn't run"),
            "a-review-that-cant-run-says-so-first",
            because,
          );
        else if (a.reviewer === "points" || a.reviewer === "asks")
          assert(
            because.startsWith("The review wants a look"),
            "a-review-with-points-says-so-first",
            because,
          );
        else if (a.checks === "fail")
          assert(
            because.endsWith("failed on the rebase."),
            "a-failing-check-says-so-first",
            because,
          );
        else
          assert(
            because.startsWith("The repository has no check"),
            "no-check-says-so-first",
            because,
          );

        if (a.reviewer === "pass") {
          const { heldBecause: _because, ...shown } = followed.held ?? {};

          expect(shown, "a-resolved-rebase-shows-only-what-changed").toEqual({
            picked: 2,
            unchanged: 2,
            changed: 1,
            patchFiles: 1,
          });
        }

        w.state.held += 1;
        w.state.resolvedRebases += 1;
      }

      return;
    }

    if (a.agent === "repaired" && a.outage === "none") w.state.repaired += 1;

    assert(
      reply.outputs.includes("Push") === reply.tipMoved,
      "a-push-output-is-a-push",
      `${reply.outputs.join(",")} ${String(reply.tipMoved)}`,
    );

    if (reply.tipMoved) {
      w.state.pushed += 1;
      expect(policy, "only-a-push-first-repo-pushes").toEqual("push-first");
      expect(change, "only-a-change-pushes").toEqual(true);
    }

    if (a.hold) expect(reply.tipMoved, "hold-pushes-nothing").toEqual(false);

    if (a.hold && a.contract === "wiki-proposals")
      expect(reply.proposals, "hold-proposes-nothing").toEqual(0);

    if (
      !a.hold &&
      a.contract === "wiki-proposals" &&
      reply.failure === null &&
      a.agent !== "nothing" &&
      a.agent !== "question"
    )
      expect(reply.proposals, "a-proposal-is-sent").toEqual(1);

    if (reply.failure === null && reply.outcome === "held") {
      w.state.held += 1;
      assert(
        reply.outputs.includes("Held"),
        "held-has-an-output",
        reply.outputs.join(","),
      );
      expect(reply.workspaceExists, "held-keeps-its-workspace").toEqual(true);
      // A retried run's first session ended as its attempt failed
      expect(reply.builderEnded, "held-keeps-its-session").toEqual(
        a.retry === true ? 1 : 0,
      );
      expect(reply.heldWithSubject, "held-items-carry-the-subject").toEqual(
        reply.heldOpened,
      );
      expect(reply.reviewerEnded, "held-ends-its-reviewers").toEqual(
        reply.reviewers,
      );
      assert(
        reply.heldOpened >= 1,
        "held-opens-an-item",
        String(reply.heldOpened),
      );
    } else {
      // A failed attempt leaves it for a retry
      if (reply.workspaceExists !== null)
        expect(
          reply.workspaceExists,
          "else-removes-its-workspace-unless-it-failed",
        ).toEqual(reply.failure !== null);

      expect(reply.builderEnded, "else-ends-its-session").toEqual(
        reply.builders,
      );
      expect(reply.reviewerEnded, "else-ends-its-reviewers").toEqual(
        reply.reviewers,
      );
    }

    if (reply.failure === null && a.contract === "report")
      assert(
        reply.reportId?.startsWith("noop-automation:weekly-summary:") === true,
        "a-report-has-a-stable-id",
        reply.reportId ?? "",
      );

    if (
      change &&
      a.outage === "none" &&
      reply.failure === null &&
      (a.agent === "valid" || a.agent === "repaired")
    ) {
      const sentBack = policy === "review-first" && a.reviewer !== "pass";
      const reverted = sentBack && a.rework === "revert";

      expect(reply.checkFeedback, "a-failed-check-goes-back-once").toEqual(
        sentForCheck ? 1 : 0,
      );

      if (sentForCheck) {
        const command =
          a.from === undefined
            ? "model check"
            : a.from === "mise"
              ? "mise run --force check"
              : "settings check";

        expect(
          [...new Set(reply.ran)],
          "the-repository's-own-check-runs-when-none-is-named",
        ).toEqual([command]);
      }

      if (policy === "review-first") {
        assert(
          reply.outcome === (reverted ? "nothing" : "held"),
          "review-first-holds-the-change",
          reply.outcome,
        );
        expect(
          reply.outputs.includes("Push"),
          "review-first-never-pushes",
        ).toEqual(false);
      } else if (a.reviewer === "pass") {
        expect(reply.outcome, "a-passed-push-first-change-is-done").toEqual(
          "done",
        );
        expect(reply.outputs, "a-passed-push-first-change-is-pushed").toEqual([
          "Push",
        ]);
      } else if (a.reviewer === "asks") {
        expect(reply.outcome, "push-first-holds-only-the-question").toEqual(
          "held",
        );
        expect(reply.outputs, "push-first-keeps-the-push").toEqual([
          "Push",
          "Held",
        ]);
        expect(reply.woken.length, "a-question-wakes-nobody").toEqual(0);
      } else {
        // Fixed on top, or passed to the coordinator: nothing is held
        const fixes = a.reviewer !== "broken" && a.rework === "fix";

        expect(reply.outcome, "push-first-points-hold-nothing").toEqual("done");
        expect(reply.outputs, "push-first-pushes-the-fix").toEqual(
          fixes ? ["Push", "Push"] : ["Push"],
        );
        expect(
          reply.woken.length,
          "only-an-unfixed-point-wakes-the-coordinator",
        ).toEqual(fixes ? 0 : 1);
      }

      if (sentBack) {
        expect(reply.feedback, "points-go-back-to-the-builder-once").toEqual(1);
        w.state.feedback += 1;

        expect(reply.reworkedText, "the-reworked-reply-is-the-result").toEqual(
          true,
        );

        if (a.rework === "revert") {
          expect(reply.reviewers, "reverted-commits-are-not-reviewed").toEqual(
            1,
          );
          expect(reply.heldOpened, "reverted-commits-hold-nothing").toEqual(0);
        }

        if (a.rework === "ask") {
          expect(reply.reviewers, "a-rework-question-is-not-reviewed").toEqual(
            1,
          );
          expect(reply.outputs, "a-rework-question-is-held").toEqual(["Held"]);
          expect(
            reply.heldSummaries,
            "a-rework-question-holds-its-question",
          ).toEqual(["Two options"]);
        }

        if (a.rework === "half") {
          expect(
            reply.recommended,
            "an-edit-the-rework-left-isnt-recommended",
          ).toEqual("revise-resume");
          assert(
            reply.heldSummaries[0]?.includes("left uncommitted") === true,
            "a-half-reworked-change-says-why",
            reply.heldSummaries[0] ?? "",
          );
        }

        if (a.rework === "fix") {
          expect(
            reply.reviewers,
            "a-reworked-change-is-reviewed-again",
          ).toEqual(2);

          if (a.reviewer === "points-then-pass") {
            const [summary = ""] = reply.heldSummaries;

            assert(
              summary.includes(reworkedSummary),
              "the-held-change-says-what-the-rework-did",
              summary,
            );
            expect(
              summary.split("- Agent change").length - 1,
              "the-held-change-lists-the-reworked-commits",
            ).toEqual(2);
          }
        }
      }
    }

    if (
      a.outage === "none" &&
      reply.failure === null &&
      a.agent === "question" &&
      (a.contract === "findings" || change)
    )
      expect(reply.outcome, "a-question-is-held").toEqual("held");
  },
  check(w) {
    const snap = w.snapshots.agent;

    assert(
      snap.openSessions <= snap.heldOpen,
      "a-session-stays-open-only-while-something-is-held",
      `${snap.openSessions} open, ${snap.heldOpen} held`,
    );

    if (w.state.held > 0) w.collect("held");

    if (w.state.pushed > 0) w.collect("pushed");

    if (w.state.repaired > 0) w.collect("repaired");

    if (w.state.timedOut > 0) w.collect("timed-out");

    if (w.state.outageBack > 0) w.collect("outage-waited-out");

    if (w.state.feedback > 0) w.collect("points-sent-back");

    if (w.state.cleanRebases > 0) w.collect("clean-rebase");

    if (w.state.resolvedRebases > 0) w.collect("resolved-rebase");

    if (w.state.vouchedRebases > 0) w.collect("vouched-rebase");

    if (w.state.handedBack > 0) w.collect("handed-back");

    if (w.state.retried > 0) w.collect("retried");

    if (w.state.answered > 0) w.collect("answered");

    if (w.state.unanswered > 0) w.collect("looks-failed");

    if (w.state.cutOff > 0) w.collect("cut-off");

    if (w.state.carried > 0) w.collect("carried-through");
  },
  cover: {
    held: 1,
    pushed: 1,
    "timed-out": 1,
    "outage-waited-out": 1,
    "clean-rebase": 0.3,
    "resolved-rebase": 0.3,
    "vouched-rebase": 0.3,
    "handed-back": 1,
    "carried-through": 0.3,
    retried: 0.3,
    answered: 0.3,
    "looks-failed": 0.3,
    "cut-off": 0.3,
  },
});
