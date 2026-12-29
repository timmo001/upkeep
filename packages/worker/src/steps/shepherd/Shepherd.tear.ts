/**
 * A Tear model of the `shepherd` step: its real `watch`, `fix` and `sweep`
 * (`check` then `act`, as the executor runs them) over the real GitHub, Work,
 * Held, Runs and Checks services on their `layerSql` over `:memory:`, real
 * Checkouts over a `file://` origin with a pull request branch, and the real
 * effect-gh client over a GitHub held in memory (`testing.ts`). Only the
 * agent (it commits a small fix and ends with the row it was told to pick)
 * and the repository's check are stood in for.
 *
 * Seeded actions: a failed check, a comment from someone with write access or
 * from a stranger, someone pushing the branch, the pull request merging, the
 * clock moving in or out of work time, a held fix being sent to the Inbox,
 * approved, sent back or dropped; then `watch`, `fix` (held or not, the agent
 * picking a row that ships or asks, its check failing, someone pushing the
 * branch or Work trying `workOn` while it runs) and `sweep`. In a concurrent
 * round the world moves first, then every pass runs at once: two fixes race
 * for the one branch.
 *
 * It checks that only one fix runs on a pull request at a time; that `workOn`
 * during a fix stops with `ShepherdFixRunning` and the claim is released
 * after; that nothing is pushed for a fix held for him or under `hold`, and
 * under `hold` nothing is said on GitHub or recorded either; that the branch
 * only moves forward and nothing anyone else pushed is lost; that no event is
 * fixed twice; that a line is said once in its Inbox thread; that no reply is
 * ever posted to a person, in the conversation or in a thread one has spoken in,
 * one who joins while the fix is held included; that no thread is resolved over
 * a person who spoke after the agent read it; that nothing is
 * read or fixed out of work time for a work repository, and the sweep resumes
 * it; and that a merged pull request is removed from the list.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the model's fixtures need synchronous real git and files, outside the code under test */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { Service as GitHubRecords } from "@upkeep/api/github/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { InboxMessageId, InboxThreadId } from "@upkeep/api/ids";
import { Cause, Effect, Exit, Schema } from "effect";
import { TestClock } from "effect/testing";
import { outsidePush, sh, tryGit } from "../../checkouts/testing.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { step } from "./index.ts";
import {
  answer,
  branch,
  claimsOf,
  close,
  contextFor,
  currentFor,
  decodeRepo,
  headOf,
  hour,
  inputFor,
  monday,
  night,
  on,
  open,
  openHeld,
  originOf,
  recordedCount,
  repoName,
  type Env,
  type Mid,
  type Mode,
  type Row,
} from "./testing.ts";

type Act =
  | { op: "event"; what: "comment" | "stranger" | "failure" }
  | { op: "thread"; by: "bot" | "person" }
  | { op: "join" }
  | { op: "outside" }
  | { op: "merge" }
  | { op: "clock"; at: "day" | "night" }
  | { op: "answer"; choice: "approve" | "send-back" | "drop" }
  | { op: "send" }
  | { op: "watch"; hold: boolean }
  | { op: "sweep"; hold: boolean }
  | { op: "fix"; hold: boolean; row: Row; mid: Mid };

const Reply = Schema.Struct({
  op: Schema.String,
  outcome: Schema.optionalKey(Schema.String),
  failure: Schema.optionalKey(Schema.String),
  findings: Schema.optionalKey(Schema.Number),
  hold: Schema.optionalKey(Schema.Boolean),
  night: Schema.optionalKey(Schema.Boolean),
  row: Schema.optionalKey(Schema.String),
  mid: Schema.optionalKey(Schema.String),
  tipBefore: Schema.optionalKey(Schema.String),
  tipAfter: Schema.optionalKey(Schema.String),
  landed: Schema.optionalKey(Schema.Number),
  forward: Schema.optionalKey(Schema.Boolean),
  agentCalls: Schema.optionalKey(Schema.Number),
  writes: Schema.optionalKey(Schema.Number),
  lines: Schema.optionalKey(Schema.Number),
  recorded: Schema.optionalKey(Schema.Number),
  workOn: Schema.optionalKey(Schema.String),
  claims: Schema.optionalKey(Schema.Number),
  merged: Schema.optionalKey(Schema.Boolean),
  state: Schema.optionalKey(Schema.String),
  answered: Schema.optionalKey(Schema.String),
});

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);

