/**
 * A Tear model of the `ci` step: its real `check` and `act` against a GitHub
 * API held in memory (one repository's workflow runs, jobs, logs and the
 * machine's failure notifications), a worktree and check runner that don't
 * touch a disk, and the real Runs, Log, Held, Coordinators, Automations and
 * Infra on `layerSql` over `:memory:` with the worker's real step state.
 * Seeded, a burst of events: pushes, runs that go on and then pass, fail or
 * only run out of GitHub's rate limit, and the same commit or an older one
 * named again and again.
 *
 * Against a small model of which failures are open, it checks that a check
 * names exactly what the model expects (nothing for a commit that isn't the
 * head, a transient failure while a run goes on or when it only ran out of
 * the rate limit, green only with a failure open, red once per commit); that
 * a red head SHA gets one red finding set once it's acted on, however many
 * events name it; and that red then green logs exactly one "green again" and
 * dismisses the failure notifications.
 */
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { Service as Log } from "@upkeep/api/log/Service";
import type { Finding } from "@upkeep/api/steps";
import { Effect, Exit, ManagedRuntime, Random, Result, Schema } from "effect";
import { act as actCi, check as checkCi } from "./index.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import {
  context,
  input,
  layer,
  newFake,
  repo,
  run,
  shaOf,
  workflow,
  type Fake,
} from "./testing.ts";

type Outcome = "success" | "failure" | "limited";

type Act =
  | { op: "push" }
  | { op: "finish"; outcome: Outcome }
  | { op: "check"; stale: boolean }
  | { op: "act"; local: boolean };

const Reply = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("check"),
    sha: Schema.String,
    keys: Schema.Array(Schema.String),
    failure: Schema.NullOr(Schema.Struct({ transient: Schema.Boolean })),
  }),
  Schema.Struct({
    op: Schema.Literal("act"),
    ok: Schema.Boolean,
    outcome: Schema.String,
    threads: Schema.Number,
    localRuns: Schema.Number,
  }),
  Schema.Struct({ op: Schema.Literal("outside") }),
]);

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);

interface Model {
  pushes: number;
  runs: Record<
    string,
    { status: "in_progress" | "completed"; failed: boolean; limited: boolean }
  >;
  /** The commit a failure is open at, once a red finding was acted on. */
  open: string | undefined;
  /** What the last check found, and the commit it was about. */
  pending: { keys: Array<string>; sha: string } | null;
  /** Times a red finding set for each commit was acted on. */
  reported: Record<string, number>;
  greens: number;
  reds: number;
}

interface Seen {
  reds: number;
  greens: number;
  transient: number;
  stale: number;
  repeated: number;
  model: Model;
}

interface Snap {
  readonly greenLogs: number;
  readonly threads: number;
  readonly localRuns: number;
  readonly pending: number;
}

const short = (sha: string) => sha.slice(0, 7);

const redKey = (sha: string) => `ci:${repo}:${workflow}:red@${short(sha)}`;

const greenKey = `ci:${repo}:${workflow}:green`;

const newRuntime = (fake: Fake) => ManagedRuntime.make(layer(fake));

interface App {
  readonly runtime: ReturnType<typeof newRuntime>;
  readonly fake: Fake;
  readonly seed: string;
  readonly calls: { n: number };
  pushes: number;
  threads: number;
  pending: { findings: ReadonlyArray<Finding>; sha: string } | null;
}

