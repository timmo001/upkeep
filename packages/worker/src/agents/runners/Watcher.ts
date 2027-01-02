/**
 * The relay: the worker's side of what a session is doing. A pass (Effect
 * `Clock`) reads the sessions OpenCode has here and their pending
 * permissions and questions, and `watch.ts` decides what changed: it tells
 * the server (`sessions.observe`), puts a renamed title back (only on a
 * session Upkeep started, never on a child that inherited its parent's
 * marking), holds a permission for him as soon as it sees one pending
 * (`held.hold`, keyed by the
 * session and the permission, with its last summary line `Permission <id>`
 * so a restarted worker finds what it already held). Every request, in any
 * session, is also followed to how it ended (`Permissions.ts`), which closes
 * its card. A pass runs every 15 seconds, and soon after each event on
 * OpenCode's one event stream (across sessions) that a pass would see
 * something new in: events that come together share one pass, and passes
 * never overlap. `active` is read once a pass, so idle is only said after a
 * reading of the session's own, with a transcript that shows its turn is over
 * (`turnOver`). A session the server doesn't know yet, such as one just
 * made whose start hasn't returned, costs one call to the server (never one
 * to OpenCode) and is looked at again every pass while it was updated in the
 * last two minutes, every five while it's still live (running, or updated in
 * the last half hour), and not at all once it's idle and old, until it's
 * updated or runs again. A session linked on this machine that OpenCode doesn't
 * list, on the first pass and every five minutes after, is asked about too, at
 * the end of the pass, so one whose server has gone ends; a server that can't
 * list them is warned about and asked again five minutes later. When OpenCode
 * restarts (its registration changes) or is lost and found again, a session that was running and isn't now was cut
 * off mid-turn: it's told once to carry on, and when that fails the server is
 * told, which says so to its coordinator or the user. A new service also
 * stopped every background command the old one ran, and no result comes for
 * those, so each session still waiting on one is told. A working session's
 * running scripts are looked at too, and a stuck one (`script.ts`) is
 * reported, after a second look, for the server to stop. His answers arrive through `held.changes`: allow once
 * replies `once`, allow always and allow for reply `always` (the coordinator
 * makes the scope's change when Sessions wakes it), deny replies `reject`;
 * a reply to a prompt that's gone is ignored, and one that couldn't reach
 * OpenCode is tried again on the next pass. The card of an agent's own
 * `gh.pr_create` or `gh.pr_edit` is held apart from the pass, once GitHub has
 * been read for it, and a rejection of one carries the user's words.
 */
import type { HeldId } from "@upkeep/api/ids";
import { SessionId } from "@upkeep/api/ids";
import {
  type Held,
  noAnswer,
  type PermissionCall,
  replyFor,
  type ReviewDetail,
} from "@upkeep/api/held/Schema";
import {
  permissionContext,
  permissionSummary,
  permissionTitle,
  pullCallOf,
} from "@upkeep/api/held/permission-format";
import { callCard, sentBack } from "@upkeep/api/held/pull";
import { redactSecrets } from "@upkeep/api/held/redact";
import { Service as HeldService } from "@upkeep/api/held/Service";
import { Service as SessionsService } from "@upkeep/api/sessions/Service";
import { OpenCode, type SessionError } from "@upkeep/opencode-client/Client";
import * as Registration from "@upkeep/opencode-client/Registration";
import type * as Wire from "@upkeep/opencode-client/Schema";
import {
  Clock,
  DateTime,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Queue,
  Schedule,
  Schema,
  Semaphore,
  Stream,
  Struct,
} from "effect";
import { Unauthorized } from "@upkeep/api/infra/Schema";
import { Guard } from "../../cutoff/Guard.ts";
import { archiveHere, whoseOf } from "../../cutoff/whose.ts";
import * as Git from "../../checkouts/Git.ts";
import { gatherCall } from "../../checkouts/pull.ts";
import { repoOfRemote } from "../../moves/remote.ts";
import {
  GitHubAccess,
  layer as layerAccess,
  layerGh,
} from "../../runtime/GitHub.ts";
import { Identity } from "../../runtime/Hello.ts";
import { make as makePermissions, spokenFor } from "./Permissions.ts";
import { markingOfSession } from "./meta.ts";
import { failureOf } from "./failure.ts";
import { look, type Scripts } from "./script.ts";
import {
  activityOf,
  backgroundFor,
  decide,
  empty,
  measuredStep,
  type Memory,
  type Pending,
  type Seen,
  shareOf,
  shellsOut,
  stoppedText,
  turnOver,
} from "./watch.ts";

export const every = Duration.seconds(15);

/** How often the models are read again for one the list doesn't hold. */
export const modelsAgain = Duration.minutes(10);

/** How long after the first event of a burst the pass it asks for waits, so the rest of the burst shares it. */
export const gather = Duration.millis(250);

/** The events that change what a pass would see: a permission or question asked or answered, a turn started or ended, a session archived. */
export const changes = [
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.idle",
  "session.archived",
  "session.deleted",
  "location.shutdown",
] as const;

