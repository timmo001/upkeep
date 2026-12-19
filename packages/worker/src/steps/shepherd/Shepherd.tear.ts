/**
 * A Tear model of the `shepherd` step: its real `watch`, `fix` and `sweep`
 * (`check` then `act`, as the executor runs them) over the real GitHub, Work,
 * Held, Runs and Checks services on their `layerSql` over `:memory:`, real
 * Checkouts over a `file://` origin with a pull request branch, and the real
 * effect-gh client over a GitHub held in memory. Only the agent (it commits a
 * small fix and ends with the row it was told to pick) and the repository's
 * check are stood in for.
 *
 * Seeded actions: a failed check, a comment from someone with write access or
 * from a stranger, someone pushing the branch, the pull request merging, the
 * clock moving in or out of work time, a held fix being approved, sent back or
 * dropped; then `watch`, `fix` (held or not, the agent picking a row that
 * ships or asks, its check failing, someone pushing the branch or Work trying
 * `workOn` while it runs) and `sweep`. In a concurrent round the world moves
 * first, then every pass runs at once: two fixes race for the one branch.
 *
 * It checks that only one fix runs on a pull request at a time; that `workOn`
 * during a fix stops with `ShepherdFixRunning` and the claim is released
 * after; that nothing is pushed for a fix held for him or under `hold`, and
 * under `hold` nothing is said on GitHub or recorded either; that the branch
 * only moves forward and nothing anyone else pushed is lost; that no event is
 * fixed twice; that nothing is read or fixed out of work time for a work
 * repository, and the sweep resumes it; and that a merged pull request is let
 * go.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the model's fixtures need synchronous real git and files, outside the code under test */
import { cpSync } from "node:fs";
import { BunServices } from "@effect/platform-bun";
import {
  assert,
  choice,
  expect,
  host,
  test,
  type Choice,
} from "@anomaly/tear/mbt";
import { GitHub, layerHttpClient } from "@timmo001/effect-gh";
import { Service as GitHubRecords } from "@upkeep/api/github/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import {
  CoordinatorId,
  MachineId,
  RepoSlug,
  SessionId,
  WorkId,
} from "@upkeep/api/ids";
import { Service as Work } from "@upkeep/api/work/Service";
import { Trigger } from "@upkeep/api/automations/Schema";
import {
  isBound,
  type Finding,
  StepCall,
  StepFailed,
  type StepInput,
  type StepContext,
} from "@upkeep/api/steps";
import { layerSql as checksLayer } from "@upkeep/server/checks/Sql";
import { layerTest as configLayer } from "@upkeep/server/github/config";
import { layer as searchLayer } from "@upkeep/server/github/Search";
import { layerSql } from "@upkeep/server/github/Sql";
import { definition, recordedHttp } from "@upkeep/server/github/testing";
import { layer as tokensLayer } from "@upkeep/server/github/Tokens";
import { Fixture, layer as runsLayer } from "@upkeep/server/runs/testing";
import {
  Cause,
  Effect,
  Exit,
  FileSystem,
  Layer,
  ManagedRuntime,
  Option,
  Predicate,
  Random,
  Redacted,
  Result,
  Schema,
} from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";
import { AgentRun } from "../../agents/run/AgentRun.ts";
import { CheckRunner } from "../../agents/run/Checks.ts";
import {
  Checkouts,
  layer as checkoutsLayer,
} from "../../checkouts/Checkouts.ts";
import { layerAmbient } from "../../checkouts/GitAuth.ts";
import {
  outsidePush,
  removeRoot,
  seedOrigin,
  sh,
  tempRoot,
  tipOn,
  tryGit,
} from "../../checkouts/testing.ts";
import { layerOf } from "../../runtime/Config.ts";
import { GitHubAccess } from "../../runtime/GitHub.ts";
import { claimedRun } from "../../runtime/fixtures.ts";
import { layerWith as runLogLayer } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { step } from "./index.ts";

const repoName = "acme/widgets";

const branch = "feature";

const monday = Date.parse("2026-12-14T12:00:00.000Z");

const night = Date.parse("2026-12-14T23:30:00.000Z");

const hour = 3_600_000;

type Row = "ship" | "ask" | "failing-check";

type Mid = "none" | "workOn" | "outside";

type Mode = "watch" | "fix" | "sweep";

