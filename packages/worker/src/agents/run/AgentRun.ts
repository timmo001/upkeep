/**
 * Everything that runs an agent for a run: a workspace, the prompt, a session
 * started through Sessions with its time-box, waiting out outages, reading the
 * agent's last message against its output contract (one repair turn, never a
 * guess), and what each contract does with it. A `change` is read off the
 * worktree's commits, reviewed by a separate reviewer session, and pushed or
 * held for him by the repository's push policy; a resumed builder whose turn
 * leaves its commits as they were has nothing new, and nothing is held. A
 * question from the agent is held for him with the session left open for his
 * answer (as a failure when the run is a heal, fired by a failed run).
 *
 * A step that holds calls `held.hold` itself, keyed `<key>:<what>`, and
 * records `Output.Held` with the returned id and the same title and summary.
 */
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import type { Choice, ReviewDetail } from "@upkeep/api/held/Schema";
import type { HeldKind } from "@upkeep/api/held/Schema";
import type { CoordinatorId, RepoSlug, SessionId } from "@upkeep/api/ids";
import { Sha, WikiPath } from "@upkeep/api/ids";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { isHeal } from "@upkeep/api/runs/heal";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Service as Summary } from "@upkeep/api/summary/Service";
import type { Role } from "@upkeep/api/sessions/Schema";
import {
  type Finding,
  Output,
  type OutputContract,
  StepFailed,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import {
  Cause,
  Clock,
  Context,
  Deferred,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Exit,
  identity,
  Layer,
  Option,
  Path,
  Predicate,
  Result,
  Schema,
  type Scope,
} from "effect";
import {
  Checkouts,
  leftUncommitted,
  PushRejected,
  type Pushed,
  type CommitInfo,
  type Worktree,
} from "../../checkouts/Checkouts.ts";
import { agentEntered } from "../../checkouts/block.ts";
import { applyPatch, whileMoved } from "../../checkouts/landing.ts";
import * as Git from "../../checkouts/Git.ts";
import { ownFiles } from "../../checkouts/ownFiles.ts";
import { WorkerConfig } from "../../runtime/Config.ts";
import { HandBack } from "../../runtime/HandBack.ts";
import * as Recorded from "../../checkouts/Recorded.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { DepsConfig, sectionKey } from "../../steps/deps/config.ts";
import { commandsFor, sameRepo } from "../../steps/deps/shared.ts";
import { sizeIn } from "../../steps/shepherd/rows.ts";
import { branchMoved } from "../../steps/drift/Problem.ts";
import { noteRun } from "../runners/care.ts";
import { StuckStops } from "../runners/StuckStops.ts";
import * as Handoffs from "./Handoff.ts";
import { tellLanded, tellNoticeable } from "./Landed.ts";
import * as Moved from "./Moved.ts";
import { OpenCodeAccess, type OpenCodeProblem } from "./OpenCodeAccess.ts";
import { CheckRunner, miseCheckOf } from "./Checks.ts";
import { Outages } from "./Outages.ts";
import { type Parsed, type Question, readOutput, slug } from "./Output.ts";
import {
  diffOf,
  mergedSince,
  patchOf,
  rewrittenSince,
  savedDiff,
  storedPatch,
} from "./Patch.ts";
import * as Rebase from "./Rebase.ts";
import { semanticOf } from "./Semantic.ts";
import { compose, fit } from "./Prompt.ts";
import { pushPolicy } from "./pushPolicy.ts";
import { standingNotes } from "./Standing.ts";
import { expiry, graceMinutes, minutesFor, Phase } from "./timebox.ts";
import * as Workspaces from "./Workspace.ts";
import type { Workspace } from "./Workspace.ts";
import { Whose } from "../../checkouts/Checkouts.ts";

export interface AgentRequest {
  /** Keys what this run holds and proposes, so a repeat after a dropped link makes one item. */
  readonly key: string;
  /**
   * What the items this run holds are about, the same on every run of the
   * step, so a newer item supersedes the one still open. Absent: no dedupe.
   */
  readonly subject?: string;
  readonly role: Role;
  /** The coordinator the items this run holds belong to, the run's own when absent: a revised review stays with the one that held it. */
  readonly coordinator?: CoordinatorId;
  readonly prompt: string;
  readonly output: OutputContract;
  readonly title: string;
  readonly why: string;
  readonly repo?: RepoSlug;
  readonly findings: ReadonlyArray<Finding>;
  readonly workspace: "checkout" | "scratch";
  /** A branch, `refs/pull/<n>/head` or a SHA; the default branch's tip when absent. */
  readonly ref?: string;
  readonly edits: boolean;
  /** The step's time-box in minutes; the role's default when absent. */
  readonly minutes?: number;
  /**
   * `policy` (the default) pushes or holds a change by the repository's push
   * policy. `caller` leaves its commits on the worktree, which then lives
   * until the caller's scope closes, for the caller to push or hold.
   */
  readonly push?: "policy" | "caller";
  /** Push a rebase over the branch's tip as read when the checkout was made. */
  readonly force?: boolean;
  /**
   * The branch the change rebases the checkout's onto. A rebase that comes out
   * clean (every commit replayed with the patch it had, none added or dropped)
   * is pushed over the tip read with nothing held, and any other is held with
   * only what changed in it.
   */
  readonly onto?: string;
  /** A `report`'s stable id, instead of `<automation>:<title slug>:<date>`. */
  readonly reportId?: string;
  /** Start from the coordinator's standing notes for `repo`, as a heal's investigator always does. */
  readonly standing?: boolean;
  /**
   * Resume this builder session in its kept worktree, with `prompt` as the
   * next turn, instead of starting a session on a new checkout: a review's
   * Request changes.
   */
  readonly resume?: { readonly session: SessionId; readonly worktree: string };
  /**
   * Work in this checkout, which the caller made and prepared (a review's
   * Start fresh applies the earlier change to it first), instead of making
   * one. It lives until the caller's scope closes, unless the run ends held.
   */
  readonly on?: Worktree;
  /**
   * The checkout's code isn't known to be the repository's own, such as a
   * fork's pull request: mise is told to ignore its config, never to trust it.
   */
  readonly foreign?: boolean;
  /** Hold the change for review whatever the repository's push policy says. */
  readonly reviewFirst?: boolean;
  /**
   * With `review`, what to tell a builder to send again with its outcome
   * block when it's sent back to its work, for a caller that reads more than
   * the block.
   */
  readonly closing?: string;
  /**
   * With `push: "caller"`, review the change and send the reviewer's points
   * back to the builder once before returning, as a policy run does, and say
   * what came of it on the result's `review`.
   */
  readonly review?: boolean;
  /** The subject of the standing Inbox thread this run's items and its landing go to. */
  readonly thread?: string;
  /**
   * Commands the change must pass: the builder is told them, Approve runs
   * them, and a direct push waits for them.
   */
  readonly checks?: ReadonlyArray<string>;
}

/** What a review of a change came to. */
export interface ReviewResult {
  /** Points are still open after the builder's one rework. */
  readonly open: boolean;
  /** Those points, or a line saying the review ran and passed clean. */
  readonly notes: string;
}

export interface AgentResult {
  readonly outcome: StepOutcome;
  /** The agent's last message, for callers that read more than the outcome block. */
  readonly text: string;
  readonly session: SessionId;
  readonly worktree?: Worktree;
  /** Present when a reviewer looked at the change a `push: "caller"` run made. */
  readonly review?: ReviewResult;
}

/** What the run knows after its last turn: the agent's last message, and the review it settled. */
interface Latest {
  text: string;
  review?: ReviewResult;
}

export interface Interface {
  readonly run: (
    request: AgentRequest,
  ) => Effect.Effect<AgentResult, StepFailed, CurrentRun | Scope.Scope>;
}

export class AgentRun extends Context.Service<AgentRun, Interface>()(
  "@upkeep/worker/agents/run/AgentRun",
) {}

/**
 * The record a request that can be picked up again keeps for its next
 * attempt, in the request's own context: set for the one thing, a request with
 * no worktree or session of the caller's, and never otherwise.
 */
const Tracking = Context.Reference<Handoffs.Ledger | undefined>(
  "@upkeep/worker/agents/run/AgentRun/Tracking",
  { defaultValue: () => undefined },
);

/** Whether the worker is handing the run back and this stop is the step being cut off for it. */
const handedBack = (cause: Cause.Cause<unknown>) =>
  Cause.hasInterrupts(cause)
    ? Effect.flatMap(HandBack, (state) => state.requested)
    : Effect.succeed(false);

/** Leaves time a session spent out of its time-box. */
type Excuse = (time: Duration.Duration) => Effect.Effect<void>;

/** The session didn't answer, which Outages decides is an outage or not. */
class Unavailable extends Schema.TaggedError<Unavailable>()("Unavailable", {
  message: Schema.String,
  transient: Schema.Boolean,
}) {}

const failed = (message: string, transient = false) =>
  new StepFailed({ step: "agent", message, transient });

/**
 * How long after OpenCode answers again a session is carried on, so the turn
 * the dropout cut off is running again first: read while idle it looks done,
 * with no outcome block.
 */
const resumedWithin = Duration.seconds(30);

/** How long setting up and running a change's checks has, so one that hangs doesn't hold up the runs behind it. */
const checkMinutes = 30;

/** How long one look for an open permission has, subagents and all. */
const lookWithin = Duration.seconds(10);

/** How long the warning or the interrupt at a time-box's end has, so a stuck OpenCode doesn't stretch it. */
const stopWithin = Duration.seconds(20);

/** How long a failed turn's session has to reply again, a compaction included. */
const carriesOnWithin = Duration.minutes(3);

const lookForCarryOnEvery = Duration.seconds(2);

/** How many dropouts one turn carries its session through. */
const dropouts = 5;

/** How a failure says OpenCode no longer has the session, for what recommends resuming it. */
export const sessionVanished = "The session vanished";

const problem = (error: OpenCodeProblem) =>
  error.kind === "gone"
    ? failed(`${sessionVanished}: ${error.message}`)
    : new Unavailable({
        message: error.message,
        transient: error.kind === "unavailable",
      });

/** A session that didn't answer, as the step's own failure. */
const toFailed = <A, R>(
  effect: Effect.Effect<A, Unavailable | StepFailed, R>,
) =>
  Effect.catchTag(effect, "Unavailable", (error) =>
    Effect.fail(failed(error.message, error.transient)),
  );

/** What the repository's own check said about a rebase, for the reviewer and for the held card. */
interface RebaseChecks {
  /** The command that ran; none when the repository has no check, or git couldn't say which commit. */
  readonly command?: string;
  readonly passed: boolean;
  readonly text: string;
}

/** What the gated rebase flow learns as it goes: the latest inspection, the checks' result and why the review couldn't run. */
interface GatedState {
  inspected: Rebase.Inspection | undefined;
  checked: RebaseChecks | undefined;
  failure: string | undefined;
}

const firstLine = (text: string) => {
  const line = text.split("\n")[0]?.trim() ?? "";

  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
};

/** Why a drift rebase the review didn't land is held, in plain words, led by the one that matters most. */
const heldBecauseOf = (
  found: ReadonlyArray<Finding>,
  failure: string | undefined,
  inspected: Rebase.Inspection | undefined,
  checked: RebaseChecks | undefined,
) => {
  const parts = [
    ...(failure === undefined
      ? []
      : [
          `The review couldn't run (${firstLine(failure)}), so nothing but the checks vouches for this rebase.`,
        ]),
    ...(found.length === 0
      ? []
      : [
          `The review wants a look: ${firstLine(found[0]?.summary ?? "")}${found.length > 1 ? ` (and ${found.length - 1} more)` : ""}.`,
        ]),
    ...(inspected === undefined
      ? ["git couldn't say what the rebase changed."]
      : inspected.sound
        ? []
        : [`git can't vouch for this rebase. ${inspected.reasons[0] ?? ""}`]),
    ...(checked === undefined
      ? []
      : checked.command === undefined
        ? ["The repository has no check to run on a rebase."]
        : checked.passed
          ? []
          : [`${checked.command} failed on the rebase.`]),
  ];

  return parts.length === 0 ? (inspected?.reasons[0] ?? "") : parts.join(" ");
};

const points = (findings: ReadonlyArray<Finding>) =>
  findings.map((finding) => `- ${finding.summary}`).join("\n");

/** A review that ran always says so: its points, or that it passed clean. */
const reviewResult = (
  found: ReadonlyArray<Finding>,
  reworked: boolean,
): ReviewResult =>
  found.length > 0
    ? { open: true, notes: points(found) }
    : {
        open: false,
        notes: reworked
          ? "Reviewed, reworked once on the reviewer's points, and the second review passed clean."
          : "Reviewed: the reviewer raised no points.",
      };

/** What a session needs to start: the request's own, or a reviewer's. */
interface Spec {
  readonly key: string;
  readonly role: Role;
  readonly prompt: string;
  readonly contract: OutputContract;
  readonly title: string;
  readonly why: string;
  readonly findings: ReadonlyArray<Finding>;
  readonly edits: boolean;
  readonly minutes: number;
  /** What the coordinator's page keeps about the repository, for the prompt. */
  readonly standing?: string;
  readonly checks?: ReadonlyArray<string>;
  readonly closing?: string;
}

interface Conversation {
  readonly session: SessionId;
  readonly text: string;
  readonly parsed: Parsed;
  /** For a resumed builder, the commits its worktree had before the turn. */
  readonly before?: ReadonlyArray<string>;
}

/**
 * A review's open points. A question the reviewer asks instead of judging is
 * one: it never counts as a pass, so nothing lands on a review that didn't
 * say the change was fine.
 */
const reviewFindings = (parsed: Parsed): ReadonlyArray<Finding> => {
  const asked = parsed.question;

  return asked === undefined
    ? parsed.outcome.findings
    : [
        ...parsed.outcome.findings,
        {
          key: "reviewer-question",
          summary: `The reviewer asked instead of judging: ${asked.title}${asked.summary.trim() === "" ? "" : `. ${asked.summary.trim()}`}`,
        },
      ];
};

/** A change that's pushed, as its review needs it. */
type PushedChange = NonNullable<Handoffs.Progress["pushed"]>;

/** The reviewer's brief for commits that are already pushed. */
const pushedBrief = (pushed: PushedChange, range: string, built: string) =>
  [
    `Review the commits ${range} in this checkout (see git log and git diff). They are already pushed to ${pushed.branch} of ${pushed.repo}. The builder says: ${built}`,
    "Look for defects, unmet requirements and breaks in the repository's own conventions. Raise only points that matter, and no style preference the repository doesn't write down.",
    "Put whatever an agent can fix in `findings`: an agent fixes it and pushes on top. Add a `question` only for a decision that is the user's: how something looks, more than one sensible way for it to work, something they already use changing or going away, who or what gets access, a feature nobody asked for, a running cost, or deleting data, spending money and anything else that can't be undone.",
  ].join("\n\n");

/** What sends the builder back to fix the review's points on top of the push. */
const fixBrief = (pushed: PushedChange, findings: ReadonlyArray<Finding>) =>
  `A reviewer raised these points on your change, which is already pushed to ${pushed.branch} as ${pushed.sha}:\n${points(findings)}\n\nFix what's right in new commits on top, and don't push: Upkeep pushes them. Never amend, rebase or reset what's already there. For each point you don't fix, say why on a line of its own starting \`Not fixed:\`. End with your outcome block, its summary saying what the fix changed.`;

/** What a review item with a change offers: land it, send it back either way, or drop it. */
export const reviewChoices = [
  { id: "approve", label: "Approve & push" },
  { id: "revise-resume", label: "Request changes: resume the builder" },
  { id: "revise-fresh", label: "Request changes: start fresh" },
  { id: "drop", label: "Drop" },
] as const satisfies ReadonlyArray<Choice>;

/** A rebase's push and what the Log says of it: where it started, and whether it was redone on the branch's new tip. */
interface Landing {
  readonly pushed: Pushed;
  readonly rebase: Rebase.Inspection["rebase"];
  readonly oldTip: Worktree["base"];
  readonly again: boolean;
}

const restated = (
  base: StepOutcome,
  outcome: StepOutcome["outcome"],
  outputs: StepOutcome["outputs"] = base.outputs,
  summary = base.summary,
): StepOutcome => ({
  outcome,
  summary,
  findings: base.findings,
  outputs,
  agent: base.agent,
});

export const make = Effect.gen(function* () {
  const sessions = yield* Sessions;
  const held = yield* Held;
  const wiki = yield* Wiki;
  const infra = yield* Infra;
  const coordinators = yield* Coordinators;
  const inbox = yield* Inbox;
  const summaries = yield* Summary;
  const checkouts = yield* Checkouts;
  const checkRunner = yield* CheckRunner;
  const git = yield* Git.make;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workerConfig = yield* WorkerConfig;
  const log = yield* Log;
  const runLog = yield* RunLog;
  const opencode = yield* OpenCodeAccess;
  const stops = yield* StuckStops;
  const outages = yield* Outages;
  const workspaces = yield* Workspaces.make;
  const handoffs = yield* Handoffs.make;

  const interrupted = (session: SessionId) =>
    opencode.interrupt(session).pipe(Effect.timeout(stopWithin), Effect.ignore);

  /**
   * Ends the session on the server; if the link or lease is gone, stops and
   * archives it here instead. A dropped link or a refusal comes back as a
   * defect, so the fallback takes the whole cause.
   */
  const end = (session: SessionId) =>
    sessions
      .end({ session })
      .pipe(
        Effect.catchCause(() =>
          interrupted(session).pipe(
            Effect.andThen(
              opencode
                .archive(session)
                .pipe(Effect.timeout(stopWithin), Effect.ignore),
            ),
          ),
        ),
      );

  /**
   * Ends a conversation's session when its request is done with it. When the
   * worker is handing the run back and the request keeps a record, the
   * session is left running instead, for the run's next attempt to pick up.
   */
  const endConversation = Effect.fnUntraced(function* (
    key: string,
    session: SessionId,
    cause?: Cause.Cause<unknown>,
  ) {
    const ledger = yield* Tracking;

    if (ledger !== undefined) {
      if (cause !== undefined && (yield* handedBack(cause))) return;

      yield* ledger.forget(key);
    }

    yield* end(session);
  });

  /** `endConversation` for a finalizer, which is given how its scope closed. */
  const endConversationOn = (
    key: string,
    session: SessionId,
    exit: Exit.Exit<unknown, unknown>,
  ) =>
    endConversation(
      key,
      session,
      Exit.isFailure(exit) ? exit.cause : undefined,
    );

  /**
   * Whether the session was idle within `minutes` of its time-box. A minute
   * that ends with a permission open on it isn't one of them, and is told to
   * `excuse`: an agent waiting to be answered is never out of time.
   */
  const idleWithin = Effect.fnUntraced(function* (
    session: SessionId,
    minutes: number,
    excuse: Excuse,
  ) {
    const outOfTime = Effect.gen(function* () {
      let left = minutes;
      // What a look that fails says: what the one before it did, once
      let carried = false;
      let looking = 0;

      while (left > 0) {
        const tick = Math.min(left, 1);

        // The last look's time is part of this minute, so slow ones don't
        // stretch the box
        yield* Effect.sleep(
          Duration.millis(
            Math.max(0, Duration.toMillis(Duration.minutes(tick)) - looking),
          ),
        );

        const started = yield* Clock.currentTimeMillis;

        const answer = yield* opencode
          .asking(session)
          .pipe(Effect.timeout(lookWithin), Effect.option);

        looking = (yield* Clock.currentTimeMillis) - started;

        const asking = Option.getOrElse(answer, () => carried);

        carried = Option.getOrElse(answer, () => false);

        if (asking) yield* excuse(Duration.minutes(tick));
        else left -= tick;
      }

      return false;
    });

    // Quiet for its own reasons: a stuck script's first stop only puts the
    // turn off, and a second one ends the step
    const quiet = Effect.gen(function* () {
      for (;;) {
        yield* opencode.wait(session).pipe(Effect.mapError(problem));

        const stop = stops.get(session);

        if (stop === undefined) return true;

        stops.delete(session);
        yield* Deferred.await(stop.told);

        if (stop.again) return yield* failed(stop.reason);

        yield* runLog.info(`${stop.reason}, so it was stopped and told why`);
      }
    });

    return yield* quiet.pipe(Effect.raceFirst(outOfTime));
  });

  /** Waits for the session to be idle; at the time-box it gets one warning turn and two more minutes, then is interrupted. */
  const awaitIdle = Effect.fnUntraced(function* (
    session: SessionId,
    minutes: number,
    excuse: Excuse,
  ) {
    for (const phase of expiry(minutes)) {
      if (Phase.guards.Wait(phase)) {
        if (yield* idleWithin(session, phase.minutes, excuse)) return;
      } else if (Phase.guards.Warn(phase)) {
        yield* runLog.warn(
          `Timed out after ${minutes} minutes, asking it to stop`,
        );

        const told = yield* opencode
          .prompt(session, phase.text)
          .pipe(Effect.mapError(problem), Effect.timeoutOption(stopWithin));

        if (Option.isNone(told))
          yield* runLog.warn("OpenCode didn't take the warning");
      } else {
        yield* interrupted(session);

        return yield* failed(`Timed out after ${minutes} minutes`);
      }
    }
  });

  /**
   * A turn that failed has no answer to read or repair: the server moves the
   * session down its model list, or retries it, and tells it to carry on, so
   * this waits for its next reply and says one came. False when the last turn
   * ended well. With nowhere to move to, the run fails with what was said.
   */
  const carriedOn = Effect.fnUntraced(function* (
    session: SessionId,
    excuse: Excuse,
  ) {
    const look = opencode.lastTurn(session).pipe(Effect.mapError(problem));
    const turn = yield* look;

    if (turn.failed === undefined) return false;

    yield* runLog.warn(
      `The turn failed: ${turn.failed} Waiting for the session to carry on`,
    );

    const since = yield* Clock.currentTimeMillis;

    const waited = Effect.map(Clock.currentTimeMillis, (now) =>
      Duration.millis(now - since),
    );

    while (Duration.isLessThan(yield* waited, carriesOnWithin)) {
      yield* Effect.sleep(lookForCarryOnEvery);

      if ((yield* look).id !== turn.id) {
        yield* excuse(yield* waited);

        return true;
      }

      const found = yield* sessions.get({ session }).pipe(Effect.option);

      if (Option.isSome(found) && found.value.stopped !== undefined) break;
    }

    return yield* failed(`The model's turn failed: ${turn.failed}`);
  });

  /** Reads the last message against the contract; an issue gets one repair turn, then fails. */
  const readConversation = Effect.fnUntraced(function* (
    session: SessionId,
    contract: OutputContract,
    closing: string | undefined,
    excuse: Excuse,
  ) {
    const read = () =>
      opencode.lastAssistantText(session).pipe(
        Effect.mapError(problem),
        Effect.map((text) => ({
          text,
          result: readOutput({ contract, text }),
        })),
      );

    const first = yield* read();

    if (Result.isSuccess(first.result)) {
      yield* runLog.info("Parsed the outcome block");

      return { text: first.text, parsed: first.result.success };
    }

    const issue = first.result.failure.message;

    yield* runLog.warn(`Broken output: ${issue}, asking once for a repair`);
    yield* opencode
      .prompt(
        session,
        `Your last message didn't end with a valid outcome block: ${issue}. ${closing === undefined ? "Reply with only the block." : `Reply with the block. ${closing}`}`,
      )
      .pipe(Effect.mapError(problem));

    do {
      if (!(yield* idleWithin(session, graceMinutes, excuse))) {
        yield* interrupted(session);

        return yield* failed(`Broken output: ${issue}`);
      }
    } while (yield* carriedOn(session, excuse));

    const second = yield* read();

    if (Result.isFailure(second.result))
      return yield* failed(`Broken output: ${second.result.failure.message}`);

    yield* runLog.info("Parsed the outcome block after a repair");

    return { text: second.text, parsed: second.result.success };
  });

  /**
   * An open session's turn, read to its end. When OpenCode stops answering,
   * that's waited out and the same session carried on, with the time away left
   * out of its time-box, so a failure here is one the session can be ended for.
   */
  const readTurn = Effect.fnUntraced(function* (
    what: string,
    session: SessionId,
    contract: OutputContract,
    closing: string | undefined,
    minutes: number,
    since: number,
  ) {
    let from = since;
    const ledger = yield* Tracking;

    // Left out of the box here and in the record, for an attempt that picks
    // the session up
    const excuse: Excuse = (time) =>
      Effect.suspend(() => {
        from += Duration.toMillis(time);

        return ledger?.excuse(session, time) ?? Effect.void;
      });

    // Waits out each failed turn the session carries on from, inside its box
    const settled = Effect.gen(function* () {
      do {
        const spent = Math.floor(
          ((yield* Clock.currentTimeMillis) - from) / 60_000,
        );

        yield* awaitIdle(session, Math.max(1, minutes - spent), excuse);
      } while (yield* carriedOn(session, excuse));
    });

    for (let drop = 1; ; drop++) {
      const read = yield* settled.pipe(
        Effect.andThen(readConversation(session, contract, closing, excuse)),
        Effect.result,
      );

      if (Result.isSuccess(read)) return read.success;

      const error = read.failure;

      if (!Predicate.isTagged(error, "Unavailable")) return yield* error;

      if (drop > dropouts) return yield* failed(error.message, error.transient);

      const lost = yield* Clock.currentTimeMillis;
      const status = yield* outages.waitOut(what);

      if (status === "down")
        return yield* failed(`${error.message}, and it's still down`, true);

      // It answers and refused the call, so there's no dropout to carry on from
      if (status === "up" && !error.transient)
        return yield* failed(error.message);

      yield* runLog.info(`Carrying on with session ${session}`);
      yield* Effect.sleep(resumedWithin);

      from += (yield* Clock.currentTimeMillis) - lost;
    }
  });

  /** One session, start to outcome. A failure ends its session; a success leaves it to the caller. */
  const converse = (spec: Spec, workspace: Workspace) =>
    Effect.gen(function* () {
      const current = yield* CurrentRun;

      const coordinator = yield* coordinators
        .get({ coordinator: current.coordinator })
        .pipe(
          Effect.mapError((error) =>
            failed(`Coordinator ${error.coordinator} isn't there`),
          ),
        );

      // What the prompt cuts is still the agent's to read, where the file
      // can't end up in a commit
      const all =
        workspace.kind === "scratch" && fit(spec.findings).left > 0
          ? `${workspace.path}/findings.jsonl`
          : undefined;

      if (all !== undefined)
        yield* fs
          .writeFileString(
            all,
            spec.findings.map((each) => JSON.stringify(each)).join("\n"),
          )
          .pipe(
            Effect.mapError((error) =>
              failed(`Couldn't write ${all}: ${error.message}`),
            ),
          );

      const promptFor = (earlier: boolean) =>
        compose({
          role: spec.role,
          run: current.run.id,
          automation: current.automation,
          coordinator: coordinator.name,
          prompt: spec.prompt,
          findings: spec.findings,
          ...(all !== undefined && { all }),
          workspace: {
            kind: workspace.kind,
            path: workspace.path,
            earlier,
          },
          edits: spec.edits,
          contract: spec.contract,
          hold: current.hold,
          ...(spec.standing !== undefined && { standing: spec.standing }),
          ...(spec.checks !== undefined && { checks: spec.checks }),
        });

      const attempt = Effect.gen(function* () {
        const ledger = yield* Tracking;

        /**
         * The session's turn to its end; none when OpenCode no longer has it,
         * so another is started. A caller that can't be cut off passes
         * `restore`, so one already due ends the session as any other does.
         */
        const turnOf = (
          session: SessionId,
          since: number,
          restore: <A, E, R>(
            turn: Effect.Effect<A, E, R>,
          ) => Effect.Effect<A, E, R> = identity,
        ) =>
          restore(
            readTurn(
              spec.title,
              session,
              spec.contract,
              spec.closing,
              spec.minutes,
              since,
            ),
          ).pipe(
            Effect.map((read) =>
              Option.some({ session, ...read } satisfies Conversation),
            ),
            // Ends it too, so it's stopped before another starts
            Effect.onError((cause) =>
              endConversation(spec.key, session, cause),
            ),
            // A session OpenCode no longer has is no loss to carry on from: the conversation starts again
            Effect.catchTag("StepFailed", (error) =>
              error.message.startsWith(sessionVanished)
                ? runLog
                    .warn(`${error.message}, so the conversation starts again`)
                    .pipe(Effect.as(Option.none<Conversation>()))
                : Effect.fail(error),
            ),
          );

        /** A new session, told whether another worked in the workspace before it. */
        const start = Effect.fnUntraced(function* (earlier: boolean) {
          yield* runLog.info(`Starting ${spec.role} session: ${spec.title}`);

          noteRun(current.run);

          // Not cut off between the session's start and the record of it, or a
          // hand-back there would leave a session no later attempt knows of,
          // nor from there to the wait, where a session cut off is ended
          return yield* Effect.uninterruptibleMask((restore) =>
            sessions
              .start({
                title: spec.title,
                role: spec.role,
                why: spec.why,
                prompt: promptFor(earlier),
                run: current.run.id,
                machine: current.machine,
                runner: "headless",
                directory: workspace.path,
              })
              .pipe(
                Effect.tap(
                  (started) =>
                    ledger?.remember(spec.key, started.id) ?? Effect.void,
                ),
                Effect.catchTags({
                  NoRunner: (error) =>
                    Effect.fail(
                      new Unavailable({
                        message: error.why ?? "No machine can run the agent",
                        transient: true,
                      }),
                    ),
                  LinkFailed: (error) =>
                    Effect.fail(
                      failed(`Couldn't place the session: ${error.message}`),
                    ),
                  WorkNotFound: (error) =>
                    Effect.fail(failed(`Work ${error.work} isn't there`)),
                  CoordinatorNotFound: (error) =>
                    Effect.fail(
                      failed(`Coordinator ${error.coordinator} isn't there`),
                    ),
                  // A step's start sends no files
                  NotDelivered: Effect.die,
                }),
                Effect.tap((started) =>
                  runLog.info(`Waiting on session ${started.id}`),
                ),
                Effect.flatMap((started) =>
                  Effect.flatMap(Clock.currentTimeMillis, (since) =>
                    turnOf(started.id, since, restore),
                  ),
                ),
              ),
          );
        });

        const left = ledger?.earlier(spec.key) ?? Option.none();

        if (Option.isSome(left)) {
          yield* runLog.info(
            `Picking up session ${left.value.session} where the restart left it`,
          );

          const picked = yield* turnOf(left.value.session, left.value.at);

          if (Option.isSome(picked)) return picked.value;
        }

        const first = yield* start(workspace.adopted === true);

        if (Option.isSome(first)) return first.value;

        const second = yield* start(true);

        if (Option.isSome(second)) return second.value;

        return yield* failed(`${sessionVanished} twice running`);
      });

      const again = (first: Unavailable) =>
        Effect.gen(function* () {
          const status = yield* outages.waitOut(spec.title);

          if (status === "up")
            return yield* failed(first.message, first.transient);

          if (status === "down")
            return yield* failed(`${first.message}, and it's still down`, true);

          return yield* attempt.pipe(
            Effect.catchTag("Unavailable", (error) =>
              Effect.fail(failed(error.message, error.transient)),
            ),
          );
        });

      return yield* attempt.pipe(Effect.catchTag("Unavailable", again));
    });

  /**
   * The next turn of a builder that's still open, start to outcome, with the
   * commits its worktree had before the turn; whatever happens, its session is
   * the caller's to end.
   */
  const resumed = Effect.fnUntraced(function* (
    request: AgentRequest,
    session: SessionId,
    workspace: Workspace,
  ) {
    const before =
      workspace.worktree === undefined
        ? undefined
        : (yield* checkouts
            .commits(workspace.worktree)
            .pipe(Effect.mapError(checkoutFailed))).map((each) => each.sha);

    yield* runLog.info(`Resuming session ${session}`);

    yield* toFailed(
      opencode.prompt(session, request.prompt).pipe(Effect.mapError(problem)),
    );

    const read = yield* readTurn(
      request.title,
      session,
      request.output,
      request.closing,
      minutesFor(request.role, request.minutes),
      yield* Clock.currentTimeMillis,
    );

    return {
      session,
      ...read,
      ...(before !== undefined && { before }),
    } satisfies Conversation;
  });

  /**
   * Holds an item and records it as an output, keeping the session open for
   * it. Repeating a key returns the item already held, which may name an
   * earlier session (a retried step); the new one is left to end.
   */
  const hold = Effect.fnUntraced(function* (
    request: AgentRequest,
    keepOpen: Effect.Effect<void>,
    what: string,
    session: SessionId,
    item: {
      readonly kind: HeldKind;
      readonly title: string;
      readonly summary: string;
      readonly choices: ReadonlyArray<Choice>;
      readonly recommendation?: string;
      readonly detail?: ReviewDetail;
    },
  ) {
    const current = yield* CurrentRun;

    const made = yield* held.hold({
      key: `${request.key}:${what}`,
      kind: item.kind,
      coordinator: request.coordinator ?? current.coordinator,
      title: item.title,
      summary: item.summary,
      choices: item.choices,
      ...(item.recommendation !== undefined && {
        recommendation: item.recommendation,
      }),
      ...(item.detail !== undefined && { detail: item.detail }),
      about: {
        run: current.run.id,
        session,
        ...(request.repo !== undefined && { repo: request.repo }),
        ...(request.subject !== undefined && { subject: request.subject }),
        ...(request.thread !== undefined && { thread: request.thread }),
      },
    });

    if (made.about.session === session) yield* keepOpen;
    else
      yield* runLog.info(
        `Held ${what} names another session, ending ${session}`,
      );

    yield* runLog.info(`Held ${what}: ${item.title}`);

    return Output.cases.Held.make({
      held: made.id,
      title: item.title,
      summary: item.summary,
    });
  });

  /** What an agent's question is held as: a failure when it comes out of a heal, since the run it works on has failed. */
  const asQuestion = Effect.fnUntraced(function* (question: Question) {
    const current = yield* CurrentRun;

    return {
      kind: isHeal(current.run.fired)
        ? ("failure" as const)
        : ("decision" as const),
      title: question.title,
      summary: question.summary,
      choices: question.choices,
      recommendation: question.recommendation,
    };
  });

  const checkoutFailed = (error: { readonly message: string }) =>
    failed(error.message);

  /**
   * The coordinator's standing notes for the request's repository, for a heal
   * investigator or a request that asks for them (a Shepherd fix): from the
   * `## Standing notes` of `coordinators/<id>`, nothing when the page, the
   * section or the entry isn't there.
   */
  const standingFor = Effect.fnUntraced(function* (request: AgentRequest) {
    const current = yield* CurrentRun;

    if (
      request.repo === undefined ||
      !(request.standing === true || isHeal(current.run.fired))
    )
      return "";

    const page = yield* wiki
      .page({
        path: Schema.decodeSync(WikiPath)(
          `coordinators/${current.coordinator}`,
        ),
      })
      .pipe(Effect.option);

    return Option.isNone(page)
      ? ""
      : standingNotes(page.value.markdown, request.repo);
  });

  /**
   * The reviewer's reply on the worktree's commits, from a session of its own
   * that always ends. `promptFor` replaces the usual brief with one the
   * caller builds from what the builder said (a rebase's range-diff and checks).
   */
  const reviewRead = (
    request: AgentRequest,
    workspace: Workspace,
    worktree: Worktree,
    built: string,
    label: string,
    promptFor?: (
      built: string,
    ) => Effect.Effect<string, StepFailed, CurrentRun>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const prompt =
          promptFor !== undefined
            ? yield* promptFor(built)
            : [
                `Review the change in this checkout: the commits ${worktree.base}..HEAD (see git log and git diff). The builder says: ${built}`,
                "Look for defects, unmet requirements and breaks in the repository's own conventions. Raise only points that matter.",
              ].join("\n\n");

        const reviewed = yield* converse(
          {
            key: `${request.key}:${label}`,
            role: "reviewer",
            prompt,
            contract: "review",
            title: `Review: ${request.title}`,
            why: `Reviewing ${request.title}`,
            findings: [],
            edits: false,
            minutes: minutesFor("reviewer"),
          },
          workspace,
        );

        yield* Effect.addFinalizer((exit) =>
          endConversationOn(`${request.key}:${label}`, reviewed.session, exit),
        );

        if (reviewed.parsed.question !== undefined)
          yield* runLog.warn("The reviewer asked a question");

        return reviewed.parsed;
      }),
    );

  /** The reviewer's open points, for a change nothing has pushed. */
  const review = (...input: Parameters<typeof reviewRead>) =>
    reviewRead(...input).pipe(Effect.map(reviewFindings));

  /**
   * One more turn from the builder on its own session, about its change.
   * `sent` records that it has the message, so another attempt of the run
   * doesn't send it again.
   */
  const sendBack = Effect.fnUntraced(function* (
    request: AgentRequest,
    session: SessionId,
    message: string,
    sent: Effect.Effect<void> = Effect.void,
  ) {
    const ledger = yield* Tracking;

    yield* opencode
      .prompt(
        session,
        `${message}${request.closing === undefined ? "" : ` ${request.closing}`}`,
      )
      .pipe(
        Effect.mapError((error) =>
          failed(error.message, error.kind === "unavailable"),
        ),
      );

    // The turn's time-box starts here, for an attempt that picks it up too
    yield* ledger?.remember(request.key, session) ?? Effect.void;
    yield* sent;

    return yield* readTurn(
      request.title,
      session,
      "change",
      request.closing,
      minutesFor(request.role, request.minutes),
      yield* Clock.currentTimeMillis,
    );
  });

  /**
   * The turn a builder was sent back on, for an attempt that picks it up. It
   * only reads it: a session that's gone fails the turn, and starts no other.
   */
  const sentBack = Effect.fnUntraced(function* (
    request: AgentRequest,
    session: SessionId,
  ) {
    const ledger = yield* Tracking;
    const left = ledger?.earlier(request.key) ?? Option.none();

    return yield* readTurn(
      request.title,
      session,
      "change",
      request.closing,
      minutesFor(request.role, request.minutes),
      Option.isSome(left) ? left.value.at : yield* Clock.currentTimeMillis,
    );
  });

  /** A builder sent back that asks a question instead: it's held, and the run ends there. */
  const heldOnQuestion = Effect.fnUntraced(function* (
    request: AgentRequest,
    keepOpen: Effect.Effect<void>,
    session: SessionId,
    parsed: Parsed,
    question: Question,
  ) {
    const output = yield* hold(
      request,
      keepOpen,
      "question",
      session,
      yield* asQuestion(question),
    );

    return restated(parsed.outcome, "held", [
      ...parsed.outcome.outputs,
      output,
    ]);
  });

  /**
   * The reviewer's points on the worktree's commits, sent back to the builder
   * once, then a second review of what it did. A builder that asks a question
   * or undoes its commits ends it with the outcome to return.
   */
  const reviewAndRework = Effect.fnUntraced(function* (
    request: AgentRequest,
    workspace: Workspace,
    worktree: Worktree,
    conversation: Conversation,
    keepOpen: Effect.Effect<void>,
    latest: Latest,
    commits: ReadonlyArray<CommitInfo>,
    promptFor?: (
      built: string,
    ) => Effect.Effect<string, StepFailed, CurrentRun>,
  ) {
    let summary = conversation.parsed.outcome.summary;

    let found = yield* review(
      request,
      workspace,
      worktree,
      summary,
      "review",
      promptFor,
    );

    if (found.length === 0)
      return Result.succeed({
        found,
        base: conversation.parsed.outcome,
        summary,
        commits,
        reworked: false,
      });

    yield* runLog.info(
      `The reviewer raised ${found.length} points, sending them back once`,
    );

    const reworked = yield* sendBack(
      request,
      conversation.session,
      `A reviewer raised these points on your change:\n${points(found)}\n\nFix what's right, commit, and end with your outcome block.`,
    );

    latest.text = reworked.text;

    if (reworked.parsed.question !== undefined)
      return Result.fail(
        yield* heldOnQuestion(
          request,
          keepOpen,
          conversation.session,
          reworked.parsed,
          reworked.parsed.question,
        ),
      );

    const base = reworked.parsed.outcome;

    summary = base.summary;

    const after = yield* checkouts
      .commits(worktree)
      .pipe(Effect.mapError(checkoutFailed));

    if (after.length === 0) return Result.fail(restated(base, "nothing"));

    found = yield* review(
      request,
      workspace,
      worktree,
      summary,
      "re-review",
      promptFor,
    );

    return Result.succeed({
      found,
      base,
      summary,
      commits: after,
      reworked: true,
    });
  });

  /** What the agent's rebase did, for a request that is one and when git can say; nothing otherwise. */
  const rebaseOf = Effect.fnUntraced(function* (
    request: AgentRequest,
    worktree: Worktree,
  ) {
    if (request.onto === undefined) return Option.none<Rebase.Inspection>();

    const read = yield* Rebase.inspect(git, fs, worktree, request.onto).pipe(
      Effect.result,
    );

    if (Result.isSuccess(read)) return Option.some(read.success);

    yield* runLog.warn(
      `Couldn't tell what the rebase changed, so it's treated as not clean: ${read.failure.message}`,
    );

    return Option.none<Rebase.Inspection>();
  });

  /** Why a change that leaves edits uncommitted isn't pushed, none when it leaves none. */
  const uncommittedIn = Effect.fnUntraced(function* (worktree: Worktree) {
    const files = yield* checkouts
      .uncommitted(worktree)
      .pipe(Effect.mapError(checkoutFailed));

    return files.length === 0
      ? undefined
      : `Nothing was pushed. ${leftUncommitted(files)}`;
  });

  /**
   * Runs an install or a check, then puts back the tracked files it changed that
   * were as committed before it, so they aren't taken for the agent's own edits.
   */
  const puttingBack = <A, E, R>(
    worktree: Worktree,
    run: Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const uncommitted = checkouts
        .uncommitted(worktree)
        .pipe(Effect.mapError(checkoutFailed));

      const before = yield* uncommitted;
      const result = yield* run;

      const changed = (yield* uncommitted).filter(
        (file) => !before.includes(file),
      );

      if (changed.length > 0)
        yield* git
          .run(
            [
              "--literal-pathspecs",
              "restore",
              "--source=HEAD",
              "--staged",
              "--worktree",
              "--",
              ...changed,
            ],
            { cwd: worktree.path },
          )
          .pipe(Effect.mapError((error) => failed(error.message)));

      return result;
    });

  /**
   * The commands a change has to pass before it's pushed: the ones the request
   * names, else the repository's own, picked as the `deps` step picks them.
   */
  const checksFor = Effect.fnUntraced(function* (
    request: AgentRequest,
    worktree: Worktree,
  ) {
    if (request.checks !== undefined && request.checks.length > 0)
      return request.checks;

    const deps = yield* workerConfig
      .section(sectionKey, DepsConfig)
      .pipe(Effect.mapError((error) => failed(error.message)));

    // Slugs match whatever their case, as the `deps` step matches them
    const configured = Object.entries(deps.checks).find(([repo]) =>
      sameRepo(repo, worktree.repo),
    )?.[1];

    return yield* commandsFor(configured, worktree.path).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  });

  /**
   * Which check fails on the change, none when all pass or there's none to run.
   * Edits left uncommitted fail it first: the checks would pass on files the
   * push leaves behind.
   */
  const failingCheck = Effect.fnUntraced(function* (
    request: AgentRequest,
    worktree: Worktree,
  ) {
    const left = yield* uncommittedIn(worktree);

    if (left !== undefined) return left;

    const checks = yield* checksFor(request, worktree);

    if (checks.length === 0) {
      yield* runLog.warn(
        "No check ran: Upkeep's settings name none for this repository and it has no `check` task",
      );

      return undefined;
    }

    const run = Effect.gen(function* () {
      const installed = yield* checkouts.install(worktree).pipe(Effect.result);

      if (Result.isFailure(installed))
        return `Nothing was pushed: setting up to run the checks failed: ${installed.failure.message}`;

      const head = yield* git
        .run(["rev-parse", "HEAD"], { cwd: worktree.path })
        .pipe(Effect.mapError((error) => failed(error.message)));

      for (const command of checks) {
        const ran = yield* checkRunner.run({
          worktree,
          repo: worktree.repo,
          commit: Schema.decodeSync(Sha)(head.trim()),
          command,
          kind: "suite",
          speed: "fast",
        });

        if (!ran.passed)
          return `Nothing was pushed: \`${command}\` failed:\n${ran.summary}`;
      }

      return undefined;
    });

    return yield* puttingBack(
      worktree,
      run.pipe(
        Effect.timeoutOrElse({
          duration: Duration.minutes(checkMinutes),
          orElse: () =>
            Effect.succeed(
              `Nothing was pushed: ${checks.map((each) => `\`${each}\``).join(", ")} didn't finish within ${checkMinutes} minutes, so it was stopped.`,
            ),
        }),
      ),
    );
  });

  /** The repository's own check on the rebased checkout, run through the same runner Shepherd uses. */
  const runRebaseChecks = Effect.fnUntraced(function* (worktree: Worktree) {
    const command = yield* miseCheckOf(fs, worktree.path);

    if (Option.isNone(command))
      return {
        passed: false,
        text: "No check ran: the repository has no mise check task.",
      } satisfies RebaseChecks;

    const head = yield* git
      .run(["rev-parse", "HEAD"], { cwd: worktree.path })
      .pipe(Effect.result);

    if (Result.isFailure(head))
      return {
        passed: false,
        text: `${command.value} didn't run: git couldn't read HEAD.`,
      } satisfies RebaseChecks;

    const ran = yield* puttingBack(
      worktree,
      checkRunner.run({
        worktree,
        repo: worktree.repo,
        commit: Schema.decodeSync(Sha)(head.success.trim()),
        command: command.value,
        kind: "suite",
        speed: "fast",
      }),
    );

    return {
      command: command.value,
      passed: ran.passed,
      text: ran.passed
        ? `${command.value} passed${ran.skipped ? " (it had already passed at this commit)" : ""}.`
        : `${command.value} failed:\n${ran.summary}`,
    } satisfies RebaseChecks;
  });

  /**
   * Pushes a rebase over the tip the checkout started from, which the lease
   * holds the branch to, and says so in the Log with the old tip, which Undo
   * puts back. A clean one has nothing in it to look at; any other lands only
   * after a review with no open points and a check that passed. When the lease
   * refuses because the branch moved, it isn't a failure: `Moved.settle` looks
   * at the branch again, and what comes of that is a quiet note in the Log
   * rather than a push (`settled`), or the rebase pushed from the new tip.
   */
  const landRebase = Effect.fnUntraced(function* (
    worktree: Worktree,
    inspection: Rebase.Inspection,
    basis: { readonly check?: string },
  ) {
    const current = yield* CurrentRun;
    const branch = worktree.branch;

    if (branch === undefined)
      return yield* failed(
        `No branch to push: the checkout was made from ${worktree.ref}`,
      );

    const first = yield* checkouts
      .push(worktree, {
        whose: Whose.Rewrite(),
        branch,
        run: current.run.id,
        hold: false,
        force: true,
        stamp: "head",
      })
      .pipe(Effect.result);

    let landed: Landing;

    if (Result.isSuccess(first)) {
      if (!("sha" in first.success))
        return yield* failed("The push was held when it should have gone");

      landed = {
        pushed: first.success,
        rebase: inspection.rebase,
        oldTip: worktree.base,
        again: false,
      };
    } else {
      const refused = first.failure;

      if (!(
        Predicate.isTagged(refused, "PushRejected") && branchMoved(refused)
      ))
        return yield* checkoutFailed(refused);

      const settled = yield* Moved.settle(
        { checkouts, git, fs },
        {
          worktree,
          branch,
          parent: inspection.rebase.parent,
          wanted: inspection.rebase.to,
          run: current.run.id,
        },
      ).pipe(
        Effect.mapError((error) =>
          Predicate.isTagged(error, "PushRejected") ||
          Predicate.isTagged(error, "InvalidInput") ||
          Predicate.isTagged(error, "ForeignCommit")
            ? checkoutFailed(error)
            : failed(error.message, true),
        ),
      );

      if (settled.kind !== "landed") {
        const note =
          settled.kind === "current"
            ? `${worktree.repo} ${branch} moved while its rebase onto ${inspection.rebase.parent} was being pushed, and now has what the rebase wanted, so nothing is left to push`
            : `${worktree.repo} ${branch} moved while its rebase onto ${inspection.rebase.parent} was being pushed, and ${settled.why}, so it is left for the next firing`;

        yield* runLog.info(note);

        yield* log.append({
          key: `${current.run.id}:${branch}:moved`,
          kind: "run",
          text: note,
          notable: false,
          level: "info",
          coordinator: current.coordinator,
          run: current.run.id,
          automation: current.automation,
        });

        return { settled: note } as const;
      }

      landed = { ...settled, again: true };
    }

    const { pushed, rebase } = landed;

    const how = landed.again
      ? "with nothing to review, redone on the branch's new tip after it moved"
      : basis.check === undefined
        ? "with nothing to review"
        : `after a review with no open points and ${basis.check} passing`;

    yield* runLog.info(
      `Pushed the rebase of ${pushed.repo} ${branch} at ${pushed.sha}, ${how}`,
    );

    yield* log.append({
      key: `${current.run.id}:${branch}:rebase`,
      kind: "run",
      text: `${pushed.repo} ${branch} was rebased onto ${rebase.parent} and pushed at ${pushed.sha.slice(0, 8)} ${how}. ${Rebase.describe(rebase).replaceAll("\n", " ")}`,
      notable: true,
      level: "info",
      coordinator: current.coordinator,
      run: current.run.id,
      automation: current.automation,
      data: {
        repo: pushed.repo,
        branch,
        parent: rebase.parent,
        from: rebase.from,
        to: rebase.to,
        picked: rebase.picked.slice(-20).map((each) => ({
          sha: each.sha,
          subject: each.subject,
        })),
        pickedCount: Rebase.pickedOf(rebase),
        replayed: rebase.replayed,
        pushed: pushed.sha,
        oldTip: landed.oldTip,
        reviewed: !landed.again && basis.check !== undefined,
      },
    });

    return { landed: Output.cases.Push.make(pushed) } as const;
  });

  /** A landed rebase as the run's outcome, or the quiet finish when the branch moved and needed nothing more. */
  const landedOutcome = (
    base: StepOutcome,
    result:
      | { readonly landed: StepOutcome["outputs"][number] }
      | { readonly settled: string },
  ) =>
    "settled" in result
      ? restated(base, "nothing", [], result.settled)
      : restated(base, "done", [result.landed]);

  /**
   * Pushes what the builder committed on top of the push, from a fresh
   * checkout of the branch's tip so a branch that moved is never overwritten.
   * Says why when it doesn't.
   */
  const landFix = Effect.fnUntraced(function* (
    request: AgentRequest,
    worktree: Worktree,
    pushed: PushedChange,
  ) {
    const current = yield* CurrentRun;

    const holdsPush = (path: string) =>
      git
        .attempt(["merge-base", "--is-ancestor", pushed.sha, "HEAD"], {
          cwd: path,
        })
        .pipe(Effect.map((out) => out.exitCode === 0));

    const fix = Effect.gen(function* () {
      if (!(yield* holdsPush(worktree.path)))
        return Result.fail("The builder rewrote what was already pushed.");

      const patch = yield* patchOf(git, worktree, pushed.sha);

      if (patch.trim() === "")
        return Result.fail("The builder changed nothing.");

      const left = yield* uncommittedIn(worktree);

      if (left !== undefined) return Result.fail(`The fix: ${left}`);

      const commits = yield* checkouts.commits({
        ...worktree,
        base: pushed.sha,
      });

      const landing = Effect.scoped(
        Effect.gen(function* () {
          const tree = yield* checkouts.worktree({
            repo: pushed.repo,
            ref: pushed.branch,
            name: "review-fix",
            run: current.run.id,
          });

          if (!(yield* holdsPush(tree.path)))
            return Result.fail(
              `${pushed.branch} no longer has what was pushed.`,
            );

          const applied = yield* applyPatch(
            git,
            tree,
            patch,
            yield* Git.identityEnv(git, tree.path),
            commits,
          ).pipe(Effect.provideService(FileSystem.FileSystem, fs));

          if (applied.exitCode !== 0)
            return Result.fail(
              `The fix conflicts with what's on ${pushed.branch} now.`,
            );

          const check = yield* failingCheck(request, tree);

          if (check !== undefined) return Result.fail(`The fix: ${check}`);

          const landed = yield* checkouts.push(tree, {
            whose: Whose.Automatic({ since: [worktree.base] }),
            branch: pushed.branch,
            run: current.run.id,
            hold: false,
          });

          return "sha" in landed
            ? Result.succeed(landed)
            : Result.fail("The fix's push was held.");
        }),
      );

      return yield* whileMoved(
        landing,
        (error) => error instanceof PushRejected && error.reason === "moved",
      );
    });

    return yield* fix.pipe(
      Effect.catch((error) =>
        error instanceof StepFailed && error.transient
          ? Effect.fail(error)
          : Effect.succeed(
              Result.fail(`The fix couldn't be pushed: ${error.message}`),
            ),
      ),
    );
  });

  /** Wakes the coordinator's session, and says whether there was one to wake. */
  const wakeCoordinator = Effect.fnUntraced(function* (
    coordinator: CoordinatorId,
    reason: "review-findings" | "handover",
    message: string,
  ) {
    const found = yield* coordinators.get({ coordinator }).pipe(Effect.option);
    const session = Option.isSome(found) ? found.value.session : undefined;

    if (session === undefined) return false;

    return yield* sessions.wake({ session, reason, message }).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : runLog
              .warn(`Couldn't wake the coordinator: ${Cause.pretty(cause)}`)
              .pipe(Effect.as(false)),
      ),
    );
  });

  /**
   * Has the repository's coordinator show a change people will notice, in a
   * thread of its own or the one it has, or says it in the Inbox itself when
   * there's no session to wake.
   */
  const show = Effect.fnUntraced(function* (
    request: AgentRequest,
    worktree: Worktree,
    pushed: PushedChange,
    last: string,
    line: string,
  ) {
    const commits = yield* git
      .run(["rev-list", "--reverse", `${worktree.base}..${pushed.sha}`], {
        cwd: worktree.path,
      })
      .pipe(Effect.orElseSucceed(() => ""));

    const first = commits.split("\n")[0] || pushed.sha;

    const { coordinator } = yield* coordinators.route({ repo: pushed.repo });

    const where =
      request.thread === undefined
        ? "in a thread of its own"
        : `in the thread "${request.thread}"`;

    const woken = yield* wakeCoordinator(
      coordinator,
      "handover",
      [
        "A change people will notice has landed. Show it to the user.",
        line,
        `Repository: ${pushed.repo}. Branch: ${pushed.branch}. First commit: ${first}. Last commit: ${last}.`,
        `Send it as a walkthrough ${where}: \`plannotator_inbox\` \`submit_guide\` with the patch of those commits and no \`review\`, so there's nothing to approve.`,
      ].join("\n\n"),
    );

    if (!woken)
      yield* tellNoticeable({
        inbox,
        thread: request.thread ?? line.slice(0, 120),
        coordinator,
        repo: pushed.repo,
        branch: pushed.branch,
        line,
        first,
        last,
      }).pipe(Effect.provideService(RunLog, runLog));
  });

  /**
   * Hands what's still open after a push to the coordinator's session; held
   * as a failure only when there's none to wake, so it's never lost.
   */
  const passOn = Effect.fnUntraced(function* (
    request: AgentRequest,
    pushed: PushedChange,
    session: SessionId,
    keepOpen: Effect.Effect<void>,
    why: string,
    message: string,
  ) {
    const current = yield* CurrentRun;
    const coordinator = request.coordinator ?? current.coordinator;

    yield* log.append({
      key: `${current.run.id}:${request.key}:review-open`,
      kind: "run",
      text: `${pushed.repo} ${pushed.branch} has review points still open after the push at ${pushed.sha.slice(0, 8)}. ${why.replaceAll("\n", " ")}`,
      notable: true,
      level: "warn",
      coordinator,
      run: current.run.id,
      automation: current.automation,
    });

    const ledger = yield* Tracking;

    // Not cut off between the wake and the note of it, so a later attempt of
    // the run doesn't wake it again
    const woken = yield* wakeCoordinator(
      coordinator,
      "review-findings",
      message,
    ).pipe(
      Effect.tap((sent) =>
        sent ? (ledger?.note({ passedOn: true }) ?? Effect.void) : Effect.void,
      ),
      Effect.uninterruptible,
    );

    if (woken) return Option.none<StepOutcome["outputs"][number]>();

    return Option.some<StepOutcome["outputs"][number]>(
      yield* hold(request, keepOpen, "review-open", session, {
        kind: "failure",
        title: `Unfixed review points: ${request.title}`,
        summary: message,
        choices: [],
      }),
    );
  });

  /**
   * The rest of a change that's already pushed: its review, one round of
   * fixes pushed on top, a second look at a large one, and what's still open
   * passed to the coordinator. Only a decision that's the user's is held.
   */
  const afterPush = Effect.fnUntraced(function* (
    request: AgentRequest,
    workspace: Workspace,
    worktree: Worktree,
    conversation: Conversation,
    keepOpen: Effect.Effect<void>,
    latest: Latest,
    pushed: PushedChange,
  ) {
    const current = yield* CurrentRun;
    const ledger = yield* Tracking;
    const before = ledger?.progress() ?? {};

    const note = (done: Handoffs.Progress) => ledger?.note(done) ?? Effect.void;

    const reviewOf = (label: string, range: string) =>
      reviewRead(request, workspace, worktree, pushed.summary, label, (built) =>
        Effect.succeed(pushedBrief(pushed, range, built)),
      ).pipe(
        Effect.map(({ outcome, question }) => ({
          findings: outcome.findings,
          ...(question !== undefined && { question }),
        })),
        Effect.map(Result.succeed),
        // A review that can't run leaves the push unread, which is passed on
        Effect.catchTag("StepFailed", (error) =>
          error.transient
            ? Effect.fail(error)
            : Effect.succeed(
                Result.fail(
                  `The review of what was pushed couldn't run: ${error.message}`,
                ),
              ),
        ),
      );

    const questions: Array<{ what: string; question: Question }> = [];
    let open: ReadonlyArray<Finding> = [];
    let why: string | undefined;
    let fixed = before.fixed;
    let raised = before.review;

    if (raised === undefined) {
      const read = yield* reviewOf("review", `${worktree.base}..${pushed.sha}`);

      if (Result.isFailure(read)) why = read.failure;
      else {
        raised = read.success;
        yield* note({ review: raised });
      }
    }

    if (raised?.question !== undefined)
      questions.push({ what: "review-question", question: raised.question });

    const findings = raised?.findings ?? [];

    if (findings.length > 0 && fixed === undefined) {
      yield* runLog.info(
        `The reviewer raised ${findings.length} points, sending them back once`,
      );

      // Sent already, the builder's turn on them is only read
      const turn = yield* (
        before.pointsSentBack
          ? sentBack(request, conversation.session)
          : sendBack(
              request,
              conversation.session,
              fixBrief(pushed, findings),
              note({ pointsSentBack: true }),
            )
      ).pipe(Effect.result);

      if (Result.isFailure(turn)) {
        const error = turn.failure;

        if (error instanceof StepFailed && error.transient) return yield* error;

        why = `The builder didn't finish the fix: ${error.message}`;
      } else {
        const { parsed, text } = turn.success;

        latest.text = text;

        const left = [...text.matchAll(/^Not fixed:[ \t]*(.+)$/gim)]
          .map((found) => found[1])
          .join("\n");

        const landed =
          parsed.question === undefined
            ? yield* landFix(request, worktree, pushed)
            : Result.fail(
                `The builder asked instead of fixing: ${parsed.question.title}. ${parsed.question.summary}`,
              );

        if (Result.isFailure(landed))
          why = `${landed.failure} The builder says: ${left || parsed.outcome.summary}`;
        else {
          fixed = {
            sha: landed.success.sha,
            summary: parsed.outcome.summary,
            ...(left !== "" && { left }),
            ...(parsed.noticeable !== undefined && {
              noticeable: parsed.noticeable,
            }),
          };
          yield* note({ fixed });
        }
      }

      if (why !== undefined) open = findings;
    }

    if (fixed?.left !== undefined) {
      why = `The builder didn't fix all of them. It says: ${fixed.left}`;
      open = findings;
    } else if (fixed !== undefined) {
      const numstat = yield* git
        .run(["log", "--numstat", "--format=", `${pushed.sha}..HEAD`], {
          cwd: worktree.path,
        })
        .pipe(Effect.mapError((error) => failed(error.message)));

      const size = sizeIn(numstat);

      // A large fix gets a second look, and never a second round of fixing
      if (size.lines >= 60 || size.files.length >= 3) {
        let second = before.second;

        if (second === undefined) {
          const read = yield* reviewOf("re-review", `${pushed.sha}..HEAD`);

          if (Result.isFailure(read)) why = read.failure;
          else {
            second = read.success;
            yield* note({ second });
          }
        }

        if (second !== undefined) {
          if (second.question !== undefined)
            questions.push({
              what: "re-review-question",
              question: second.question,
            });

          open = second.findings;

          if (open.length > 0)
            why =
              "A second review of the fix raised these, and there's no second round of fixing.";
        }
      }
    }

    const outputs: Array<StepOutcome["outputs"][number]> = [
      Output.cases.Push.make(pushed),
    ];

    let summary = pushed.summary;

    if (fixed !== undefined) {
      outputs.push(Output.cases.Push.make({ ...pushed, sha: fixed.sha }));
      summary += `\n\nAfter review: ${fixed.summary}`;
    }

    let held = false;

    for (const { what, question } of questions) {
      outputs.push(
        yield* hold(
          request,
          keepOpen,
          what,
          conversation.session,
          yield* asQuestion(question),
        ),
      );
      held = true;
    }

    if (why !== undefined) {
      const output = before.passedOn
        ? Option.none<StepOutcome["outputs"][number]>()
        : yield* passOn(
            request,
            pushed,
            conversation.session,
            keepOpen,
            why,
            [
              `${request.title}: review points still open`,
              `Pushed to ${pushed.repo} ${pushed.branch} at ${pushed.sha}${fixed === undefined ? ", with no fix on top" : `, then the fix at ${fixed.sha}`}.`,
              why,
              points(open),
            ]
              .filter((part) => part !== "")
              .join("\n\n"),
          );

      if (Option.isSome(output)) {
        outputs.push(output.value);
        held = true;
      }

      summary += `\n\nStill open: ${why}`;
    }

    if (request.thread !== undefined)
      yield* tellLanded({
        inbox,
        thread: request.thread,
        coordinator: request.coordinator ?? current.coordinator,
        repo: pushed.repo,
        branch: pushed.branch,
        sha: fixed?.sha ?? pushed.sha,
      }).pipe(Effect.provideService(RunLog, runLog));

    const noticeable = pushed.noticeable ?? fixed?.noticeable;

    if (noticeable !== undefined && before.shown !== true) {
      // Each push is already recorded: again, it only gains the mark
      for (const { sha } of [pushed, ...(fixed === undefined ? [] : [fixed])])
        yield* Recorded.keep(summaries, {
          run: current.run.id,
          whose: "automatic",
          repo: pushed.repo,
          branch: pushed.branch,
          commit: sha,
          visible: true,
        });

      // Not cut off between the wake and the note of it, so it isn't shown twice
      yield* show(
        request,
        worktree,
        pushed,
        fixed?.sha ?? pushed.sha,
        noticeable,
      ).pipe(Effect.andThen(note({ shown: true })), Effect.uninterruptible);
    }

    return restated(
      conversation.parsed.outcome,
      held ? "held" : "done",
      outputs,
      summary,
    );
  });

  const change = Effect.fnUntraced(function* (
    request: AgentRequest,
    workspace: Workspace,
    built: Conversation,
    keepOpen: Effect.Effect<void>,
    latest: Latest,
  ) {
    const current = yield* CurrentRun;
    const ledger = yield* Tracking;
    const { worktree } = workspace;

    if (worktree === undefined)
      return yield* failed("A change needs a checkout of its repository");

    // What the builder last said: a failed check sends it back for another turn
    let conversation = built;

    const earlier = ledger?.progress().pushed;

    // An earlier attempt pushed it: what's left is its review
    if (earlier !== undefined)
      return yield* afterPush(
        request,
        workspace,
        worktree,
        conversation,
        keepOpen,
        latest,
        earlier,
      );

    let commits = yield* checkouts
      .commits(worktree)
      .pipe(Effect.mapError(checkoutFailed));

    if (commits.length === 0)
      return restated(conversation.parsed.outcome, "nothing");

    // A builder sent back that changed nothing has nothing new to review: the
    // run ends there rather than holding the same change for another answer
    const before = conversation.before;

    if (
      before !== undefined &&
      before.length === commits.length &&
      commits.every((each, at) => each.sha === before[at])
    ) {
      yield* runLog.info(
        "The builder changed nothing, so the change isn't held for review again",
      );

      return restated(conversation.parsed.outcome, "nothing");
    }

    const done = (outputs: StepOutcome["outputs"]) =>
      restated(conversation.parsed.outcome, "done", outputs);

    if (request.push === "caller") {
      if (request.review !== true) return done([]);

      const reviewed = yield* reviewAndRework(
        request,
        workspace,
        worktree,
        conversation,
        keepOpen,
        latest,
        commits,
      );

      if (Result.isFailure(reviewed)) return reviewed.failure;

      const result = reviewed.success;

      latest.review = reviewResult(result.found, result.reworked);

      return restated(result.base, "done", []);
    }

    const settings = yield* infra.settings();

    // A clean rebase has nothing in it to look at, so it isn't held
    const rebased = yield* rebaseOf(request, worktree);

    if (
      Option.isSome(rebased) &&
      rebased.value.clean &&
      request.reviewFirst !== true &&
      !current.hold
    ) {
      const landed = yield* landRebase(worktree, rebased.value, {});

      return landedOutcome(conversation.parsed.outcome, landed);
    }

    // A rebase that didn't come out clean (or that git couldn't read) is never
    // pushed unasked, whatever the repository's push policy says
    const policy =
      request.reviewFirst === true || request.onto !== undefined
        ? "review-first"
        : pushPolicy({
            repo: request.repo ?? worktree.repo,
            pushFirst: settings.pushFirst,
            hold: current.hold,
          });

    // A change that fails its checks, or leaves edits uncommitted, isn't pushed:
    // it's held for review. Under review-first no check runs, only the edits are
    // looked for
    const gate = () =>
      policy === "push-first"
        ? failingCheck(request, worktree)
        : uncommittedIn(worktree);

    let failedCheck = yield* gate();

    // A change that fails a check goes back to its builder once, with the
    // failure. Edits left uncommitted are held as they are
    if (
      policy === "push-first" &&
      failedCheck !== undefined &&
      ledger?.progress().checkSentBack !== true &&
      (yield* uncommittedIn(worktree)) === undefined
    ) {
      yield* runLog.info(
        "A check failed, so the change goes back to its builder once",
      );

      const fixed = yield* sendBack(
        request,
        conversation.session,
        `${failedCheck}\n\nFix it in your change, commit, and end with your outcome block, its summary (and "noticeable", where it applies) covering the whole change. Never skip or loosen a check to get it passing; if it fails for a reason your change didn't cause, say so.`,
        ledger?.note({ checkSentBack: true }),
      ).pipe(
        // A builder that can't go on leaves the change to be held, not lost
        Effect.catchTag("StepFailed", (error) =>
          error.transient
            ? Effect.fail(error)
            : runLog
                .warn(`The builder couldn't fix the check: ${error.message}`)
                .pipe(Effect.as(undefined)),
        ),
      );

      // It may have committed or left edits even when its turn didn't end well
      commits = yield* checkouts
        .commits(worktree)
        .pipe(Effect.mapError(checkoutFailed));

      if (fixed === undefined)
        failedCheck = (yield* uncommittedIn(worktree)) ?? failedCheck;
      else {
        latest.text = fixed.text;

        if (fixed.parsed.question !== undefined)
          return yield* heldOnQuestion(
            request,
            keepOpen,
            conversation.session,
            fixed.parsed,
            fixed.parsed.question,
          );

        conversation = { ...conversation, ...fixed };

        if (commits.length === 0)
          return restated(conversation.parsed.outcome, "nothing");

        failedCheck = yield* gate();
      }
    }

    if (policy === "push-first" && failedCheck === undefined) {
      const branch = worktree.branch;

      if (branch === undefined)
        return yield* failed(
          `No branch to push: the checkout was made from ${worktree.ref}`,
        );

      const pushed = yield* checkouts
        .push(worktree, {
          whose: Whose.Automatic({ since: [worktree.base] }),
          branch,
          run: current.run.id,
          hold: false,
          ...(request.force === true && { force: true }),
        })
        .pipe(Effect.mapError(checkoutFailed));

      if (!("sha" in pushed))
        return yield* failed("The push was held when it should have gone");

      yield* runLog.info(
        `Pushed ${pushed.repo} ${pushed.branch} at ${pushed.sha}`,
      );

      const landed = {
        repo: pushed.repo,
        branch: pushed.branch,
        sha: pushed.sha,
        summary: conversation.parsed.outcome.summary,
        ...(conversation.parsed.noticeable !== undefined && {
          noticeable: conversation.parsed.noticeable,
        }),
      };

      // An attempt that picks the run up carries on from here
      yield* (
        ledger?.note({
          pushed: landed,
          built: {
            session: conversation.session,
            text: latest.text,
            outcome: conversation.parsed.outcome,
          },
        }) ?? Effect.void
      );

      return yield* afterPush(
        request,
        workspace,
        worktree,
        conversation,
        keepOpen,
        latest,
        landed,
      );
    }

    // Review-first, or under hold: nothing is pushed before the user says. A
    // drift rebase on the first pass is the exception: a review with no open
    // points and a passing check stand in for the user, and it lands with the lease.
    const gated =
      request.onto !== undefined &&
      request.reviewFirst !== true &&
      !current.hold &&
      Option.isSome(rebased);

    const state: GatedState = {
      inspected: Option.isSome(rebased) ? rebased.value : undefined,
      checked: undefined,
      failure: undefined,
    };

    const gatedPrompt = (built: string) =>
      Effect.gen(function* () {
        const again = yield* rebaseOf(request, worktree);

        state.inspected = Option.getOrUndefined(again);

        const ran = yield* runRebaseChecks(worktree);

        state.checked = ran;

        return state.inspected === undefined
          ? built
          : Rebase.brief(state.inspected, built, ran.text);
      });

    const checkFailure = failedCheck;

    const reviewed = gated
      ? yield* reviewAndRework(
          request,
          workspace,
          worktree,
          conversation,
          keepOpen,
          latest,
          commits,
          gatedPrompt,
        ).pipe(
          Effect.catchTag("StepFailed", (error) => {
            state.failure = error.message;

            const noPoints: ReadonlyArray<Finding> = [];

            return Effect.succeed(
              Result.succeed({
                found: noPoints,
                base: conversation.parsed.outcome,
                summary: conversation.parsed.outcome.summary,
                commits,
                reworked: false,
              }),
            );
          }),
        )
      : yield* reviewAndRework(
          request,
          workspace,
          worktree,
          conversation,
          keepOpen,
          latest,
          commits,
          checkFailure === undefined
            ? undefined
            : (built) =>
                Effect.succeed(
                  `${built}\n\nOn the change as first built: ${checkFailure}`,
                ),
        );

    if (Result.isFailure(reviewed)) return reviewed.failure;

    const result = reviewed.success;

    const { found, base } = result;

    // What's held is the change as it is now, so it's looked at again after a
    // rework, which a review that failed may have come after
    if (result.reworked || state.failure !== undefined)
      failedCheck = yield* gate();

    const verdict: ReviewResult =
      state.failure === undefined
        ? reviewResult(found, result.reworked)
        : { open: true, notes: `The review didn't run: ${state.failure}` };

    const heldReview = (outputs: StepOutcome["outputs"]) =>
      restated(base, "held", outputs);

    if (
      gated &&
      state.failure === undefined &&
      found.length === 0 &&
      state.inspected?.sound === true &&
      state.checked?.command !== undefined &&
      state.checked.passed
    ) {
      latest.review = verdict;

      return landedOutcome(
        base,
        yield* landRebase(worktree, state.inspected, {
          check: state.checked.command,
        }),
      );
    }

    const heldBecause =
      request.onto !== undefined
        ? [
            heldBecauseOf(found, state.failure, state.inspected, state.checked),
            failedCheck ?? "",
          ]
            .filter((part) => part !== "")
            .join("\n\n") || undefined
        : failedCheck === undefined
          ? undefined
          : [
              failedCheck,
              ...(found.length === 0
                ? []
                : [`The reviewer still raised:\n${points(found)}`]),
            ].join("\n\n");

    // What failed a push-first change runs again before Approve lands it
    const checks =
      policy === "push-first" && failedCheck !== undefined
        ? yield* checksFor(request, worktree)
        : request.checks;

    const validateCmd =
      checks === undefined || checks.length < 2
        ? checks?.[0]
        : checks.map((each) => `(${each})`).join(" && ");

    /** The change itself, kept with the item so Approve can land it: nothing for a checkout that wasn't of a branch. */
    const changeDetail = Effect.fnUntraced(function* () {
      const branch = worktree.branch;

      if (branch === undefined) return undefined;

      // A rebase is shown as only what it changed, not as the branch's whole change
      const rebase = yield* rebaseOf(request, worktree);

      const body: Pick<ReviewDetail, "patch"> &
        Partial<
          Pick<ReviewDetail, "partial" | "diff" | "semantic" | "rebase">
        > = Option.isSome(rebase)
        ? {
            ...storedPatch(rebase.value.patch),
            ...savedDiff(rebase.value.patch),
            rebase: rebase.value.rebase,
          }
        : {
            ...storedPatch(
              yield* patchOf(git, worktree).pipe(
                Effect.mapError(checkoutFailed),
              ),
            ),
            ...(yield* diffOf(git, worktree)),
            ...(yield* semanticOf(git, worktree)),
          };

      // True when the run was allowed to force-push, or the change holds a
      // merge: only a push from this worktree lands it. False only when Git
      // says it's neither that nor a rebase, which lets it be approved away
      // from this machine; history rewritten without that permission says
      // neither
      const rebased =
        request.force === true
          ? Option.some(true)
          : yield* Effect.all([
              rewrittenSince(git, worktree.path, worktree.base),
              mergedSince(git, worktree.path, worktree.base),
            ]).pipe(
              Effect.option,
              Effect.map(
                Option.flatMap(([rewritten, merged]) =>
                  Result.isSuccess(rewritten) &&
                  !rewritten.success &&
                  Result.isSuccess(merged)
                    ? Option.some(merged.success)
                    : Option.none(),
                ),
              ),
            );

      return {
        repo: worktree.repo,
        branch,
        base: worktree.base,
        commits: result.commits.map((each) => ({
          sha: each.sha,
          subject: each.subject,
          message: each.message,
        })),
        ...body,
        reason: request.why,
        agentSummary: result.summary,
        reviewNotes: verdict.notes,
        worktree: worktree.path,
        machine: current.machine,
        session: conversation.session,
        ...(Option.isSome(rebased) && { rebased: rebased.value }),
        ...(heldBecause !== undefined && { heldBecause }),
        ...(validateCmd !== undefined && { validateCmd }),
      } satisfies ReviewDetail;
    });

    if (found.length > 0 || state.failure !== undefined) {
      const detail = yield* changeDetail();

      const heldOutput = yield* hold(
        request,
        keepOpen,
        "review",
        conversation.session,
        {
          kind: "review",
          title: `Review points: ${request.title}`,
          summary:
            heldBecause === undefined
              ? `Not pushed. The reviewer still raised:\n${points(found)}`
              : [
                  heldBecause,
                  ...(state.checked === undefined ? [] : [state.checked.text]),
                  ...(detail?.rebase === undefined
                    ? []
                    : [Rebase.describe(detail.rebase)]),
                ].join("\n\n"),
          ...(detail === undefined
            ? {
                choices: [
                  { id: "rework", label: "Send back to the builder" },
                  { id: "approve", label: "Approve as it is" },
                  { id: "drop", label: "Drop" },
                ],
                recommendation: "rework",
              }
            : {
                choices: reviewChoices,
                recommendation: "revise-resume",
                detail,
              }),
        },
      );

      return heldReview([heldOutput]);
    }

    const detail = yield* changeDetail();

    const heldOutput = yield* hold(
      request,
      keepOpen,
      "change",
      conversation.session,
      {
        kind: "review",
        title: `Review: ${request.title}`,
        summary:
          heldBecause === undefined
            ? `${result.summary}\n\nNot pushed. ${
                detail?.rebase === undefined
                  ? `Commits:\n${result.commits.map((each) => `- ${each.subject}`).join("\n")}`
                  : Rebase.describe(detail.rebase)
              }`
            : [
                heldBecause,
                ...(state.checked === undefined ? [] : [state.checked.text]),
                ...(detail?.rebase === undefined
                  ? []
                  : [Rebase.describe(detail.rebase)]),
                `The agent's account:\n${result.summary}`,
              ].join("\n\n"),
        ...(detail === undefined
          ? {
              choices: [
                { id: "approve", label: "Approve" },
                { id: "drop", label: "Drop" },
              ],
              recommendation: "approve",
            }
          : {
              choices: reviewChoices,
              recommendation:
                failedCheck === undefined ? "approve" : "revise-resume",
              detail,
            }),
      },
    );

    return heldReview([heldOutput]);
  });

  const settle = Effect.fnUntraced(function* (
    request: AgentRequest,
    workspace: Workspace,
    conversation: Conversation,
    keepOpen: Effect.Effect<void>,
    latest: Latest,
  ) {
    const current = yield* CurrentRun;
    const { parsed } = conversation;

    if (parsed.question !== undefined) {
      const output = yield* hold(
        request,
        keepOpen,
        "question",
        conversation.session,
        yield* asQuestion(parsed.question),
      );

      return restated(parsed.outcome, "held", [
        ...parsed.outcome.outputs,
        output,
      ]);
    }

    switch (request.output) {
      case "findings":
      case "answer":
      case "review":
        return parsed.outcome;

      case "report": {
        const date = DateTime.formatIso(
          DateTime.makeUnsafe(yield* Clock.currentTimeMillis),
        ).slice(0, 10);

        return restated(
          parsed.outcome,
          parsed.outcome.outcome,
          parsed.outcome.outputs.map((output) =>
            Output.guards.Report(output)
              ? Output.cases.Report.make({
                  ...output,
                  id:
                    request.reportId ??
                    `${current.automation}:${slug(output.title) || "report"}:${date}`,
                })
              : output,
          ),
        );
      }

      case "wiki-proposals": {
        const proposals = parsed.proposals ?? [];

        if (proposals.length === 0) return parsed.outcome;

        if (current.hold) {
          const output = yield* hold(
            request,
            keepOpen,
            "wiki",
            conversation.session,
            {
              kind: "output",
              title: `Wiki proposals from ${request.title}`,
              summary: parsed.outcome.findings
                .map((finding) => finding.summary)
                .join("\n"),
              choices: [],
            },
          );

          return restated(parsed.outcome, "held", [output]);
        }

        yield* Effect.forEach(proposals, (proposal) =>
          wiki
            .propose({
              key: `${request.key}:wiki:${proposal.path}#${proposal.heading ?? ""}`,
              path: proposal.path,
              kind: proposal.kind,
              text: proposal.text,
              ...(proposal.heading !== undefined && {
                heading: proposal.heading,
              }),
              why: proposal.why,
              ...(proposal.urgent !== undefined && { urgent: proposal.urgent }),
              by: {
                coordinator: current.coordinator,
                session: conversation.session,
              },
            })
            .pipe(
              Effect.tap(() => runLog.info(`Proposed ${proposal.path}`)),
              Effect.catchTags({
                ProposalInvalid: (error) =>
                  runLog.warn(
                    `The wiki refused the proposal to ${proposal.path}: ${error.message}`,
                  ),
                PageNotFound: () =>
                  runLog.warn(
                    `The wiki refused the proposal to ${proposal.path}: the page isn't there`,
                  ),
              }),
            ),
        );

        return parsed.outcome;
      }

      case "change": {
        const outcome = yield* change(
          request,
          workspace,
          conversation,
          keepOpen,
          latest,
        );

        return outcome;
      }
    }
  });

  /**
   * A session runs in OpenCode's service, where mise refuses a new worktree's
   * config until it's trusted or ignored: a `claude` that's a mise shim exits
   * before its first turn. Trusting lets the config run code, so a foreign
   * checkout is ignored instead.
   */
  const settleMise = (directory: string, foreign: boolean) =>
    Effect.gen(function* () {
      if (foreign)
        yield* git.exec("mise", ["trust", "--ignore", directory], {
          cwd: directory,
        });
      // Subfolders with a config of their own too, which the agent can't trust
      // for itself
      else yield* git.exec("mise", ["trust", "--all"], { cwd: directory });
    }).pipe(Effect.ignore);

  const run = Effect.fn("AgentRun.run")(function* (request: AgentRequest) {
    const current = yield* CurrentRun;

    // A request on a worktree or session of its caller's can't be picked up
    // again by this one: it ends its sessions as it's cut off, as it always has
    const pickable = request.resume === undefined && request.on === undefined;

    const execute = Effect.gen(function* () {
      const earlier = pickable
        ? yield* handoffs.load(current.run.id, request.key)
        : Option.none<Handoffs.Stored>();

      const adopted = Option.isSome(earlier)
        ? yield* workspaces.adopt(earlier.value.workspace).pipe(Effect.option)
        : Option.none<Workspace>();

      // What an earlier attempt left is no use without its workspace: its
      // sessions are ended and the request starts over
      if (Option.isSome(earlier) && Option.isNone(adopted)) {
        yield* runLog.warn(
          "The workspace an earlier attempt left isn't there any more, so this one starts over",
        );

        yield* Effect.forEach(
          Object.values(earlier.value.sessions),
          (each) => end(each.session),
          { discard: true },
        );
        yield* handoffs.drop(current.run.id, request.key);
      }

      const workspace =
        request.resume !== undefined
          ? yield* workspaces.reopen(request.resume.worktree)
          : request.on !== undefined
            ? workspaces.of(request.on)
            : Option.isSome(adopted)
              ? adopted.value
              : yield* workspaces.open({
                  kind: request.workspace,
                  ...(request.repo !== undefined && { repo: request.repo }),
                  ...(request.ref !== undefined && { ref: request.ref }),
                  name: request.key,
                  run: current.run.id,
                });

      // A folder taken up again has had an agent in it, whatever its mark says
      if (request.resume !== undefined || Option.isSome(adopted))
        agentEntered(workspace.path);

      if (workspace.worktree !== undefined) {
        yield* settleMise(workspace.path, request.foreign === true);

        // The pass fails on a folder that keeps changing, so it's left out
        // where the run's agent, or what it started, may be at work: a folder
        // taken up again or a resumed builder's, each passed before it started
        if (request.resume === undefined && Option.isNone(adopted))
          yield* ownFiles(workspace.path).pipe(
            Effect.mapError((error) => failed(error.message)),
          );
      }

      const ledger = pickable
        ? yield* handoffs.ledger(
            current.run.id,
            request.key,
            { kind: workspace.kind, path: workspace.path },
            Option.isSome(adopted) ? earlier : Option.none(),
          )
        : undefined;

      return yield* Effect.scoped(
        Effect.gen(function* () {
          let leaveOpen = false;

          const keepOpen = Effect.suspend(() => {
            leaveOpen = true;

            return workspace.keep;
          });

          // Cut off for a hand-back, the workspace stays for the next attempt
          // and the run is pinned here to pick it up. A lost lease or a
          // failure keeps it too, unpinned: for a retry here to carry on in.
          // A success, a held item (whose workspace it then is) and a cancel
          // drop the record
          if (ledger !== undefined)
            yield* Effect.addFinalizer((exit) =>
              Effect.gen(function* () {
                if (Exit.isFailure(exit) && (yield* handedBack(exit.cause))) {
                  yield* workspace.keep;
                  yield* Effect.flatMap(HandBack, (state) => state.leftWork);

                  return;
                }

                if (
                  Exit.isFailure(exit) &&
                  !leaveOpen &&
                  (!Cause.hasInterrupts(exit.cause) ||
                    (yield* Effect.flatMap(
                      HandBack,
                      (state) => state.leaseLost,
                    )))
                )
                  return yield* workspace.keep;

                yield* handoffs.drop(current.run.id, request.key);
              }).pipe(Effect.ignoreCause),
            );

          const standing = yield* standingFor(request);

          // Once it's pushed, the builder is only read or sent back, never
          // started again: converse would start a new one for a session that's
          // gone, in the worktree that holds the fix
          const built = ledger?.progress().built;

          const conversation =
            built !== undefined
              ? {
                  session: built.session,
                  text: built.text,
                  parsed: { outcome: built.outcome },
                }
              : request.resume === undefined
                ? yield* converse(
                    {
                      key: request.key,
                      role: request.role,
                      prompt: request.prompt,
                      contract: request.output,
                      title: request.title,
                      why: request.why,
                      findings: request.findings,
                      edits: request.edits,
                      minutes: minutesFor(request.role, request.minutes),
                      standing,
                      ...(request.checks !== undefined && {
                        checks: request.checks,
                      }),
                      ...(request.closing !== undefined && {
                        closing: request.closing,
                      }),
                    },
                    workspace,
                  )
                : yield* resumed(request, request.resume.session, workspace);

          yield* Effect.addFinalizer((exit) =>
            Effect.gen(function* () {
              // A resumed session is the held item's, which stays open until
              // its change lands: a hand-back leaves it as it is
              if (
                request.resume !== undefined &&
                Exit.isFailure(exit) &&
                (yield* handedBack(exit.cause))
              )
                return;

              if (!leaveOpen)
                yield* endConversationOn(
                  request.key,
                  conversation.session,
                  exit,
                );
            }),
          );

          const latest: Latest = { text: conversation.text };

          const outcome = yield* settle(
            request,
            workspace,
            conversation,
            keepOpen,
            latest,
          );

          yield* runLog.info(`Done: ${outcome.outcome}`);

          return {
            outcome,
            text: latest.text,
            session: conversation.session,
            ...(workspace.worktree !== undefined && {
              worktree: workspace.worktree,
            }),
            ...(latest.review !== undefined && { review: latest.review }),
          } satisfies AgentResult;
        }).pipe(Effect.provideService(Tracking, ledger)),
      );
    });

    const result = yield* request.push === "caller"
      ? execute
      : Effect.scoped(execute);

    return result;
  });

  return AgentRun.of({ run });
});

export const layer = Layer.effect(AgentRun, make);

/**
 * A worker without OpenCode: no agent runs here. The server places agent
 * steps only on machines with a session runner, so this is never reached in
 * practice.
 */
export const layerNone = Layer.succeed(
  AgentRun,
  AgentRun.of({
    run: () => Effect.fail(failed("There's no OpenCode on this worker")),
  }),
);