const ciHost = host<App, Act, Reply, Snap>({
  open: (ctx) => {
    const fake = newFake();

    return {
      runtime: newRuntime(fake),
      fake,
      seed: ctx.seed.toString(),
      calls: { n: 0 },
      pushes: 0,
      threads: 0,
      pending: null,
    };
  },
  act: async (app, a): Promise<Reply> => {
    const exec = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        ManagedRuntime.ManagedRuntime.Services<App["runtime"]> | CurrentRun
      >,
    ) => {
      app.calls.n += 1;

      return app.runtime.runPromiseExit(
        effect.pipe(
          Effect.provideService(CurrentRun, run(app.calls.n)),
          Random.withSeed(`${app.seed}:${app.calls.n}`),
        ),
      );
    };

    const { fake } = app;

    switch (a.op) {
      case "push":
        app.pushes += 1;
        fake.head = shaOf(app.pushes);
        fake.runs.set(fake.head, {
          status: "in_progress",
          conclusion: null,
          limited: false,
        });

        return { op: "outside" };

      case "finish": {
        const found = fake.runs.get(fake.head);

        if (found === undefined || found.status === "completed")
          return { op: "outside" };

        found.status = "completed";
        found.conclusion = a.outcome === "success" ? "success" : "failure";
        found.limited = a.outcome === "limited";

        if (a.outcome !== "success") {
          app.threads += 1;

          fake.threads.set(`t${app.threads}`, {
            id: `t${app.threads}`,
            title: `${workflow} workflow run failed for main branch`,
            unread: true,
          });
        }

        return { op: "outside" };
      }

      case "check": {
        const sha =
          a.stale && app.pushes > 1 ? shaOf(app.pushes - 1) : fake.head;

        const exit = await exec(
          Effect.result(checkCi(input(sha), context(app.calls.n + 1))),
        );

        if (!Exit.isSuccess(exit)) throw new Error("check died");

        const result = exit.value;

        if (Result.isSuccess(result))
          app.pending = { findings: result.success, sha };

        return {
          op: "check",
          sha,
          keys: Result.isSuccess(result)
            ? result.success.map((finding) => finding.key)
            : [],
          failure: Result.isFailure(result)
            ? { transient: result.failure.transient }
            : null,
        };
      }

      case "act": {
        const pending = app.pending;
        const before = fake.counters.localRuns;

        fake.counters.localPasses = a.local;

        if (pending === null) return { op: "outside" };

        const exit = await exec(
          Effect.result(
            actCi(
              pending.findings,
              input(pending.sha),
              context(app.calls.n + 1),
            ),
          ),
        );

        if (!Exit.isSuccess(exit)) throw new Error("act died");

        if (Result.isSuccess(exit.value)) app.pending = null;

        return {
          op: "act",
          ok: Result.isSuccess(exit.value),
          outcome: Result.isSuccess(exit.value)
            ? exit.value.success.outcome
            : "failed",
          threads: fake.threads.size,
          localRuns: fake.counters.localRuns - before,
        };
      }
    }
  },
  observe: async (app): Promise<Snap> => {
    const logged = await app.runtime.runPromiseExit(
      Effect.flatMap(Log, (log) => log.read({ kinds: ["run"], limit: 500 })),
    );

    return {
      greenLogs: Exit.isSuccess(logged)
        ? logged.value.entries.filter(
            (entry) => entry.text === `${repo} CI is green again`,
          ).length
        : -1,
      threads: app.fake.threads.size,
      localRuns: app.fake.counters.localRuns,
      pending: app.pending?.findings.length ?? 0,
    };
  },
  close: (app) => app.runtime.dispose(),
});