type Act =
  | { op: "event"; what: "comment" | "stranger" | "failure" }
  | { op: "outside" }
  | { op: "merge" }
  | { op: "clock"; at: "day" | "night" }
  | { op: "answer"; choice: "approve" | "send-back" | "drop" }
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
  tipBefore: Schema.optionalKey(Schema.String),
  tipAfter: Schema.optionalKey(Schema.String),
  landed: Schema.optionalKey(Schema.Number),
  forward: Schema.optionalKey(Schema.Boolean),
  agentCalls: Schema.optionalKey(Schema.Number),
  writes: Schema.optionalKey(Schema.Number),
  recorded: Schema.optionalKey(Schema.Number),
  workOn: Schema.optionalKey(Schema.String),
  claims: Schema.optionalKey(Schema.Number),
  merged: Schema.optionalKey(Schema.Boolean),
  state: Schema.optionalKey(Schema.String),
  answered: Schema.optionalKey(Schema.String),
});

type Reply = typeof Reply.Type;

const decodeReply = Schema.decodeUnknownSync(Reply);

const decodeRepo = Schema.decodeUnknownSync(RepoSlug);

const decodeMachine = Schema.decodeUnknownSync(MachineId);

const decodeCoordinator = Schema.decodeUnknownSync(CoordinatorId);

const decodeSession = Schema.decodeUnknownSync(SessionId);

interface Snap {
  readonly tip: string;
  readonly maxActive: number;
  readonly repeats: number;
  readonly claims: number;
  readonly heldOpen: number;
  readonly outsiders: number;
  readonly state: string;
}

interface Comment {
  readonly id: string;
  readonly login: string;
  readonly body: string;
  readonly at: number;
}

interface World {
  state: "OPEN" | "MERGED";
  failHead: string | null;
  readonly comments: Array<Comment>;
  writes: number;
  clock: number;
  readonly root: string;
}

interface Probe {
  calls: number;
  active: number;
  maxActive: number;
  repeats: number;
  /** What the agent does next. */
  row: Row;
  mid: Mid;
  workOn: string | null;
  work: WorkId | null;
  readonly prompts: Array<{
    readonly run: string;
    readonly ids: ReadonlyArray<string>;
  }>;
  readonly settled: Set<string>;
  readonly outsiders: Array<string>;
  checkFails: boolean;
}

const rowText: Readonly<Record<Row, string>> = {
  ship: "Small docs, strings, skill text",
  ask: "Turning down a person's comment",
  "failing-check": "Small docs, strings, skill text",
};

const decoder = new TextDecoder();

const textOf = (request: HttpClientRequest.HttpClientRequest) =>
  Predicate.isTagged(request.body, "Uint8Array")
    ? decoder.decode(request.body.body)
    : "{}";

const GraphqlBody = Schema.Struct({ query: Schema.String });

const json = (
  request: HttpClientRequest.HttpClientRequest,
  status: number,
  body: Schema.Json,
) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    ),
  );

const iso = (at: number) => new Date(at).toISOString();

const headOf = (world: World) => tipOn(world.root, repoName, branch) ?? "";

/** GitHub as the step reads it: one pull request on `feature`, answered from the world and the origin's branch. */
const newClient = (world: World, writes: { n: number }) =>
  HttpClient.make((request, url) => {
    const path = decodeURIComponent(url.pathname);

    if (path === "/graphql") {
      const { query } = Schema.decodeUnknownSync(
        Schema.fromJsonString(GraphqlBody),
      )(textOf(request));

      if (query.includes("mutation")) {
        writes.n += 1;

        return json(request, 200, { data: {} });
      }

      if (query.includes("pullRequests(")) {
        return json(request, 200, {
          data: { repository: { pullRequests: { nodes: [] } } },
        });
      }

      const head = headOf(world);
      const failing = world.failHead === head;
      const full = query.includes("reviewThreads");

      const rollup = {
        state: failing ? "FAILURE" : "SUCCESS",
        ...(full && {
          contexts: {
            nodes: failing
              ? [
                  {
                    __typename: "CheckRun",
                    name: "ci",
                    status: "COMPLETED",
                    conclusion: "FAILURE",
                    detailsUrl: "https://ci.example.test/1",
                    completedAt: iso(world.clock),
                  },
                ]
              : [],
          },
        }),
      };

      return json(request, 200, {
        data: {
          ...(full && { viewer: { login: "me" } }),
          repository: {
            defaultBranchRef: { name: "main" },
            pullRequest: {
              number: 1,
              title: "Feature",
              url: `https://github.com/${repoName}/pull/1`,
              state: world.state,
              merged: world.state === "MERGED",
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              headRefOid: head,
              headRefName: branch,
              baseRefName: "main",
              isCrossRepository: false,
              maintainerCanModify: true,
              headRepository: { nameWithOwner: repoName },
              stack: null,
              commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] },
              ...(full && {
                reviews: { nodes: [] },
                reviewThreads: { nodes: [] },
                comments: {
                  nodes: world.comments.map((each) => ({
                    id: each.id,
                    author: { login: each.login },
                    authorAssociation: "NONE",
                    body: each.body,
                    createdAt: iso(each.at),
                    url: `https://github.com/${repoName}/pull/1#${each.id}`,
                  })),
                },
              }),
            },
          },
        },
      });
    }

    const permission = /\/collaborators\/([^/]+)\/permission$/.exec(path);

    if (permission !== null)
      return json(request, 200, {
        permission: permission[1] === "reviewer" ? "write" : "read",
      });

    if (request.method === "GET") return json(request, 200, []);

    writes.n += 1;

    return json(request, 200, {});
  });