interface Snap {
  readonly tip: string;
  readonly maxActive: number;
  readonly repeats: number;
  readonly claims: number;
  readonly heldOpen: number;
  readonly outsiders: number;
  readonly state: string;
  readonly saidTwice: number;
  readonly answeredPeople: number;
  readonly closedOnPeople: number;
}

const bot = "copilot-pull-request-reviewer";

/** The replies posted where a person had spoken: in the conversation, or in a thread that wasn't only a bot's and the viewer's. */
const answeredPeople = (app: App) =>
  app.world.comments.filter((each) => each.login === "me").length +
  app.world.threads.flatMap((thread) =>
    thread.comments.filter(
      (comment, at) =>
        comment.login === "me" &&
        !(
          thread.comments[0]?.login === bot &&
          thread.comments
            .slice(0, at)
            .every((before) => before.login === bot || before.login === "me")
        ),
    ),
  ).length;

interface App extends Env {
  merged: boolean;
}

const forwardOf = (app: App, before: string, after: string) =>
  before === "" ||
  before === after ||
  tryGit(originOf(app.world), [
    "merge-base",
    "--is-ancestor",
    before,
    after,
  ]) === 0;

/** How many commits the agent made in `run` are on the branch on origin. */
const landedBy = (app: App, run: string) =>
  sh(originOf(app.world), ["log", "--format=%s", `refs/heads/${branch}`])
    .split("\n")
    .filter((subject) => subject === `Fix ${run}`).length;