export default test<Act, Seen, { ci: typeof ciHost }>({
  id: "ci-step",
  maxSteps: 18,
  hosts: { ci: ciHost },
  state: () => ({
    reds: 0,
    greens: 0,
    transient: 0,
    stale: 0,
    repeated: 0,
    model: {
      pushes: 0,
      runs: {},
      open: undefined,
      pending: null,
      reported: {},
      greens: 0,
      reds: 0,
    },
  }),
  choices(w): Array<Choice<Act>> {
    const model = w.state.model;
    const pending = (w.snapshots.ci?.pending ?? 0) > 0;
    const headRun = model.runs[shaOf(model.pushes)];
    const going = headRun?.status === "in_progress";

    return [
      ...(model.pushes < 9 && !going ? [choice<Act>({ op: "push" }, 3)] : []),
      ...(going
        ? [
            choice<Act>(
              { op: "finish", outcome: "success" },
              model.open === undefined ? 3 : 8,
            ),
            choice<Act>({ op: "finish", outcome: "failure" }, 3),
            choice<Act>({ op: "finish", outcome: "limited" }),
          ]
        : []),
      choice<Act>({ op: "check", stale: false }, 4),
      choice<Act>({ op: "check", stale: true }),
      ...(pending
        ? [
            choice<Act>({ op: "act", local: false }, 10),
            choice<Act>({ op: "act", local: true }, 4),
          ]
        : []),
    ];
  },
  act(w, a) {
    w.hosts.ci.send(a);
  },
  reply(w, sent, rawReply) {
    const reply = decodeReply(rawReply);
    const action = sent.action;
    const model = w.state.model;
    const head = shaOf(model.pushes);

    if (reply.op === "outside") {
      if (action.op === "push") {
        model.pushes += 1;
        model.runs[shaOf(model.pushes)] = {
          status: "in_progress",
          failed: false,
          limited: false,
        };
      }

      if (action.op === "finish") {
        const found = model.runs[head];

        if (found !== undefined && found.status === "in_progress") {
          found.status = "completed";
          found.failed = action.outcome !== "success";
          found.limited = action.outcome === "limited";
        }
      }

      return;
    }

    if (reply.op === "check") {
      const found = model.runs[reply.sha];
      const isHead = reply.sha === head;

      // What the model says of this commit
      const expected: { keys: Array<string>; transient: boolean } = (() => {
        if (found === undefined || !isHead)
          return { keys: [], transient: false };

        if (found.status === "in_progress")
          return { keys: [], transient: true };

        if (!found.failed)
          return {
            keys: model.open === undefined ? [] : [greenKey],
            transient: false,
          };

        if (model.open === reply.sha) return { keys: [], transient: false };

        return found.limited
          ? { keys: [], transient: true }
          : { keys: [redKey(reply.sha)], transient: false };
      })();

      if (expected.transient) {
        w.state.transient += 1;
        assert(
          reply.failure !== null,
          "a-run-going-on-or-limited-is-tried-again",
          "it passed",
        );
        assert(
          reply.failure?.transient === true,
          "a-run-going-on-or-limited-is-transient",
          "it failed for good",
        );

        return;
      }

      assert(
        reply.failure === null,
        "a-settled-commit-doesn-t-fail",
        String(reply.failure?.transient),
      );

      expect(reply.keys, "a-check-finds-what-the-model-expects").toEqual(
        expected.keys,
      );

      if (!isHead) w.state.stale += 1;

      if (model.reported[reply.sha] !== undefined && found?.failed === true)
        w.state.repeated += 1;

      model.pending = { keys: [...reply.keys], sha: reply.sha };

      return;
    }

    // act
    const pending = model.pending;

    if (pending === null) return;

    assert(reply.ok, "a-found-set-is-acted-on", reply.outcome);

    const red = pending.keys.some((key) => key.includes(":red@"));
    const green = pending.keys.includes(greenKey);

    if (red) {
      model.open = pending.sha;
      model.reported[pending.sha] = (model.reported[pending.sha] ?? 0) + 1;
      model.reds += 1;
      w.state.reds += 1;

      assert(
        (model.reported[pending.sha] ?? 0) === 1,
        "one-red-finding-set-per-red-head-sha",
        pending.sha,
      );
      expect(reply.localRuns, "a-red-finding-runs-the-checks-once").toEqual(1);
    }

    if (green) {
      model.open = undefined;
      model.greens += 1;
      w.state.greens += 1;

      expect(reply.localRuns, "a-green-finding-runs-no-checks").toEqual(0);
      expect(
        reply.threads,
        "green-dismisses-the-failure-notifications",
      ).toEqual(0);
    }

    model.pending = null;
  },
  check(w) {
    const snap = w.snapshots.ci;

    expect(
      snap.greenLogs,
      "red-then-green-logs-exactly-one-green-again",
    ).toEqual(w.state.model.greens);
    expect(snap.localRuns, "the-checks-run-once-per-red-act").toEqual(
      w.state.model.reds,
    );

    if (w.state.reds > 0) w.collect("red-acted");

    if (w.state.greens > 0) w.collect("red-then-green");

    if (w.state.transient > 0) w.collect("transient");

    if (w.state.stale > 0) w.collect("superseded-sha-named");

    if (w.state.repeated > 0) w.collect("reported-sha-named-again");
  },
  cover: { "red-acted": 5, "red-then-green": 3, transient: 3 },
});