const githubLayer = (client: HttpClient.HttpClient) =>
  Layer.effect(
    GitHubAccess,
    Effect.gen(function* () {
      const github = yield* GitHub;

      return GitHubAccess.of({
        client: () => Effect.succeed(github),
        asUser: () => Effect.succeed(github),
        token: () => Effect.succeed(Option.none()),
      });
    }),
  ).pipe(
    Layer.provide(
      layerHttpClient({ token: Redacted.make("token") }).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
        Layer.provide(BunServices.layer),
      ),
    ),
  );

/** The agent: a session that commits one small file on the branch and ends with the row it was told to pick. */
const agentLayer = (probe: Probe, world: World) =>
  Layer.effect(
    AgentRun,
    Effect.gen(function* () {
      const checkouts = yield* Checkouts;
      const work = yield* Work;
      const fs = yield* FileSystem.FileSystem;

      return AgentRun.of({
        run: (request) =>
          Effect.gen(function* () {
            const current = yield* CurrentRun;
            const ids = [...new Set(request.prompt.match(/ev\d+/g) ?? [])];

            probe.calls += 1;
            probe.active += 1;
            probe.maxActive = Math.max(probe.maxActive, probe.active);
            probe.prompts.push({ run: current.run.id, ids });

            const failed = (message: string) =>
              new StepFailed({ step: "agent", message, transient: false });

            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                probe.active -= 1;
              }),
            );

            const worktree = yield* checkouts
              .worktree({
                repo: decodeRepo(repoName),
                ...(request.ref !== undefined && { ref: request.ref }),
                name: "agent",
                run: current.run.id,
              })
              .pipe(Effect.mapError((error) => failed(error.message)));

            yield* fs
              .writeFileString(
                `${worktree.path}/fix-${probe.calls}.txt`,
                "fix\n",
              )
              .pipe(Effect.mapError((error) => failed(String(error))));

            yield* checkouts
              .commit(worktree, {
                message: `Fix ${current.run.id}`,
                run: current.run.id,
              })
              .pipe(Effect.mapError((error) => failed(error.message)));

            if (probe.mid === "workOn" && probe.work !== null) {
              const claimed = yield* work
                .workOn({
                  work: probe.work,
                  repo: decodeRepo(repoName),
                  branch,
                })
                .pipe(Effect.result);

              probe.workOn = Result.isFailure(claimed)
                ? claimed.failure._tag
                : "claimed";
            }

            if (probe.mid === "outside") {
              const seq = probe.outsiders.length;

              probe.outsiders.push(
                outsidePush(
                  world.root,
                  repoName,
                  branch,
                  `m-${seq}-${probe.calls}.txt`,
                  `${seq}-${probe.calls}`,
                  `outside meanwhile ${seq}`,
                ),
              );
            }

            yield* Effect.yieldNow;
            yield* Effect.yieldNow;

            return {
              outcome: {
                outcome: "done",
                summary: "Fixed what came in",
                findings: [],
                outputs: [],
                agent: true,
              },
              text: `Fixed what came in.\nRow: ${rowText[probe.row]}\nEvidence: it ran`,
              session: decodeSession("ses_model"),
              worktree,
            };
          }),
      });
    }),
  );

const checkLayer = (probe: Probe) =>
  Layer.succeed(
    CheckRunner,
    CheckRunner.of({
      run: () =>
        Effect.succeed({
          passed: !probe.checkFails,
          skipped: false,
          summary: probe.checkFails ? "1 failed" : "ok",
        }),
    }),
  );