const perform = async (app: App, a: Act): Promise<Reply> => {
  const { world, probe } = app;

  switch (a.op) {
    case "event": {
      app.counter.n += 1;

      if (a.what === "failure") world.failHead = headOf(world);
      else
        world.comments.push({
          id: `c${app.counter.n}`,
          login: a.what === "comment" ? "reviewer" : "stranger",
          body: `ev${app.counter.n}`,
          at: world.clock + 1000,
        });

      return { op: a.op };
    }

    case "thread": {
      app.counter.n += 1;

      world.threads.push({
        id: `T${app.counter.n}`,
        resolved: false,
        comments: [
          {
            id: `tc${app.counter.n}`,
            login: a.by === "bot" ? bot : "reviewer",
            ...(a.by === "bot" && { bot: true }),
            body: `ev${app.counter.n}`,
            at: world.clock + 1000,
          },
        ],
      });

      return { op: a.op };
    }

    // A person speaks in the newest open thread, which may be while its fix is held
    case "join": {
      app.counter.n += 1;

      world.threads
        .findLast((thread) => !thread.resolved)
        ?.comments.push({
          id: `tc${app.counter.n}`,
          login: "reviewer",
          body: `ev${app.counter.n}`,
          at: world.clock + 1000,
        });

      return { op: a.op };
    }

    case "outside": {
      app.counter.n += 1;

      probe.outsiders.push(
        outsidePush(
          world.root,
          repoName,
          branch,
          `o-${app.counter.n}.txt`,
          `${app.counter.n}`,
          `outside ${app.counter.n}`,
        ),
      );

      return { op: a.op };
    }

    case "merge": {
      world.state = "MERGED";
      app.merged = true;

      return { op: a.op };
    }

    case "clock": {
      const to = a.at === "night" ? night : monday + hour * 2;

      await on(app, TestClock.setTime(to));
      world.clock = to;

      return { op: a.op };
    }

    case "answer": {
      const answered = await answer(
        app,
        a.choice,
        a.choice === "send-back" ? "please do it again" : undefined,
      );

      // A fix sent back is for the agent to do again, over the same events
      if (answered === "send-back") app.probe.settled.clear();

      return { op: a.op, answered };
    }

    case "send": {
      app.counter.n += 1;

      const thread = InboxThreadId.make(`thread_${app.counter.n}`);
      const message = InboxMessageId.make(`card_${app.counter.n}`);

      await on(
        app,
        Effect.gen(function* () {
          const held = yield* Held;
          const [item] = yield* openHeld;

          if (item !== undefined)
            yield* held.markSent({ held: item.id, thread, message });
        }),
      );

      return { op: a.op };
    }

    case "watch":
    case "sweep":
    case "fix": {
      const mode: Mode = a.op;
      const hold = a.hold;

      app.runs.n += 1;

      probe.row = a.op === "fix" ? a.row : "ship";
      probe.mid = a.op === "fix" ? a.mid : "none";
      probe.checkFails = a.op === "fix" && a.row === "failing-check";
      probe.workOn = null;

      const tipBefore = headOf(world);
      const callsBefore = probe.calls;
      const writesBefore = app.writes.n;
      const linesBefore = world.inbox.length;
      const promptsBefore = probe.prompts.length;
      const isNight = world.clock === night;

      const run = `run_${app.runs.n}`;
      const current = currentFor(run, mode, hold);

      const exit = await on(
        app,
        Effect.gen(function* () {
          const before = yield* recordedCount;
          const input = inputFor(mode);
          const context = contextFor(current);

          const found = yield* step.check(input, context);

          const out =
            found.length === 0
              ? undefined
              : yield* step.act(found, input, context);

          return {
            findings: found.length,
            outcome: out?.outcome ?? "nothing",
            recorded: (yield* recordedCount) - before,
            claims: yield* claimsOf,
            state: (yield* (yield* GitHubRecords).shepherdList({
              repo: decodeRepo(repoName),
            }))[0]?.state,
          };
        }).pipe(Effect.provideService(CurrentRun, current)),
      );

      const tipAfter = headOf(world);

      const newPrompts = probe.prompts.slice(promptsBefore);

      const failure = !Exit.isSuccess(exit)
        ? Cause.pretty(exit.cause).slice(0, 600)
        : undefined;

      const outcome = Exit.isSuccess(exit) ? exit.value.outcome : "threw";

      for (const prompt of newPrompts)
        for (const id of prompt.ids)
          if (probe.settled.has(id)) probe.repeats += 1;

      if (!hold && (outcome === "done" || outcome === "held"))
        for (const prompt of newPrompts)
          for (const id of prompt.ids) probe.settled.add(id);

      return {
        op: a.op,
        outcome,
        ...(failure !== undefined && { failure }),
        hold,
        night: isNight,
        row: a.op === "fix" ? a.row : "none",
        mid: probe.mid,
        findings: Exit.isSuccess(exit) ? exit.value.findings : 0,
        tipBefore,
        tipAfter,
        landed: landedBy(app, run),
        forward: forwardOf(app, tipBefore, tipAfter),
        agentCalls: probe.calls - callsBefore,
        writes: app.writes.n - writesBefore,
        lines: world.inbox.length - linesBefore,
        recorded: Exit.isSuccess(exit) ? exit.value.recorded : 0,
        ...(probe.workOn !== null && { workOn: probe.workOn }),
        claims: Exit.isSuccess(exit) ? exit.value.claims : -1,
        merged: world.state === "MERGED",
        ...(Exit.isSuccess(exit) &&
          exit.value.state !== undefined && { state: exit.value.state }),
      };
    }
  }
};