/**
 * How long after a session's own last update (its `updated` time, or
 * `created` when it has none) the server may still be about to learn of it, so
 * it's looked at again every pass. The clock is the session's, not the
 * worker's, so a restarted worker doesn't treat every old session as new.
 */
export const learnWithin = Duration.minutes(2);

/** How often a session the server still doesn't know is looked at again after that, while it's still live. */
export const lookAgainEvery = Duration.minutes(5);

/**
 * How long after its last update an idle session the server doesn't know is
 * still worth looking at. Half an hour covers a person pausing over a prompt
 * or a long build between turns; a session left alone longer isn't being
 * worked, and costs nothing per pass. A running session is always live, and
 * anything that wakes an old one moves its updated time back inside, so it's
 * picked up on the next pass.
 */
export const liveWithin = Duration.minutes(30);

const decodeSession = Schema.decodeUnknownSync(SessionId);

/** What a turn that OpenCode's restart cut off is told, once. */
export const nudgeText =
  "OpenCode restarted while you were working, and the turn you were in was cut off. Carry on from where you were.";

const promptLine = (request: Wire.PermissionRequest) => {
  const message = request.message?.trim();

  return redactSecrets(
    message === undefined || message === ""
      ? [request.action, ...request.resources].join(" ")
      : message,
  );
};

/** Where an older worker kept a held permission's id. */
const lastLine = /(?:^|\n)Permission (\S+)\s*$/;

const keyOf = (session: string, permission: string) =>
  `permission:${session}:${permission}`;

interface Hold {
  readonly session: string;
  readonly permission: string;
}

/** What a denied agent is told, so it leaves that step out and finishes its turn. */
const denied = (answer: Held["answer"]) => {
  // Upkeep's own words say it all
  if (answer?.standing === noAnswer) return answer.text;

  const who = answer?.decidedBy === undefined ? "The user" : "Your coordinator";
  const words = answer?.text?.trim();

  return `${who} denied this${words ? `: ${words}` : "."}\nLeave that step out and carry on with the rest of your task.`;
};