interface App {
  readonly runtime: ReturnType<typeof makeRuntime>;
  readonly world: World;
  readonly probe: Probe;
  readonly seed: string;
  readonly calls: { n: number };
  readonly runs: { n: number };
  readonly counter: { n: number };
  readonly writes: { n: number };
  work: string;
  /** The tip every pass starts from, for what a held fix was answered on. */
  merged: boolean;
}

const configFile = {
  settings: {
    shepherd: {
      workRepos: [repoName],
      checks: { [repoName]: "true" },
    },
  },
};

const makeRuntime = (
  root: string,
  world: World,
  probe: Probe,
  writes: { n: number },
) => {
  const server = layerSql.pipe(
    Layer.provideMerge(checksLayer),
    Layer.provideMerge(
      Layer.mergeAll(tokensLayer, searchLayer).pipe(
        Layer.provide(recordedHttp(() => ({ status: 404, body: {} }))),
      ),
    ),
    Layer.provideMerge(configLayer()),
    Layer.provideMerge(runsLayer({ now: monday })),
  );

  const checkouts = checkoutsLayer({
    mirrors: `${root}/mirrors`,
    worktrees: `${root}/worktrees`,
    remote: `file://${root}/origins/{repo}.git`,
    author: { name: "Upkeep", email: "upkeep@example.test" },
  }).pipe(Layer.provide(layerAmbient), Layer.provide(BunServices.layer));

  return ManagedRuntime.make(
    Layer.mergeAll(
      agentLayer(probe, world),
      checkLayer(probe),
      githubLayer(newClient(world, writes)),
      runLogLayer(),
      layerOf(configFile),
    ).pipe(
      Layer.provideMerge(checkouts),
      Layer.provideMerge(BunServices.layer),
      Layer.provideMerge(server),
    ),
  );
};

const contextFor = (current: CurrentRun["Service"]): StepContext => ({
  run: current.run.id,
  automation: current.automation,
  coordinator: current.coordinator,
  machine: current.machine,
  bindings: { repo: decodeRepo(repoName), pr: 1 },
  hold: current.hold,
});

const inputFor = (mode: Mode): StepInput<"shepherd"> => {
  const call = StepCall.cases.shepherd.make({
    mode,
    repo: decodeRepo(repoName),
    pr: 1,
  });

  if (!isBound(call) || !Predicate.isTagged(call, "shepherd"))
    throw new Error("The shepherd step's call didn't bind");

  return call;
};

const on = <A, E>(
  app: App,
  effect: Effect.Effect<
    A,
    E,
    ManagedRuntime.ManagedRuntime.Services<App["runtime"]>
  >,
) =>
  app.runtime.runPromiseExit(
    effect.pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
  );

/** The pull request's events recorded so far, of every kind. */
const recordedCount = Effect.gen(function* () {
  const records = yield* GitHubRecords;

  return (yield* records.shepherdEvents({
    repo: decodeRepo(repoName),
    number: 1,
    limit: 500,
  })).length;
});

const claimsOf = Effect.gen(function* () {
  const work = yield* Work;

  return (yield* work.claims({ repo: decodeRepo(repoName) })).length;
});

const openHeld = Effect.gen(function* () {
  const held = yield* Held;

  return (yield* held.list({})).filter(
    (each) =>
      each.state === "open" &&
      each.choices.length > 0 &&
      each.title.includes("#1"),
  );
});

const forwardOf = (world: World, before: string, after: string) =>
  before === "" ||
  before === after ||
  tryGit(originOf(world), ["merge-base", "--is-ancestor", before, after]) === 0;

const originOf = (world: World) => `${world.root}/origins/${repoName}.git`;