const shepherdHost = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const env = await open(ctx.seed.toString());

    // The agent answers every item it may have, to whoever wrote it
    env.probe.talk = [1, 2, 3, 4]
      .flatMap((item) => [
        `Item ${item}: reply Done.`,
        ...(item === 3 ? [] : [`Item ${item}: resolve`]),
      ])
      .join("\n");

    return { ...env, merged: false };
  },
  act: (app, a) => perform(app, a),
  round: async (app, actions) => {
    const replies: Array<Reply> = [];

    const passes = (action: Act) =>
      action.op === "watch" || action.op === "fix" || action.op === "sweep";

    const held = (action: Act) =>
      passes(action) && "hold" in action && action.hold;

    for (const [index, action] of actions.entries())
      if (!passes(action)) replies[index] = await perform(app, action);

    // A pass under `hold` runs alone, so what it didn't change is its own doing
    for (const [index, action] of actions.entries())
      if (held(action)) replies[index] = await perform(app, action);

    await Promise.all(
      actions.map(async (action, index) => {
        if (passes(action) && !held(action))
          replies[index] = await perform(app, action);
      }),
    );

    return replies;
  },
  observe: async (app): Promise<Snap> => {
    const view = await app.runtime.runPromise(
      Effect.gen(function* () {
        const records = yield* GitHubRecords;

        return {
          claims: yield* claimsOf,
          heldOpen: (yield* openHeld).length,
          state:
            (yield* records.shepherdList({ repo: decodeRepo(repoName) }))[0]
              ?.state ?? "none",
        };
      }),
    );

    const tip = headOf(app.world);

    return {
      tip,
      maxActive: app.probe.maxActive,
      repeats: app.probe.repeats,
      claims: view.claims,
      heldOpen: view.heldOpen,
      outsiders: app.probe.outsiders.filter(
        (sha) =>
          tryGit(originOf(app.world), [
            "merge-base",
            "--is-ancestor",
            sha,
            `refs/heads/${branch}`,
          ]) !== 0,
      ).length,
      state: view.state,
      saidTwice:
        app.world.inbox.length -
        new Set(app.world.inbox.map((each) => `${each.thread}: ${each.body}`))
          .size,
      answeredPeople: answeredPeople(app),
      closedOnPeople: app.world.threads.filter((each) => each.closedOn).length,
    };
  },
  close: async (app) => close(app),
});

export default test<
  Act,
  Record<string, never>,
  { shepherd: typeof shepherdHost }