export const make = Effect.gen(function* () {
  const oc = yield* OpenCode;
  const guard = yield* Guard;
  const sessions = yield* SessionsService;
  const held = yield* HeldService;
  const identity = yield* Identity;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const memories = new Map<string, Memory>();
  // Sessions the server doesn't know: the session's time when last missed,
  // and when to look again (never, until its time moves or it runs)
  const unknown = new Map<string, { stamp: number; next: number }>();
  // What each session's last context read was made at: its newest finished
  // step while it works, else its time, so it's read again only once that moves
  const contextAt = new Map<string, number>();
  const holds = new Map<HeldId, Hold>();
  const git = yield* Git.make;
  const github = yield* Effect.serviceOption(GitHubAccess);
  // Cards still waiting on GitHub, held by `cards`
  const pulls = yield* Queue.unbounded<Effect.Effect<void>>();

  const gathered = (call: PermissionCall) =>
    Option.match(github, {
      onNone: () =>
        Effect.succeed({
          card: Struct.assign(callCard(call), {
            noDiff: "There's no diff to show: this worker can't read GitHub",
          }),
          commits: [],
          diff: "",
        }),
      onSome: (access) =>
        gatherCall(call).pipe(Effect.provideService(GitHubAccess, access)),
    });

  /**
   * Reads the pull request's change, then holds its card while its prompt still
   * waits: `plain` when the server refuses one that carries the pull request.
   */
  const holdPull = (
    session: string,
    permission: string,
    call: PermissionCall,
    hold: (detail: ReviewDetail) => Effect.Effect<boolean, unknown>,
    plain: Effect.Effect<boolean, unknown>,
  ) =>
    Effect.gen(function* () {
      const { card, commits, diff } = yield* gathered(call);

      yield* Effect.gen(function* () {
        const waiting = yield* oc
          .permissions(session)
          .pipe(Effect.catchTag("SessionGone", () => Effect.succeed([])));

        if (!waiting.some((each) => each.id === permission)) return true;

        return yield* hold({
          repo: card.repo,
          branch: card.branch || card.base,
          base: card.mergeBase ?? card.base,
          commits,
          patch: diff,
          ...(diff !== "" && { diff }),
          pull: card,
          machine: identity.machine,
        }).pipe(
          // An older server takes no pull request, and a request is never lost.
          // One that can't be reached is no refusal, so it's tried again
          Effect.catchDefect((defect) =>
            defect instanceof Unauthorized
              ? Effect.logWarning(
                  `The server refused ${session}'s pull request, so it's held as a plain card: ${defect.message}`,
                ).pipe(Effect.andThen(plain))
              : Effect.die(defect),
          ),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Couldn't hold ${session}'s pull request, so it's tried again`,
            cause,
          ).pipe(Effect.as(false)),
        ),
        Effect.repeat({
          schedule: Schedule.spaced(every),
          until: (done) => done,
        }),
      );
    });

  /** Holds each waiting card side by side. */
  const cards = Stream.fromQueue(pulls).pipe(
    Stream.mapEffect((card) => card, {
      concurrency: "unbounded",
      unordered: true,
    }),
    Stream.runDrain,
  );

  // What Git says of a folder; nothing when it isn't one, or there's no Git
  const ask = (directory: string, args: ReadonlyArray<string>) =>
    git.attempt(args, { cwd: directory }).pipe(
      Effect.map((out) => (out.exitCode === 0 ? out.stdout : undefined)),
      Effect.orElseSucceed(() => undefined),
    );

  // The one repository a push to origin goes to, `insteadOf` and all; nothing
  // when there's more than one, or config picks what's pushed or where
  const pushRepositoryOf = Effect.fnUntraced(function* (directory: string) {
    const urls = yield* ask(directory, [
      "remote",
      "get-url",
      "--push",
      "--all",
      "origin",
    ]);

    const set = yield* ask(directory, [
      "config",
      "--get-regexp",
      "^(remote\\.origin\\.(push|mirror)|remote\\.pushdefault|branch\\..*\\.pushremote)$",
    ]);

    const branch = yield* ask(directory, [
      "symbolic-ref",
      "--quiet",
      "--short",
      "HEAD",
    ]);

    const tracks =
      branch === undefined
        ? undefined
        : yield* ask(directory, [
            "config",
            "--get",
            `branch.${branch.trim()}.remote`,
          ]);

    const repositories = new Set(urls?.trim().split(/\r?\n/).map(repoOfRemote));

    return set === undefined &&
      (tracks === undefined || tracks.trim() === "origin") &&
      repositories.size === 1
      ? [...repositories][0]
      : undefined;
  });

  const permissions = makePermissions({
    oc,
    held,
    machine: identity.machine,
    pushRepositoryOf,
    repositoryOf: (directory) =>
      ask(directory, ["remote", "get-url", "origin"]).pipe(
        Effect.map((origin) =>
          origin === undefined ? undefined : repoOfRemote(origin),
        ),
      ),
    rootOf: (directory) =>
      ask(directory, ["rev-parse", "--show-toplevel"]).pipe(
        Effect.map((top) => top?.replace(/\r?\n$/, "")),
      ),
  });

  // Which OpenCode service the last pass saw, and whether a call since lost it
  let service: string | undefined;
  let lost = false;
  // Sessions nudged after a restart and not seen running since
  const nudged = new Set<string>();

  // Sessions not yet asked about background commands a restart stopped
  const cut = new Set<string>();
  // What each session's running scripts were last seen doing
  const scripts = new Map<string, Scripts>();
  // The models OpenCode serves, for their windows, and when they were last asked for
  let served: ReadonlyArray<Wire.ModelEntry> | undefined;
  let servedAt = Number.NEGATIVE_INFINITY;
  let rebuilt = false;

  const serviceNow = Registration.read.pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.map((found) => `${found.id ?? ""}/${found.pid ?? ""}`),
    Effect.orElseSucceed((): string | undefined => undefined),
  );

  /**
   * The newest messages, back to the reply being written: any number can wait
   * behind it while its script runs. Four reach past a reply just begun, its
   * prompt and the last turn's end to the step before them.
   */
  const recent = Effect.fnUntraced(function* (session: string) {
    const messages: Array<Wire.MessageInfo> = [];
    let cursor: string | undefined;

    do {
      const page = yield* oc.messages(session, {
        order: "desc",
        limit: 4,
        cursor,
      });

      messages.push(...page.messages);
      cursor = page.messages.length === 0 ? undefined : page.next;
    } while (
      cursor !== undefined &&
      !messages.some((message) => message.type === "assistant")
    );

    return messages;
  });

  /** A model's token limits: the list is read once, and again only for a model it doesn't hold, or from a new service. A read that fails waits as long as one that didn't. */
  const limitOf = Effect.fnUntraced(function* (model: {
    readonly providerID: string;
    readonly id: string;
  }) {
    const find = () =>
      served?.find(
        (entry) =>
          entry.providerID === model.providerID &&
          (entry.id ?? entry.modelID) === model.id,
      );

    const now = yield* Clock.currentTimeMillis;

    if (
      find() === undefined &&
      now - servedAt >= Duration.toMillis(modelsAgain)
    ) {
      servedAt = now;
      served = yield* oc.catalog();
    }

    return find()?.limit;
  });

  /** Reports a script that's stuck, after a second look: it may have ended, or be asking now. */
  const lookForStuck = Effect.fnUntraced(function* (
    session: string,
    messages: ReadonlyArray<Wire.MessageInfo>,
  ) {
    const before: Scripts = scripts.get(session) ?? new Map();
    const first = look(before, messages, yield* Clock.currentTimeMillis);

    if (first.stuck.length === 0) {
      scripts.set(session, first.scripts);

      return;
    }

    const asking =
      (yield* oc.permissions(session)).length +
      (yield* oc.forms(session)).length;

    const newest = yield* recent(session);
    const again = look(before, newest, yield* Clock.currentTimeMillis);

    if (asking > 0) {
      scripts.delete(session);

      return;
    }

    scripts.set(session, again.scripts);

    const found = again.stuck[0];

    if (found === undefined) return;

    yield* sessions
      .scriptStuck({
        session: decodeSession(session),
        script: found.script,
        seen: found.seen,
      })
      .pipe(
        Effect.timeout("1 minute"),
        Effect.catchCause((cause) =>
          Effect.logWarning(
            `Couldn't report ${session}'s stuck script`,
            cause,
          ).pipe(
            // It wasn't heard, so it's still to be reported
            Effect.andThen(
              Effect.sync(() => {
                const script = again.scripts.get(found.script);

                if (script === undefined) return;

                const { reported: _, ...rest } = script;
                const was = before.get(found.script)?.reported;

                scripts.set(
                  session,
                  new Map(again.scripts).set(found.script, {
                    ...rest,
                    ...(was !== undefined && { reported: was }),
                  }),
                );
              }),
            ),
          ),
        ),
      );
  });

  let resumed = false;
  let unresumed = false;

  // Sessions with a request from before this worker started, not yet looked at
  const waiting = new Set<string>();

  // The requests still open from before this worker started. Apart from the
  // cards, and nothing waits on it: a server older than the worker has no
  // records, and its prompts still need their cards and their answers
  const resume = held.records({ open: true, machine: identity.machine }).pipe(
    Effect.map((records) => {
      for (const record of records) {
        permissions.resume(record);
        waiting.add(record.session);
      }

      resumed = true;
    }),
    Effect.catchCause((cause) => {
      // Said once, as it's tried again on every pass
      if (unresumed) return Effect.void;

      unresumed = true;

      return Effect.logWarning(
        "Couldn't read the open permission requests",
        cause,
      );
    }),
  );

  // What was open before this worker started: the cards
  const rebuild = held.list({ kinds: ["permission"], states: ["open"] }).pipe(
    Effect.map((items) => {
      for (const item of items) {
        const session = item.about.session;

        const permission =
          item.permission?.id ?? lastLine.exec(item.summary)?.[1];

        if (session !== undefined && permission !== undefined)
          holds.set(item.id, { session, permission });
      }

      rebuilt = true;
    }),
  );

  const memoryOf = (session: string): Memory =>
    memories.get(session) ?? {
      ...empty,
      held: new Set(
        [...holds.values()].flatMap((hold) =>
          hold.session === session ? [hold.permission] : [],
        ),
      ),
    };

  const seenOf = Effect.fnUntraced(function* (
    session: string,
    listed: Wire.SessionInfo | undefined,
    active: boolean,
    readContext: boolean,
  ) {
    const found: Wire.SessionInfo | undefined =
      listed ??
      (yield* oc
        .get(session)
        .pipe(
          Effect.catchTag("SessionGone", () =>
            Effect.succeed<Wire.SessionInfo | undefined>(undefined),
          ),
        ));

    if (found === undefined)
      return {
        title: "",
        directory: "",
        wanted: undefined,
        archived: true,
        active: false,
        permissions: [],
        forms: [],
      } satisfies Seen;

    const archived = found.time.archived !== undefined;

    const gone = <A>(effect: Effect.Effect<A, SessionError>) =>
      effect.pipe(
        Effect.catchTag("SessionGone", () =>
          Effect.succeed<ReadonlyArray<never>>([]),
        ),
      );

    const permissionsPending = archived
      ? []
      : yield* gone(oc.permissions(session)).pipe(
          Effect.tap((all) =>
            Effect.forEach(all, (request) => permissions.see(request), {
              discard: true,
            }),
          ),
          Effect.map((all) =>
            all.map((request): Pending => ({
              id: request.id,
              title: promptLine(request),
              request,
            })),
          ),
        );

    const forms = archived
      ? []
      : yield* gone(oc.forms(session)).pipe(
          Effect.map((all) =>
            all.map((form): Pending => ({ id: form.id, title: form.title })),
          ),
        );

    const quiet = <A>(effect: Effect.Effect<A, SessionError>) =>
      effect.pipe(
        Effect.map((found): A | undefined => found),
        Effect.catchTags({
          SessionGone: () => Effect.succeed<A | undefined>(undefined),
          OpenCodeRejected: () => Effect.succeed<A | undefined>(undefined),
        }),
      );

    const working =
      active &&
      !archived &&
      permissionsPending.length === 0 &&
      forms.length === 0;

    // The newest messages hold the tool it's in and the share of its window
    // used: read while it works, when first seen, once when a turn has ended,
    // and again whenever OpenCode's updated time has moved since the last read,
    // so an idle session costs no call between turns
    const stamp = found.time.updated ?? found.time.created;

    const reading =
      !archived && (working || readContext || contextAt.get(session) !== stamp);

    const messages = reading ? ((yield* quiet(recent(session))) ?? []) : [];

    const activity = working ? activityOf(messages) : undefined;

    // A session that's stopped or asking starts its scripts' clocks again
    if (working)
      yield* lookForStuck(session, messages).pipe(
        Effect.catchTag("SessionGone", () => Effect.void),
      );
    else scripts.delete(session);

    // Worked out here: asking OpenCode for it rebuilds the session's whole
    // context, which holds up everything else it serves. It's the share of the
    // model the session is on now, which a switch moves before its next step
    const step = measuredStep(messages);

    const contextPct =
      step === "compacted"
        ? 0
        : step &&
          shareOf(
            step.prompt,
            yield* quiet(limitOf(found.model ?? step.model)),
          );

    if (reading) contextAt.set(session, stamp);

    return {
      title: found.title ?? "",
      directory: found.location.directory,
      // A child's marking is its parent's, copied, so its title isn't Upkeep's to put back
      wanted: Option.getOrUndefined(markingOfSession(found))?.title,
      archived,
      active,
      permissions: permissionsPending,
      forms,
      ...(activity !== undefined && { activity }),
      ...(contextPct !== undefined && { contextPct }),
    } satisfies Seen;
  });

  /**
   * What a prompt asks, read once when it's held: the newest messages hold
   * the call that raised it, what the agent last said and what it just did.
   */
  const read = Effect.fnUntraced(function* (
    session: string,
    request: Wire.PermissionRequest,
    sessionTitle: string,
    directory: string,
  ) {
    return permissionContext({
      request,
      messages: yield* spokenFor(oc, session, request.source?.messageID),
      sessionTitle,
      // The server puts the machine's name here, which only it knows
      machine: identity.machine,
      directory,
    });
  });

  /** The background commands of a session that stopped with the service that ran them. */
  const stoppedIn = Effect.fnUntraced(function* (
    session: string,
    directory: string,
    now: number,
  ) {
    const page = yield* oc
      .messages(session, { order: "desc", limit: 100 })
      .pipe(
        Effect.catchTag("SessionGone", () => Effect.succeed({ messages: [] })),
      );

    const out = shellsOut(page.messages, now);

    if (out.length === 0) return out;

    // One the new service runs isn't stopped
    const running = yield* oc
      .shells(directory)
      .pipe(Effect.orElseSucceed(() => []));

    return out.filter((shell) => !running.some((each) => each.id === shell.id));
  });

  /** The title of the agent a subagent works for, past any subagents between. */
  const agentOver = Effect.fnUntraced(function* (parent: string) {
    let id = parent;

    for (let depth = 0; depth < 4; depth++) {
      const found = yield* oc.get(id).pipe(
        Effect.catchTags({
          SessionGone: () => Effect.succeed(undefined),
          OpenCodeRejected: () => Effect.succeed(undefined),
        }),
      );

      if (found === undefined) return undefined;

      if (found.parentID === undefined || found.parentID === null)
        return (
          Option.getOrUndefined(markingOfSession(found))?.title ?? found.title
        );

      id = found.parentID;
    }

    return undefined;
  });

  /**
   * The server doesn't know this session. Just after one is made that's usual,
   * so a recently updated session is looked at again every pass, a live one
   * now and then, and an idle old one not at all until its time moves.
   */
  const miss = (session: string, stamp: number, active: boolean, now: number) =>
    Effect.sync(() => {
      const age = now - stamp;

      unknown.set(session, {
        stamp,
        next:
          age < Duration.toMillis(learnWithin)
            ? now
            : active || age < Duration.toMillis(liveWithin)
              ? now + Duration.toMillis(lookAgainEvery)
              : Number.POSITIVE_INFINITY,
      });
      memories.delete(session);
    });

  const watchOne = Effect.fnUntraced(function* (
    session: string,
    listed: Wire.SessionInfo | undefined,
    active: boolean,
    now: number,
    restarted: boolean,
  ) {
    // Stopped for a lost link: nothing is made of it looking idle
    if (yield* guard.quiet(session, listed?.parentID ?? undefined, active))
      return;

    const missed = unknown.get(session);

    const stamp =
      listed === undefined ? now : (listed.time.updated ?? listed.time.created);

    if (
      missed !== undefined &&
      missed.stamp === stamp &&
      missed.next > now &&
      !(active && missed.next === Number.POSITIVE_INFINITY)
    )
      return;

    const before = memoryOf(session);

    // One server call tells whether it's worth asking OpenCode anything
    // about a session not seen yet
    if (before.observed === undefined) {
      const known = yield* sessions
        .ownerOf({ session: decodeSession(session) })
        .pipe(
          Effect.as(true),
          Effect.catchTag("SessionNotFound", () => Effect.succeed(false)),
        );

      if (!known) {
        yield* miss(session, stamp, active, now);

        return;
      }
    }

    let seen = yield* seenOf(
      session,
      listed,
      active,
      before.observed === undefined || before.observed.state === "running",
    );

    let decision = decide(before, seen, restarted);
    let unsure = false;

    // `active` was read once, before the pass looked at anyone, and a session
    // may have started since: idle is said, and a nudge sent, only on a reading
    // of its own
    const turned =
      decision.observe?.state === "idle" && before.observed?.state !== "idle";

    if (!seen.active && (turned || decision.nudge)) {
      if ((yield* oc.active()).includes(session)) {
        seen = { ...seen, active: true };
        decision = decide(before, seen, restarted);
      } else if (!decision.nudge) {
        const page = yield* oc
          .messages(session, { order: "desc", limit: 8 })
          .pipe(
            Effect.catchTag("SessionGone", () =>
              Effect.succeed({ messages: [] }),
            ),
          );

        unsure = !turnOver(page.messages, before.observed !== undefined);
      }
    }

    let next = decision.memory;
    let observing = decision.observe;

    // Not over as far as OpenCode shows: looked at again next pass
    if (unsure) {
      observing = undefined;
      next = { ...next, observed: before.observed };
      unknown.delete(session);
    }

    if (seen.active) nudged.delete(session);

    // A background command a restart stopped sends no result, so its session
    // is told, or it waits for one
    const stopped =
      cut.has(session) && !seen.archived
        ? yield* stoppedIn(session, seen.directory ?? "", now)
        : [];

    const nudging = decision.nudge && !nudged.has(session);

    if (nudging || stopped.length > 0) {
      const whose = yield* whoseOf(sessions, identity.machine, session);

      // Another machine's now, or a move has it: it isn't carried on here
      if (whose === "gone") {
        yield* archiveHere(oc, session);

        return;
      }

      if (whose === "arriving") return;

      if (whose === "leaving" || whose === "cant")
        return yield* guard.hold(session);

      const failed = yield* Effect.gen(function* () {
        // The last one wakes it, unless the nudge does
        for (const [index, shell] of stopped.entries())
          yield* oc.notice(
            session,
            stoppedText(shell),
            !nudging && index === stopped.length - 1,
          );

        if (nudging) yield* oc.prompt(session, nudgeText);
      }).pipe(
        Effect.as(undefined),
        Effect.catch((error) =>
          Effect.succeed(
            `${error._tag}${"message" in error ? `: ${error.message}` : ""}`,
          ),
        ),
      );

      if (failed === undefined) {
        // Carrying on: the server hears of it when the session stops, not of the gap
        nudged.add(session);
        observing = undefined;
        next = { ...next, observed: before.observed };
      } else {
        yield* sessions
          .nudgeFailed({ session: decodeSession(session), error: failed })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning(
                `Couldn't report ${session}'s failed nudge`,
                cause,
              ),
            ),
          );
      }
    }

    cut.delete(session);

    if (observing !== undefined) {
      const observed = observing;

      const ok = yield* sessions
        .observe({
          session: decodeSession(session),
          state: observed.state,
          ...(observed.until !== undefined && { until: observed.until }),
          ...(observed.title !== "" && { title: observed.title }),
          ...(observed.activity !== undefined && {
            activity: observed.activity,
          }),
          ...(observed.contextPct !== undefined && {
            contextPct: observed.contextPct,
          }),
        })
        .pipe(
          Effect.as(true),
          Effect.catchTag("SessionNotFound", () =>
            miss(session, stamp, active, now).pipe(Effect.as(undefined)),
          ),
          // Refused as another machine's: asked whose it is
          Effect.catchDefect((defect) =>
            defect instanceof Unauthorized
              ? whoseOf(sessions, identity.machine, session).pipe(
                  Effect.tap((whose) =>
                    whose === "gone" ? archiveHere(oc, session) : Effect.void,
                  ),
                  Effect.as(undefined),
                )
              : Effect.die(defect),
          ),
        );

      if (ok === undefined) return;

      unknown.delete(session);
    }

    if (decision.retitle !== undefined)
      yield* oc
        .update(session, { title: decision.retitle })
        .pipe(Effect.ignore);

    for (const permission of decision.hold) {
      // One a lasting answer has allowed needs no card
      if (permissions.allowed(permission.id)) continue;

      const owner = yield* sessions
        .ownerOf({ session: decodeSession(session) })
        .pipe(Effect.option);

      if (Option.isNone(owner)) permissions.cardless(permission.id);

      const parent = permissions.parentOf(permission.id);

      const title =
        parent === undefined
          ? (seen.wanted ?? (seen.title || "A session"))
          : `Subagent of ${(yield* agentOver(parent)) || "a session"}`;

      const asked =
        Option.isNone(owner) || permission.request === undefined
          ? undefined
          : yield* read(
              session,
              permission.request,
              title,
              seen.directory ?? "",
            );

      // The card names the project too, which only this machine can read
      const repository = permissions.repositoryFor(permission.id);

      const context =
        asked === undefined || repository === undefined
          ? asked
          : Struct.assign(asked, { repository });

      const card = (detail?: ReviewDetail, shown = context) =>
        Option.isNone(owner)
          ? Effect.succeed(false)
          : held
              .hold({
                key: keyOf(session, permission.id),
                kind: "permission",
                coordinator: owner.value.coordinator,
                ...(shown === undefined
                  ? {
                      title: `${title} asks: ${permission.title}`,
                      summary: `${permission.title}\nPermission ${permission.id}`,
                    }
                  : {
                      title: permissionTitle(shown),
                      summary: permissionSummary(shown),
                      permission: shown,
                    }),
                ...(detail !== undefined && { detail }),
                choices: [],
                about: { session: decodeSession(session) },
                urgent: true,
              })
              .pipe(
                Effect.map((made) => {
                  holds.set(made.id, { session, permission: permission.id });

                  return true;
                }),
              );

      const request = permission.request;
      const call = request === undefined ? undefined : pullCallOf(request);

      // Its card waits on GitHub, which nothing else waits for
      if (request !== undefined && call !== undefined && Option.isSome(owner)) {
        // Today's card, with the call's own words, and still only the user's
        const plain = read(
          session,
          Struct.assign(request, {
            metadata: Struct.omit(request.metadata ?? {}, ["call"]),
          }),
          title,
          seen.directory ?? "",
        ).pipe(
          Effect.flatMap((today) =>
            card(
              undefined,
              Struct.assign(today, {
                required: true,
                ...(repository !== undefined && { repository }),
              }),
            ),
          ),
        );

        yield* Queue.offer(
          pulls,
          holdPull(session, permission.id, call, card, plain),
        );
      } else if (!(yield* card())) {
        const withheld = new Set(next.held);

        withheld.delete(permission.id);
        next = { ...next, held: withheld };
      }
    }

    if (
      next.observed?.state === "ended" &&
      decision.observe !== undefined &&
      next.held.size === 0
    )
      memories.delete(session);
    else memories.set(session, next);
  });

  const applying = new Set<HeldId>();

  /** His answer to a held permission, applied to the prompt. */
  const reply = Effect.fnUntraced(function* (item: Held) {
    const hold = holds.get(item.id);

    if (hold === undefined || item.state === "open") return;

    // Closed without an answer for the prompt, or answered in OpenCode itself
    if (item.state !== "answered" || item.answer?.from === "opencode") {
      holds.delete(item.id);

      return;
    }

    const decision = replyFor(item.answer?.choice);

    if (decision === undefined) return;

    // A pull request sent back takes the user's words to the agent; any other
    // denial takes words too, as OpenCode ends the turn on a rejection without
    const words =
      decision !== "reject"
        ? undefined
        : item.permission?.pull === true
          ? sentBack(item.answer)
          : denied(item.answer);

    yield* oc
      .replyPermission(hold.session, hold.permission, decision, words)
      .pipe(
        Effect.tap(() =>
          Effect.sync(() => permissions.sent(hold.permission, decision)),
        ),
        Effect.catchTags({
          SessionGone: () => Effect.void,
          OpenCodeRejected: () => Effect.void,
        }),
        Effect.tap(() => Effect.sync(() => holds.delete(item.id))),
        Effect.catchTag("OpenCodeUnavailable", () => Effect.void),
      );
  });

  /** One answer at a time: `listen` and a pass can see the same one. */
  const apply = (item: Held) =>
    Effect.suspend(() => {
      if (applying.has(item.id)) return Effect.void;

      applying.add(item.id);

      return reply(item).pipe(
        Effect.ensuring(Effect.sync(() => applying.delete(item.id))),
      );
    });

  const passing = yield* Semaphore.make(1);

  const answer = (id: HeldId) =>
    held.get({ held: id }).pipe(
      Effect.flatMap(apply),
      Effect.catchTag("HeldNotFound", () =>
        Effect.sync(() => holds.delete(id)),
      ),
    );

  // When the server was last asked for this machine's linked sessions
  let linksCheckedAt = Number.NEGATIVE_INFINITY;

  /**
   * Sessions linked on this machine that OpenCode doesn't list, such as one
   * whose own server has gone, so it's asked about each and they can end. Only
   * a session Upkeep didn't start has no list, so its own aren't among them.
   */
  const unlistedLinks = Effect.fnUntraced(function* (
    looked: ReadonlySet<string>,
    now: number,
  ) {
    if (now - linksCheckedAt < Duration.toMillis(lookAgainEvery)) return [];

    linksCheckedAt = now;

    const live = yield* sessions
      .list({
        machine: identity.machine,
        states: ["running", "waiting", "idle", "compacting"],
      })
      .pipe(
        Effect.timeout("10 seconds"),
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "Couldn't list this machine's linked sessions",
            cause,
          ).pipe(Effect.as([])),
        ),
      );

    return live.flatMap((session) =>
      session.models === undefined &&
      now - DateTime.toEpochMillis(session.startedAt) >
        Duration.toMillis(learnWithin) &&
      !looked.has(session.id)
        ? [session.id]
        : [],
    );
  });

  /** One look at every session, and at the answers waiting to be applied; one at a time. */
  const pass = passing.withPermits(1)(
    Effect.gen(function* () {
      // Nothing is nudged or observed until the sessions here have been
      // checked since the link came back
      if (!(yield* guard.isSettled)) return;

      if (!resumed) yield* resume;

      if (!rebuilt) yield* rebuild;

      const now = yield* Clock.currentTimeMillis;
      const listed = yield* oc.list();
      const running = new Set(yield* oc.active());
      const current = yield* serviceNow;

      // The service is new when its registration changed, or when a call lost
      // it and it's back; a turn running then was cut off
      const restarted =
        lost ||
        (current !== undefined && service !== undefined && current !== service);

      // Only a new service ended what was open, not a call that lost it
      const renewed =
        current !== undefined && service !== undefined && current !== service;

      lost = false;
      service = current ?? service;

      if (restarted) {
        served = undefined;
        servedAt = Number.NEGATIVE_INFINITY;
      }

      // Every session OpenCode has here, not only the ones Upkeep marked: a
      // session linked from the plugin, or a subagent, has none
      const byId = new Map(listed.map((info) => [info.id, info] as const));

      // A new service stopped every background command the old one ran. A
      // subagent's went back to its parent, so it waits on none
      if (renewed)
        for (const info of listed)
          if (
            (info.parentID === undefined || info.parentID === null) &&
            now - (info.time.updated ?? info.time.created) <
              Duration.toMillis(backgroundFor)
          )
            cut.add(info.id);

      for (const id of unknown.keys()) if (!byId.has(id)) unknown.delete(id);

      for (const id of contextAt.keys())
        if (!byId.has(id)) contextAt.delete(id);

      const ids = new Set([
        ...byId.keys(),
        ...memories.keys(),
        ...[...holds.values()].map((hold) => hold.session),
      ]);

      // The ones in `waiting` first, each with its answers applied as it's
      // looked at: one given while the worker was down shouldn't wait for the
      // rest
      const ordered = [...ids].toSorted(
        (a, b) => Number(waiting.has(b)) - Number(waiting.has(a)),
      );

      const answers = (session: string) =>
        Effect.forEach(
          [...holds].filter(([, hold]) => hold.session === session),
          ([id]) => answer(id),
          { discard: true },
        );

      const look = (id: string) =>
        watchOne(id, byId.get(id), running.has(id), now, restarted).pipe(
          Effect.catchTags({
            OpenCodeUnavailable: () =>
              Effect.sync(() => {
                lost = true;
              }),
            OpenCodeRejected: () => Effect.void,
          }),
          Effect.andThen(
            Effect.suspend(() =>
              waiting.delete(id) ? answers(id) : Effect.void,
            ),
          ),
        );

      yield* Effect.forEach(ordered, look, { discard: true });

      yield* permissions.settle(renewed);

      yield* Effect.forEach([...holds.keys()], answer, { discard: true });

      // Last, so a server that's slow or failing here holds up nothing else
      yield* Effect.forEach(yield* unlistedLinks(ids, now), look, {
        discard: true,
      });
    }).pipe(
      Effect.catchTags({
        OpenCodeUnavailable: () =>
          Effect.sync(() => {
            lost = true;
          }),
        OpenCodeRejected: () => Effect.void,
      }),
    ),
  );

  /** His answers as they come, resubscribing after the link drops. */
  const listen = Effect.forever(
    held.changes().pipe(
      Stream.runForEach(apply),
      Effect.catchCause(() => Effect.void),
      Effect.andThen(Effect.sleep("1 second")),
    ),
  );

  /**
   * A turn that failed on its provider, carried to the server as OpenCode
   * says it; the server sorts it and moves the session or retries it. A
   * session the server doesn't know is none of its business.
   */
  const report = (event: Wire.Event) => {
    const failure = failureOf(event);

    return failure === undefined
      ? Effect.void
      : sessions.failed(failure).pipe(
          Effect.timeout("30 seconds"),
          Effect.catchTag("SessionNotFound", () => Effect.void),
          Effect.catchCause((cause) =>
            Effect.logWarning(
              `Couldn't report ${failure.session}'s failed turn`,
              cause,
            ),
          ),
        );
  };

  /**
   * A pass soon after each of OpenCode's events in `changes`, from its one
   * stream across sessions, reconnecting as a follower's does; every
   * reconnect is a reason to look too, for what happened while it was down.
   */
  const watch = oc.events(undefined, changes).pipe(
    Stream.retry(
      Schedule.min([
        Schedule.exponential("1 second"),
        Schedule.spaced("30 seconds"),
      ]),
    ),
    Stream.repeat(Schedule.spaced("1 second")),
    Stream.tap(report),
    Stream.tap((event) =>
      permissions.note(event).pipe(Effect.catchCause(() => Effect.void)),
    ),
    Stream.groupedWithin(64, gather),
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
    Stream.runForEach(() => pass.pipe(Effect.catchCause(() => Effect.void))),
    Effect.catchCause(() => Effect.void),
  );

  return { pass, listen, watch, cards, note: permissions.note };
});

/** The relay running for as long as the layer lives. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const relay = yield* make;

    yield* Effect.forkScoped(relay.cards);

    yield* Effect.forkScoped(
      Effect.forever(
        relay.pass.pipe(
          Effect.catchCause(() => Effect.void),
          Effect.andThen(Effect.sleep(every)),
        ),
      ),
    );

    yield* Effect.forkScoped(relay.watch);

    yield* Effect.forkScoped(relay.listen);
  }),
).pipe(Layer.provide(layerAccess.pipe(Layer.provide(layerGh))));