/** How many commits the agent made in `run` are on the branch on origin. */
const landedBy = (world: World, run: string) =>
  sh(originOf(world), ["log", "--format=%s", `refs/heads/${branch}`])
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
      const exit = await on(
        app,
        Effect.gen(function* () {
          const held = yield* Held;
          const [item] = yield* openHeld;

          if (item === undefined) return "none";

          yield* held.answer({
            held: item.id,
            choice: a.choice,
            ...(a.choice === "send-back" && { text: "please do it again" }),
            from: "dashboard",
          });

          return a.choice;
        }),
      );

      return {
        op: a.op,
        answered: Exit.isSuccess(exit) ? exit.value : "failed",
      };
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
      const promptsBefore = probe.prompts.length;
      const isNight = world.clock === night;

      const run = `run_${app.runs.n}`;

      const claimed = claimedRun({
        id: run,
        leaseUntil: 0,
        hold,
        steps: [inputFor(mode)],
      });

      const current: CurrentRun["Service"] = {
        run: claimed,
        step: "shepherd",
        index: 0,
        automation: claimed.automation,
        coordinator: claimed.coordinator,
        machine: decodeMachine("worker-a"),
        fired: claimed.fired,
        bindings: claimed.bindings,
        hold,
        previous: [],
      };

      const exit = await on(
        app,
        Effect.gen(function* () {
          const before = yield* recordedCount;
          const input = inputFor(mode);
          const context = contextFor(current);

          const found: ReadonlyArray<Finding> = yield* step.check(
            input,
            context,
          );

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
        findings: Exit.isSuccess(exit) ? exit.value.findings : 0,
        tipBefore,
        tipAfter,
        landed: landedBy(world, run),
        forward: forwardOf(world, tipBefore, tipAfter),
        agentCalls: probe.calls - callsBefore,
        writes: app.writes.n - writesBefore,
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

/** The origin every trial starts from, built once and copied. */
const template = (() => {
  let made: string | undefined;

  return () => {
    if (made !== undefined) return made;

    made = tempRoot();

    const built = made;

    process.on("exit", () => removeRoot(built));

    seedOrigin(made, repoName);
    outsidePush(made, repoName, branch, "f.txt", "f", "Feature");

    return made;
  };
})();

const shepherdHost = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const root = tempRoot();

    cpSync(`${template()}/origins`, `${root}/origins`, { recursive: true });

    const world: World = {
      state: "OPEN",
      failHead: null,
      comments: [],
      writes: 0,
      clock: monday,
      root,
    };

    const probe: Probe = {
      calls: 0,
      active: 0,
      maxActive: 0,
      repeats: 0,
      row: "ship",
      mid: "none",
      workOn: null,
      work: null,
      prompts: [],
      settled: new Set(),
      outsiders: [],
      checkFails: false,
    };

    const writes = { n: 0 };
    const runtime = makeRuntime(root, world, probe, writes);

    const work = await runtime.runPromise(
      Effect.gen(function* () {
        const fixture = yield* Fixture;
        const records = yield* GitHubRecords;
        const items = yield* Work;

        yield* fixture.put(
          definition(
            "shepherd",
            [Trigger.cases.ByHand.make({})],
            [StepCall.cases.shepherd.make({ mode: "watch" })],
          ),
        );

        yield* records.shepherdAdd({ repo: decodeRepo(repoName), number: 1 });

        const created = yield* items.create({
          kind: "task",
          title: "Work on the feature",
          stages: ["build"],
          coordinator: decodeCoordinator("general"),
        });

        return created.id;
      }),
    );

    probe.work = work;

    return {
      runtime,
      world,
      probe,
      seed: ctx.seed.toString(),
      calls: { n: 0 },
      runs: { n: 0 },
      counter: { n: 0 },
      writes,
      work,
      merged: false,
    };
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
    };
  },
  close: async (app) => {
    await app.runtime.dispose();
    removeRoot(app.world.root);
  },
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
      choice<Act>({ op: "outside" }),
      choice<Act>({ op: "merge" }),
      choice<Act>({ op: "clock", at: "night" }),
      choice<Act>({ op: "clock", at: "day" }, 2),
      choice<Act>({ op: "answer", choice: "approve" }),
      choice<Act>({ op: "answer", choice: "send-back" }),
      choice<Act>({ op: "answer", choice: "drop" }),
      choice<Act>({ op: "watch", hold: false }, 3),
      choice<Act>({ op: "watch", hold: true }),
      choice<Act>({ op: "sweep", hold: false }, 2),
      choice<Act>({ op: "sweep", hold: true }),
      ...(["ship", "ask", "failing-check"] as const).flatMap((row) =>
        (["none", "workOn", "outside"] as const).flatMap((mid) => [
          choice<Act>(
            { op: "fix", hold: false, row, mid },
            row === "ship" ? 3 : 2,
          ),
          choice<Act>({ op: "fix", hold: true, row, mid }),
        ]),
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
    }

    if (raw.outcome === "held")
      assert(
        raw.landed === 0,
        "nothing-is-pushed-for-a-fix-held-for-him",
        `${raw.row}`,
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

    if (raw.op === "sweep" && raw.merged === true && raw.hold !== true)
      assert(
        raw.state === "stopped",
        "a-merged-pull-request-is-let-go",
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
    expect(snap.heldOpen <= 1, "one-held-fix-per-pull-request").toEqual(true);
    expect(
      snap.outsiders,
      "a-branch-pushed-meanwhile-is-never-overwritten",
    ).toEqual(0);
  },
});
