/**
 * Proof 11 of the trial, checks, over the real server (`fixtures/kit.ts`
 * says how it runs) and the calls a plugin makes over HTTP with its own
 * token: a session asks `checks.fresh` before it runs a test or lint, and
 * runs it only when the answer is stale, so a suite that just passed at that
 * commit isn't run again.
 *
 * Each trial runs every scenario once, in an order the seed picks, each on
 * a commit of its own:
 *
 * - `again`: a full suite that passed is fresh the second time.
 * - `failed`: a failure is never skipped; the pass after it is.
 * - `commit`: a pass at one commit says nothing about another.
 * - `inputs`: a lockfile that changed since the pass makes it stale.
 * - `day`: a full pass is fresh for 24 hours and no longer.
 * - `fast`: a fast pass is fresh for the session that ran it only.
 * - `ci`: a CI pass on the commit counts for the names Settings lists under
 *   that workflow and no other; a CI failure doesn't.
 *
 * Across the trial: a check is started only after `fresh` said stale, so
 * each scenario starts exactly as many as it was stale.
 */
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { type Check, Ran } from "@upkeep/api/checks/Schema";
import { RepoSlug, RunId, SessionId, Sha } from "@upkeep/api/ids";
import { Predicate, Schema } from "effect";
import { type App, asPlugin, closeApp, hour, openApp } from "./fixtures/kit.ts";

const scenarios = [
  "again",
  "failed",
  "commit",
  "inputs",
  "day",
  "fast",
  "ci",
] as const;

type Scenario = (typeof scenarios)[number];

type Act = { readonly op: Scenario };

interface State {
  readonly done: Array<Scenario>;
}

const repo = Schema.decodeSync(RepoSlug)("owner/repo");
const sessionId = Schema.decodeSync(SessionId);
const runId = Schema.decodeSync(RunId);

const sha = (n: number) =>
  Schema.decodeSync(Sha)(n.toString(16).padStart(40, "0"));

const test_ = "mise run test";

interface Reply {
  readonly op: Scenario;
  /** What `checks.fresh` answered each time it was asked, in order. */
  readonly answers: ReadonlyArray<string>;
  /** How many checks were started, by anyone, on the scenario's commits. */
  readonly started: number;
}

interface Snap {
  readonly last: Reply | undefined;
  /** Every finished or running check the server holds, for the invariant. */
  readonly running: number;
}

interface Checks extends App {
  last: Reply | undefined;
  /** The next commit, so no two scenarios share one. */
  commits: number;
}

interface Ask {
  readonly commit: Sha;
  readonly name?: string;
  readonly speed?: "fast" | "full";
  readonly inputs?: string;
  readonly session?: string;
  readonly passes?: boolean;
}

/** What a session does: ask, and run the check only when it's stale. */
const runUnlessFresh = async (app: Checks, ask: Ask) => {
  const query = {
    repo,
    commit: ask.commit,
    name: ask.name ?? test_,
    speed: ask.speed ?? "full",
    inputs: ask.inputs ?? "lock-a",
    ...(ask.session !== undefined && { session: sessionId(ask.session) }),
  };

  const answer = await asPlugin(app, (client) => client["checks.fresh"](query));

  if (Predicate.isTagged(answer, "Fresh")) return "Fresh";

  const started = await asPlugin(app, (client) =>
    client["checks.start"]({
      key: `${app.seed}:${app.calls++}`,
      repo,
      commit: ask.commit,
      name: query.name,
      kind: "test",
      speed: query.speed,
      inputs: query.inputs,
      ran:
        ask.session === undefined
          ? Ran.cases.Run.make({ run: runId("run_x2") })
          : Ran.cases.Session.make({ session: sessionId(ask.session) }),
    }),
  );

  await asPlugin(app, (client) =>
    client["checks.finish"]({
      check: started.id,
      passed: ask.passes ?? true,
      summary: "Ran.",
    }),
  );

  return `Stale ${answer.reason}`;
};

const startedOn = async (app: Checks, commits: ReadonlyArray<Sha>) => {
  const all: ReadonlyArray<Check> = await asPlugin(app, (client) =>
    client["checks.list"]({ repo, limit: 100 }),
  );

  return all.filter((check) => commits.includes(check.commit)).length;
};

const next = (app: Checks) => sha(++app.commits);

const again = async (app: Checks): Promise<Reply> => {
  const commit = next(app);

  return {
    op: "again",
    answers: [
      await runUnlessFresh(app, { commit }),
      await runUnlessFresh(app, { commit }),
      await runUnlessFresh(app, { commit }),
    ],
    started: await startedOn(app, [commit]),
  };
};

const failed = async (app: Checks): Promise<Reply> => {
  const commit = next(app);

  return {
    op: "failed",
    answers: [
      await runUnlessFresh(app, { commit, passes: false }),
      await runUnlessFresh(app, { commit, passes: false }),
      await runUnlessFresh(app, { commit }),
      await runUnlessFresh(app, { commit }),
    ],
    started: await startedOn(app, [commit]),
  };
};

