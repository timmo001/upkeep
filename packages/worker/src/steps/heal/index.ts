/**
 * The `heal` step: what a failed run needs, the script check in front of the
 * investigator in the `heal` automation. It reads the `automation.failed`
 * event the run was fired by and decides with `@upkeep/api/runs/heal`: a lost
 * lease or a rate limit is retried once by replaying the firing; a rate
 * limit after that waits for the next firing, and is handled like any other
 * failure only once it has stopped several firings in a row, with no clean
 * run of the automation between them, over at least an hour and a quarter; a missing
 * token, permission or tool parks the repository for that automation for 24
 * hours and holds one failure naming what's missing, which covers every
 * repository and run the same error stopped; a failure already open for the
 * same cause, or the same error from any of the coordinator's automations or
 * repositories, gets a line in the Log and is added to that item, not a
 * second item; one an investigator was already sent since it happened is in
 * hand; one with no repository is held, since an investigator's change needs
 * a checkout; anything else goes to the `agent` step after it as a finding.
 * An empty list of followed repositories isn't the user's question: the
 * coordinator that has Upkeep's own repository is woken about it once,
 * however many automations fail, and it's held only when there's no such
 * coordinator. Under `hold` (Try it) nothing is retried, parked, held or woken.
 */
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { RunId } from "@upkeep/api/ids";
import { Service as Log } from "@upkeep/api/log/Service";
import {
  Cause,
  classify,
  cover,
  coveredLines,
  coveredTitle,
  decide,
  FailedRun,
  firingKey,
  limitedWith,
  missing,
  nextStep,
  parkReason,
  parkSubject,
  persists,
  Plan,
  signatureOf,
  signatureSubject,
  subjectOf,
} from "@upkeep/api/runs/heal";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import {
  defineStep,
  type Finding,
  Output,
  type StepContext,
  type StepInput,
  type StepOutcome,
} from "@upkeep/api/steps";
import { Clock, DateTime, Effect, Option, Result, Schema } from "effect";
import { RunLog } from "../../runtime/RunLog.ts";
import { StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";

const parkFor = 24 * 60 * 60 * 1000;
const retriedFor = 7 * 24 * 60 * 60 * 1000;

const retriedPrefix = "retried/";
const seenPrefix = "seen/";
const investigatedPrefix = "investigated/";
const limitedPrefix = "limited/";

/** That the coordinator was woken about the empty list. It's never cleared: Settings refuses to empty a filled list, so the list is empty only until it's first filled. */
const toldKey = "told/no-repositories";

/** Whoever has this repository in its remit looks after Upkeep. */
const upkeepRepo = "timmo001/upkeep";

const emptyList = (title: string, run: string) =>
  `The list of repositories Upkeep follows is empty, so sweeps do nothing: ${title} failed (${run}). Find out why and fill it (Settings, Repositories Upkeep follows). This isn't a question for the user, and nothing is held for them. You're told once, however many automations fail.`;

const Retried = Schema.Struct({ at: Schema.Finite });

/** The rate-limited firings of one subject, as `limitedWith` keeps them. */
const Limited = Schema.Array(
  Schema.Struct({ firing: Schema.String, at: Schema.Finite }),
);

/** The heal run that last took a subject, whose held failures say whether it's still open. */
const Seen = Schema.Struct({ run: RunId });

/** That a subject was sent to an investigator, or held with no repository to send it to; when the server wrote it says which failures it already had. */
const Investigated = Schema.Struct({
  held: Schema.optionalKey(Schema.Boolean),
});

/** What a finding carries from the check to the act and the investigator. */
const Data = Schema.Struct({
  plan: Plan,
  cause: Cause,
  subject: Schema.NonEmptyString,
  /** The same error from any of the coordinator's automations. */
  sameError: Schema.NonEmptyString,
  /** A failure for this subject is still open. */
  open: Schema.Boolean,
  /** What took the failure already was held with no repository, not sent to an investigator. */
  heldNoRepo: Schema.Boolean,
  /** The subject's rate-limited firings with this one, for a rate limit; none otherwise. */
  limited: Limited,
  failed: FailedRun,
});

const encodeData = Schema.encodeSync(Data);
const decodeData = Schema.decodeUnknownOption(Data);
const decodeFailed = Schema.decodeUnknownOption(FailedRun);

const cleanMillis = (cleanAt: DateTime.Utc | undefined) =>
  cleanAt === undefined ? undefined : DateTime.toEpochMillis(cleanAt);

/** The repositories a sweep's summary says it failed for, as `Couldn't update a/b, c/d: …`. */
const namedIn = (summary: string) =>
  /Couldn't [^:]*?((?:[\w.-]+\/[\w.-]+, )*[\w.-]+\/[\w.-]+):/
    .exec(summary)?.[1]
    ?.split(", ") ?? [];

const where = (repo: string | undefined) =>
  repo === undefined ? "" : ` on ${repo}`;

/** The failed runs one cause's held failure covers, so the one decision can list every repository and run. */
const Covers = Schema.Array(
  Schema.Struct({
    run: Schema.String,
    automation: Schema.String,
    title: Schema.String,
    repo: Schema.optionalKey(Schema.String),
  }),
);

const coversPrefix = "covers/";

/** The open failure a subject was last held or sent to an investigator for, if it's still open. */
const openFailure = Effect.fnUntraced(function* (
  subjects: ReadonlyArray<string>,
) {
  const state = yield* StepState;
  const held = yield* Held;
  const failures = yield* held.list({ kinds: ["failure"], states: ["open"] });

  for (const subject of subjects) {
    const seen = yield* state.get(`${seenPrefix}${subject}`, Seen);

    if (Option.isNone(seen)) continue;

    const item = failures.find((each) => each.about.run === seen.value.run);

    if (item !== undefined) return item;
  }

  return undefined;
});

/**
 * Whether an investigator was sent one of these subjects after this heal run
 * was queued, which is when its failure happened: it had that failure in
 * front of it already, whether it's still running or has finished. Both times
 * are the server's, so the workers' clocks don't matter. It says whether the
 * failure was held with no repository instead.
 */
const investigatedSince = Effect.fnUntraced(function* (
  subjects: ReadonlyArray<string>,
) {
  const state = yield* StepState;
  const current = yield* CurrentRun;

  for (const subject of subjects) {
    const sent = yield* state.find(
      `${investigatedPrefix}${subject}`,
      Investigated,
    );

    if (
      Option.isSome(sent) &&
      DateTime.isGreaterThanOrEqualTo(
        sent.value.updatedAt,
        current.run.queuedAt,
      )
    )
      return Option.some({ held: sent.value.value.held === true });
  }

  return Option.none<{ readonly held: boolean }>();
});

export const check = Effect.fn("heal.check")(function* (
  _input: StepInput<"heal">,
  context: StepContext,
) {
  const runLog = yield* RunLog;
  const state = yield* StepState;
  const current = yield* CurrentRun;

  const failed = decodeFailed(context.bindings.payload);

  if (Option.isNone(failed)) {
    yield* runLog.info("Nothing failed: this wasn't fired by a failed run");

    return [];
  }

  const { automation, cleanAt, fired, run, summary, title } = failed.value;
  const cause = classify(summary);
  // An empty tracked list is no repository's fault, so none is parked for it
  const repo = cause === "no-repositories" ? undefined : context.bindings.repo;
  const subject = subjectOf({ automation, repo, cause });
  const firing = firingKey(automation, fired, run);

  const sameError = signatureSubject({
    coordinator: failed.value.coordinator,
    cause,
    signature: signatureOf(summary),
  });

  const retried = Option.isSome(
    yield* state.get(`${retriedPrefix}${firing}`, Retried),
  );

  // The same automation and cause, or the same error from any of the
  // coordinator's automations or repositories, is one decision
  const open = (yield* openFailure([subject, sameError])) !== undefined;
  const handed = yield* investigatedSince([subject, sameError]);
  const inHand = Option.isSome(handed);

  // A rate limit counts the firings it stopped in a row, so one that clears
  // at GitHub's reset is waited out and only one that outlasts it is held
  const limited =
    cause === "rate-limit"
      ? limitedWith(
          Option.getOrElse(
            yield* state.get(`${limitedPrefix}${subject}`, Limited),
            () => [],
          ),
          { firing, at: DateTime.toEpochMillis(current.run.queuedAt) },
          cleanMillis(cleanAt),
        )
      : [];

  const plan = decide({
    cause,
    fired,
    retried,
    limitPersists: persists(limited),
    open,
    inHand,
  });

  if (plan === "nothing") {
    yield* runLog.info(
      `${title}${where(repo)} failed from a firing a heal leaves alone`,
    );

    return [];
  }

  yield* runLog.info(`${title}${where(repo)}: ${cause}, so ${plan}`);

  return [
    {
      key: `heal:${run}`,
      kind: plan,
      summary: `${title} failed${where(repo)}: ${summary}`,
      ...(repo !== undefined && { repo }),
      data: encodeData({
        plan,
        cause,
        subject,
        sameError,
        open,
        heldNoRepo: Option.isSome(handed) && handed.value.held,
        limited,
        failed: failed.value,
      }),
    } satisfies Finding,
  ];
});

const outcome = (
  result: StepOutcome["outcome"],
  summary: string,
  extra: Partial<StepOutcome> = {},
): StepOutcome => ({
  outcome: result,
  summary,
  findings: [],
  outputs: [],
  agent: false,
  ...extra,
});

export const act = Effect.fn("heal.act")(function* (
  findings: ReadonlyArray<Finding>,
  _input: StepInput<"heal">,
  context: StepContext,
) {
  const runLog = yield* RunLog;
  const state = yield* StepState;
  const held = yield* Held;
  const runs = yield* Runs;
  const log = yield* Log;
  const coordinators = yield* Coordinators;
  const sessions = yield* Sessions;

  const outcomes: Array<StepOutcome> = [];

  for (const finding of findings) {
    const data = decodeData(finding.data);

    if (Option.isNone(data)) continue;

    const {
      plan: decided,
      cause,
      subject,
      sameError,
      open,
      heldNoRepo: wasHeld,
      limited,
      failed,
    } = data.value;

    // The check ran before any run of the same failure wrote anything, so
    // `act` looks again just before it sends or holds: another run that
    // wrote since this one was queued has the failure already. That narrows
    // the window for two runs claimed together but doesn't close it
    let plan = decided;
    let heldNoRepo = wasHeld;

    const repo = finding.repo;
    const what = `${failed.title}${where(repo)}`;
    // A run over many repositories isn't bound to one, but says which failed
    const named = namedIn(failed.summary).join(" and ");

    const note = (text: string, notable: boolean) =>
      log.append({
        key: `${context.run}:heal:${plan}`,
        kind: "run",
        text,
        notable,
        level: "warn",
        coordinator: context.coordinator,
        run: context.run,
        automation: failed.automation,
      });

    const markSeen = Effect.forEach([subject, sameError], (each) =>
      state.set(`${seenPrefix}${each}`, Seen, { run: context.run }),
    );

    if (context.hold) {
      yield* runLog.warn(`Under hold, so a ${plan} for ${what} is only said`);
      outcomes.push(outcome("nothing", `Would ${plan} ${what}`));

      continue;
    }

    const now = yield* Clock.currentTimeMillis;

    // Another heal of the same subject may have written its firing since
    // this check read the streak, so act merges with what's there now, and a
    // streak that persists once merged isn't waited out
    let streak = limited;

    if (limited.length > 0) {
      streak = limited.reduce(
        (all, each) => limitedWith(all, each, cleanMillis(failed.cleanAt)),
        Option.getOrElse(
          yield* state.get(`${limitedPrefix}${subject}`, Limited),
          () => [],
        ),
      );

      yield* state.set(`${limitedPrefix}${subject}`, Limited, streak);

      if (plan === "wait" && persists(streak))
        plan = decide({
          cause,
          fired: failed.fired,
          retried: true,
          limitPersists: true,
          open,
          inHand: false,
        });
    }

    if (plan === "investigate") {
      const taken = yield* investigatedSince([subject, sameError]);

      if (Option.isSome(taken)) {
        heldNoRepo = taken.value.held;

        plan =
          (yield* openFailure([subject, sameError])) !== undefined
            ? "attach"
            : "in-hand";
      }
    }

    const upkeep =
      plan === "park" && cause === "no-repositories"
        ? (yield* coordinators.list()).find(
            (each) =>
              each.state === "active" &&
              each.remit.repos.some(
                (entry) => entry.toLowerCase() === upkeepRepo,
              ),
          )
        : undefined;

    if (plan === "retry") {
      yield* state.set(
        `${retriedPrefix}${firingKey(failed.automation, failed.fired, failed.run)}`,
        Retried,
        { at: now },
      );

      for (const old of yield* state.list(retriedPrefix, Retried))
        if (now - old.value.at > retriedFor) yield* state.remove(old.key);

      const queued = yield* runs
        .queue({ automation: failed.automation, fired: failed.fired })
        .pipe(Effect.result);

      const said = Result.match(queued, {
        onFailure: (error) =>
          `${what} couldn't be retried after ${cause}: ${error._tag}`,
        onSuccess: (result) =>
          `Retrying ${what} once after ${cause}: ${result.decision._tag}`,
      });

      yield* note(said, true);
      yield* runLog.info(said);
      outcomes.push(outcome("done", said));
    } else if (plan === "wait") {
      const said = `${what} hit GitHub's rate limit, so it waits for its next firing, after the limit resets (${streak.length} rate-limited ${streak.length === 1 ? "firing" : "firings"} in a row)`;

      yield* note(said, false);
      yield* runLog.info(said);
      outcomes.push(outcome("nothing", said));
    } else if (upkeep !== undefined) {
      const told = Option.isSome(yield* state.get(toldKey, Seen));
      let woken = false;

      if (!told && upkeep.session !== undefined) {
        // Marked first, so a heal beside this one doesn't wake it too
        yield* state.set(toldKey, Seen, { run: context.run });

        woken = yield* sessions
          .wake({
            session: upkeep.session,
            reason: "check",
            message: emptyList(failed.title, failed.run),
          })
          .pipe(
            Effect.as(true),
            Effect.catch((error) =>
              runLog
                .warn(`Couldn't wake ${upkeep.name}: ${error._tag}`)
                .pipe(Effect.as(false)),
            ),
          );

        if (!woken) yield* state.remove(toldKey);
      }

      const said = `${what} found the list of followed repositories empty, ${
        told
          ? `which ${upkeep.name}'s coordinator has been told`
          : woken
            ? `so ${upkeep.name}'s coordinator was woken`
            : `and ${upkeep.name}'s coordinator couldn't be woken, so the next failure tries again`
      }`;

      yield* note(said, !told);
      yield* runLog.info(said);
      outcomes.push(outcome(woken ? "done" : "nothing", said));
    } else if (plan === "park") {
      if (repo !== undefined) {
        yield* runs.park({
          repo,
          automation: failed.automation,
          reason: parkReason(cause, failed.summary),
          until: DateTime.makeUnsafe(now + parkFor),
        });

        yield* runLog.warn(`Parked ${repo} for ${failed.title} for 24 hours`);
      }

      const before = open
        ? Option.getOrElse(
            yield* state.get(`${coversPrefix}${sameError}`, Covers),
            () => [],
          )
        : [];

      const already = before.some(
        (each) => each.automation === failed.automation && each.repo === repo,
      );

      if (open && already) {
        const said = `${what} needs ${missing[cause]} again, and a failure for it is already held`;

        yield* note(said, false);
        outcomes.push(outcome("nothing", said));
      } else {
        const covered = cover(before, {
          run: failed.run,
          automation: failed.automation,
          title: failed.title,
          ...(repo !== undefined && { repo }),
        });

        const parked = covered.filter((each) => each.repo !== undefined);

        // Every sweep it covers shares one decision, whichever coordinator held it
        const earlier = yield* openFailure([sameError]);

        yield* state.set(`${coversPrefix}${sameError}`, Covers, covered);
        yield* markSeen;

        const title = coveredTitle(cause, covered);

        const summary = [
          // The sweep says a coordinator has it, which isn't so once it's held
          cause === "no-repositories"
            ? `${what} failed: the list of repositories Upkeep follows is empty. Add them in Settings, Repositories Upkeep follows.`
            : `${what} failed: ${failed.summary}`,
          ...(covered.length > 1
            ? [
                `The same error stopped ${covered.length} runs:\n${coveredLines(covered).join("\n")}`,
              ]
            : []),
          parked.length === 0
            ? "It has no repository, so nothing is parked."
            : `${parked.length === 1 ? "Its repository is" : "Their repositories are"} parked for 24 hours, so ${parked.length === 1 ? "it" : "they"} won't keep failing.`,
          nextStep(
            cause,
            parked.length === 0
              ? "let the automation run again"
              : "press Retry now to lift every park, so each runs on its next firing",
          ),
        ].join("\n\n");

        const item = yield* held.hold({
          key: `heal:${failed.run}`,
          kind: "failure",
          coordinator: context.coordinator,
          title,
          summary,
          choices:
            parked.length === 0
              ? []
              : [
                  { id: "unpark-retry", label: "Retry now" },
                  { id: "keep-parked", label: "Keep it parked" },
                ],
          about: { run: context.run, subject: parkSubject(sameError) },
          ...(earlier !== undefined && { supersedes: [earlier.id] }),
        });

        outcomes.push(
          outcome("held", `Held: ${title}`, {
            outputs: [
              Output.cases.Held.make({ held: item.id, title, summary }),
            ],
          }),
        );
      }
    } else if (plan === "attach") {
      const said = `${what} failed again with ${cause}: ${failed.summary.slice(0, 200)} (a failure for it is already held)`;
      const item = yield* openFailure([subject, sameError]);

      // The decision says every run it covers, so a repeat is added to it
      if (item !== undefined && !item.summary.includes(failed.run))
        yield* held.hold({
          kind: item.kind,
          coordinator: item.coordinator,
          title: item.title,
          summary: `${item.summary}\n\nAlso: ${what} (${failed.run}) failed the same way.`,
          ...(item.recommendation !== undefined && {
            recommendation: item.recommendation,
          }),
          choices: item.choices,
          about: item.about,
          urgent: item.urgent,
          area: item.area,
          supersedes: [item.id],
        });

      yield* note(said, false);
      yield* runLog.info(said);
      outcomes.push(outcome("nothing", said));
    } else if (plan === "in-hand") {
      const said = `${what} failed again with ${cause}, and ${
        heldNoRepo
          ? `it was held for you with ${named === "" ? "no repository" : "no one repository"} to fix it in`
          : "an investigator already has it"
      }`;

      yield* note(said, false);
      yield* runLog.info(said);
      outcomes.push(outcome("nothing", said));
    } else if (plan === "investigate") {
      yield* markSeen;

      yield* Effect.forEach([subject, sameError], (each) =>
        state.set(`${investigatedPrefix}${each}`, Investigated, {
          held: repo === undefined,
        }),
      );

      // An investigator's change needs a checkout, and it's told to change
      // nothing without a repository, so the failure is held as it is
      if (repo === undefined) {
        const title =
          named === ""
            ? `${failed.title} failed, with no repository to fix it in`
            : `${failed.title} failed for ${named}`;

        const summary = [
          `${failed.title} failed: ${failed.summary}`,
          `${named === "" ? "It has no repository" : `It's about ${named}, but the run isn't bound to one repository`}, so an investigator has nothing to change. The run is ${failed.run}; its log says more.`,
        ].join("\n\n");

        const item = yield* held.hold({
          key: `heal:${failed.run}`,
          kind: "failure",
          coordinator: context.coordinator,
          title,
          summary,
          choices: [],
          about: { run: context.run, subject: sameError },
        });

        outcomes.push(
          outcome("held", `Held: ${title}`, {
            outputs: [
              Output.cases.Held.make({ held: item.id, title, summary }),
            ],
          }),
        );
      } else
        outcomes.push(
          outcome("done", `Sending ${what} to an investigator`, {
            findings: [finding],
          }),
        );
    }
  }

  return {
    outcome: outcomes.some((each) => each.outcome === "held")
      ? "held"
      : outcomes.some((each) => each.outcome === "done")
        ? "done"
        : "nothing",
    summary: outcomes.map((each) => each.summary).join("; "),
    findings: outcomes.flatMap((each) => each.findings),
    outputs: outcomes.flatMap((each) => each.outputs),
    agent: false,
  } satisfies StepOutcome;
});

export const step = defineStep<
  "heal",
  Coordinators | CurrentRun | Held | Log | RunLog | Runs | Sessions | StepState
>({ id: "heal", check, act });