>({
  id: "shepherd",
  maxSteps: 8,
  concurrency: 2,
  hosts: { shepherd: shepherdHost },
  state: () => ({}),
  choices(): Array<Choice<Act>> {
    return [
      choice<Act>({ op: "event", what: "comment" }, 3),
      choice<Act>({ op: "event", what: "stranger" }),
      choice<Act>({ op: "event", what: "failure" }),
      choice<Act>({ op: "thread", by: "bot" }, 3),
      choice<Act>({ op: "thread", by: "person" }),
      choice<Act>({ op: "join" }, 2),
      choice<Act>({ op: "outside" }),
      choice<Act>({ op: "merge" }),
      choice<Act>({ op: "clock", at: "night" }),
      choice<Act>({ op: "clock", at: "day" }, 2),
      choice<Act>({ op: "answer", choice: "approve" }),
      choice<Act>({ op: "answer", choice: "send-back" }),
      choice<Act>({ op: "answer", choice: "drop" }),
      choice<Act>({ op: "send" }),
      choice<Act>({ op: "watch", hold: false }, 3),
      choice<Act>({ op: "watch", hold: true }),
      choice<Act>({ op: "sweep", hold: false }, 2),
      choice<Act>({ op: "sweep", hold: true }),
      ...(["ship", "ask", "failing-check"] as const).flatMap((row) =>
        (["none", "workOn", "outside", "leaves", "join"] as const).flatMap(
          (mid) => [
            choice<Act>(
              { op: "fix", hold: false, row, mid },
              row === "ship" ? 3 : 2,
            ),
            choice<Act>({ op: "fix", hold: true, row, mid }),
          ],
        ),
      ),
    ];
  },
  act(w, a) {
    w.hosts.shepherd.send(a);
  },
  reply(_w, _sent, rawReply) {
    const raw = decodeReply(rawReply);

    if (raw.op !== "watch" && raw.op !== "fix" && raw.op !== "sweep") return;

    assert(
      raw.failure === undefined,
      "a-pass-never-fails-unexpectedly",
      `${raw.op}: ${raw.failure}`,
    );

    assert(
      raw.claims !== -1,
      "a-pass-reads-its-claims",
      `${raw.op}: ${raw.claims}`,
    );

    assert(
      raw.forward === true,
      "the-branch-only-moves-forward",
      `${raw.tipBefore} -> ${raw.tipAfter}`,
    );

    if (raw.hold === true) {
      assert(raw.landed === 0, "nothing-is-pushed-under-hold", raw.op);
      assert(
        raw.writes === 0,
        "nothing-is-said-on-github-under-hold",
        `${raw.writes}`,
      );
      assert(
        raw.recorded === 0,
        "nothing-is-recorded-under-hold",
        `${raw.recorded}`,
      );
      assert(
        raw.lines === 0,
        "nothing-is-said-in-the-inbox-under-hold",
        raw.op,
      );
    }

    if (raw.outcome === "held")
      assert(
        raw.landed === 0,
        "nothing-is-pushed-for-a-fix-held-for-him",
        `${raw.row}`,
      );

    if (raw.mid === "leaves" && (raw.agentCalls ?? 0) > 0)
      assert(
        raw.landed === 0 && raw.writes === 0,
        "nothing-is-pushed-or-said-over-an-edit-left-uncommitted",
        `${raw.row}: ${raw.landed} pushed, ${raw.writes} said`,
      );

    if (raw.workOn !== undefined)
      assert(
        raw.workOn === "ShepherdFixRunning",
        "work-on-during-a-fix-stops-with-shepherd-fix-running",
        raw.workOn,
      );

    if (raw.op === "fix" && raw.night === true)
      assert(
        raw.agentCalls === 0 && raw.tipBefore === raw.tipAfter,
        "nothing-is-fixed-out-of-work-time",
        `${raw.agentCalls}`,
      );

    // A sweep at night does nothing at all, so the pull request stays until a day one
    if (
      raw.op === "sweep" &&
      raw.merged === true &&
      raw.hold !== true &&
      raw.night !== true
    )
      assert(
        raw.state === undefined || raw.state === "stopped",
        "a-merged-pull-request-is-removed-from-the-list",
        `${raw.state}`,
      );

    if (
      raw.op === "sweep" &&
      raw.merged !== true &&
      raw.night !== true &&
      raw.hold !== true
    )
      assert(
        raw.state !== "off-hours",
        "the-sweep-resumes-a-pull-request-held-for-the-hours",
        `${raw.state}`,
      );
  },
  check(w) {
    const snap = w.snapshots.shepherd;

    expect(snap.maxActive <= 1, "one-fix-per-pull-request-at-a-time").toEqual(
      true,
    );
    expect(snap.repeats, "no-event-is-fixed-twice").toEqual(0);
    expect(snap.claims, "no-claim-outlives-its-fix").toEqual(0);
    expect(snap.saidTwice, "a-line-is-said-once-in-its-thread").toEqual(0);
    expect(snap.heldOpen <= 1, "one-held-fix-per-pull-request").toEqual(true);
    expect(
      snap.outsiders,
      "a-branch-pushed-meanwhile-is-never-overwritten",
    ).toEqual(0);
    expect(
      snap.answeredPeople,
      "no-reply-is-posted-in-a-thread-with-a-person-in-it",
    ).toEqual(0);
    expect(
      snap.closedOnPeople,
      "no-thread-is-resolved-on-a-person-the-agent-never-heard",
    ).toEqual(0);
  },
});