const commitScenario = async (app: Checks): Promise<Reply> => {
  const first = next(app);
  const second = next(app);

  return {
    op: "commit",
    answers: [
      await runUnlessFresh(app, { commit: first }),
      await runUnlessFresh(app, { commit: second }),
      await runUnlessFresh(app, { commit: first }),
      await runUnlessFresh(app, { commit: second }),
    ],
    started: await startedOn(app, [first, second]),
  };
};

const inputs = async (app: Checks): Promise<Reply> => {
  const commit = next(app);

  return {
    op: "inputs",
    answers: [
      await runUnlessFresh(app, { commit, inputs: "lock-a" }),
      await runUnlessFresh(app, { commit, inputs: "lock-b" }),
      await runUnlessFresh(app, { commit, inputs: "lock-b" }),
      await runUnlessFresh(app, { commit, inputs: "lock-a" }),
    ],
    started: await startedOn(app, [commit]),
  };
};

const dayScenario = async (app: Checks): Promise<Reply> => {
  const commit = next(app);
  const answers = [await runUnlessFresh(app, { commit })];

  app.clock.advance(23 * hour);
  answers.push(await runUnlessFresh(app, { commit }));

  app.clock.advance(2 * hour);
  answers.push(await runUnlessFresh(app, { commit }));

  return { op: "day", answers, started: await startedOn(app, [commit]) };
};

const fast = async (app: Checks): Promise<Reply> => {
  const commit = next(app);
  const speed = "fast";

  return {
    op: "fast",
    answers: [
      await runUnlessFresh(app, { commit, speed, session: "ses_a" }),
      await runUnlessFresh(app, { commit, speed, session: "ses_a" }),
      await runUnlessFresh(app, { commit, speed, session: "ses_b" }),
      await runUnlessFresh(app, { commit, speed, session: "ses_a" }),
    ],
    started: await startedOn(app, [commit]),
  };
};

const ci = async (app: Checks): Promise<Reply> => {
  const green = next(app);
  const red = next(app);

  const reported = async (commit: Sha, passed: boolean) => {
    const started = await asPlugin(app, (client) =>
      client["checks.start"]({
        key: `${app.seed}:${app.calls++}`,
        repo,
        commit,
        name: "ci:CI",
        kind: "suite",
        speed: "full",
        inputs: "ci",
        ran: Ran.cases.Ci.make({ url: `https://ci.example.com/${commit}` }),
      }),
    );

    await asPlugin(app, (client) =>
      client["checks.finish"]({
        check: started.id,
        passed,
        summary: passed ? "Green." : "Red.",
      }),
    );
  };

  await reported(green, true);
  await reported(red, false);

  return {
    op: "ci",
    answers: [
      await runUnlessFresh(app, { commit: green }),
      await runUnlessFresh(app, { commit: green, name: "mise run lint" }),
      await runUnlessFresh(app, { commit: green, name: "mise run test:tear" }),
      await runUnlessFresh(app, { commit: red }),
      await runUnlessFresh(app, { commit: red }),
    ],
    started: await startedOn(app, [green, red]),
  };
};

const scenario: Record<Scenario, (app: Checks) => Promise<Reply>> = {
  again,
  failed,
  commit: commitScenario,
  inputs,
  day: dayScenario,
  fast,
  ci,
};

const system = host<Checks, Act, Reply, Snap>({
  open: async (ctx) =>
    Object.assign(
      await openApp(ctx, {
        workers: false,
        ciChecks: { [repo]: { CI: [test_, "mise run lint"] } },
      }),
      { last: undefined, commits: 0 },
    ),
  act: async (app, a) => {
    app.last = await scenario[a.op](app);

    return app.last;
  },
  observe: async (app) => ({
    last: app.last,
    running: (
      await asPlugin(app, (client) =>
        client["checks.list"]({ repo, states: ["running"], limit: 100 }),
      )
    ).length,
  }),
  close: closeApp,
});

/** What each scenario's queries should have answered, and how many it ran. */
const expected: Record<
  Scenario,
  { readonly answers: ReadonlyArray<string>; readonly started: number }
> = {
  again: {
    answers: ["Stale never-ran", "Fresh", "Fresh"],
    started: 1,
  },
  failed: {
    answers: ["Stale never-ran", "Stale failed", "Stale failed", "Fresh"],
    started: 3,
  },
  commit: {
    answers: ["Stale never-ran", "Stale never-ran", "Fresh", "Fresh"],
    started: 2,
  },
  inputs: {
    answers: ["Stale never-ran", "Stale inputs-changed", "Fresh", "Fresh"],
    started: 2,
  },
  day: {
    answers: ["Stale never-ran", "Fresh", "Stale older-than-24h"],
    started: 2,
  },
  fast: {
    answers: ["Stale never-ran", "Fresh", "Stale other-session", "Fresh"],
    started: 2,
  },
  ci: {
    answers: ["Fresh", "Fresh", "Stale never-ran", "Stale never-ran", "Fresh"],
    started: 4,
  },
};

export default test<Act, State, { system: typeof system }>({
  id: "checks",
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

    if (snap.last !== undefined)
      expect(
        { answers: snap.last.answers, started: snap.last.started },
        `${snap.last.op}-runs-only-what-is-stale`,
      ).toEqual(expected[snap.last.op]);

    assert(
      snap.running === 0,
      "no-check-is-left-running",
      `${snap.running} still running`,
    );
  },
});
