/**
 * Stand-ins for the `ci` step's Tear model: a GitHub API held in memory (one
 * repository's workflow runs and jobs, the default branch's head, the
 * failure notifications of the machine's login), served to the real
 * `@timmo001/effect-gh` client as an `HttpClient`, with a worktree and a
 * check runner that don't touch a disk, over the real runtime services on
 * the server's real layers over `:memory:`, the worker's real step state and
 * run log, the server's real Sessions, and a test clock.
 */
import { BunServices } from "@effect/platform-bun";
import { GitHub, layerHttpClient } from "@timmo001/effect-gh";
import { Service as Infra } from "@upkeep/api/infra/Service";
import {
  AutomationId,
  CoordinatorId,
  MachineId,
  RepoSlug,
  RunId,
  Sha,
} from "@upkeep/api/ids";
import {
  isBound,
  StepCall,
  type StepContext,
  type StepInput,
} from "@upkeep/api/steps";
import { definitionOf, Fixture } from "@upkeep/server/runs/testing";
import { layer as sessionsLayer } from "@upkeep/server/sessions/testing";
import { Effect, Layer, Option, Predicate, Redacted, Schema } from "effect";
import {
  HttpClient,
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http";
import { CheckRunner } from "../../agents/run/Checks.ts";
import { Checkouts } from "../../checkouts/Checkouts.ts";
import { claimedRun } from "../../runtime/fixtures.ts";
import { WorkerConfig } from "../../runtime/Config.ts";
import { GitHubAccess } from "../../runtime/GitHub.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { layer as stepStateLayer } from "../../runtime/StepState.ts";
import type { Current } from "../../runtime/Steps.ts";

export const automation = "ci-watch";

export const repo = Schema.decodeUnknownSync(RepoSlug)("acme/widgets");

export const workflow = "CI";

export const shaOf = (push: number) =>
  Schema.decodeUnknownSync(Sha)(String(push % 10).repeat(40));

export interface FakeRun {
  /** Whether it is over. */
  status: "in_progress" | "completed";
  conclusion: "success" | "failure" | null;
  /** A failure that only ran out of GitHub's rate limit. */
  limited: boolean;
}

export interface Notification {
  readonly id: string;
  readonly title: string;
  unread: boolean;
}

export interface Fake {
  /** The default branch's head. */
  head: string;
  /** Who made the head commit, as GitHub says. */
  commit: { message: string; author: { login: string; type: string } };
  /** The runs on each commit. */
  readonly runs: Map<string, FakeRun>;
  /** Other workflows' runs on each commit, by workflow. */
  readonly others: Map<string, Map<string, FakeRun>>;
  readonly threads: Map<string, Notification>;
  readonly counters: {
    /** What the local checks answer. */
    localPasses: boolean;
    /** How many times they ran. */
    localRuns: number;
  };
  /** What the local checks wait for before they answer. */
  checking: Effect.Effect<void>;
  readonly client: HttpClient.HttpClient;
}

const json = (
  request: HttpClientRequest.HttpClientRequest,
  status: number,
  body: Schema.Json,
) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      new Response(status === 204 ? null : JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    ),
  );

const text = (request: HttpClientRequest.HttpClientRequest, body: string) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    ),
  );

export const rateLimitLog = [
  "2026-12-14T12:00:00.0000000Z ##[group]Run mise run check",
  "2026-12-14T12:00:01.0000000Z gh: API rate limit exceeded for installation",
  "2026-12-14T12:00:02.0000000Z ##[error]Process completed with exit code 1.",
].join("\n");

export const failingLog = [
  "2026-12-14T12:00:00.0000000Z ##[group]Run mise run check",
  "2026-12-14T12:00:01.0000000Z src/index.ts(3,1): error TS2322",
  "2026-12-14T12:00:02.0000000Z ##[error]Process completed with exit code 1.",
].join("\n");

export const newFake = (): Fake => {
  const runs = new Map<string, FakeRun>();
  const others = new Map<string, Map<string, FakeRun>>();
  const threads = new Map<string, Notification>();

  const fake: Fake = {
    head: shaOf(0),
    commit: {
      message: "Change the widgets",
      author: { login: "ann", type: "User" },
    },
    runs,
    others,
    threads,
    counters: { localPasses: false, localRuns: 0 },
    checking: Effect.void,
    client: HttpClient.make((request, url) => {
      const path = decodeURIComponent(url.pathname);

      if (path === `/repos/${repo}`)
        return json(request, 200, { default_branch: "main", archived: false });

      if (path === `/repos/${repo}/commits/main`)
        return json(request, 200, {
          sha: fake.head,
          commit: {
            message: fake.commit.message,
            author: { name: fake.commit.author.login },
          },
          author: fake.commit.author,
        });

      if (path === `/repos/${repo}/actions/runs`) {
        const sha = url.searchParams.get("head_sha") ?? "";
        const found = runs.get(sha);

        const all = [
          ...(found === undefined ? [] : [[workflow, found] as const]),
          ...(others.get(sha) ?? []),
        ];

        return json(request, 200, {
          workflow_runs: all.map(([name, each], index) => ({
            id: index + 1,
            name,
            event: "push",
            status: each.status,
            conclusion: each.conclusion,
            head_branch: "main",
            run_attempt: 1,
            html_url: `https://github.com/${repo}/actions/runs/${index + 1}`,
          })),
        });
      }

      if (/\/actions\/runs\/\d+\/jobs$/.test(path))
        return json(request, 200, {
          jobs: [
            {
              id: 7,
              name: "check",
              conclusion: "failure",
              steps: [{ name: "Run mise run check", conclusion: "failure" }],
            },
          ],
        });

      if (/\/actions\/jobs\/\d+\/logs$/.test(path)) {
        const limited = [...runs.entries()].some(
          ([sha, each]) => sha === fake.head && each.limited,
        );

        return text(request, limited ? rateLimitLog : failingLog);
      }

      if (path === "/notifications")
        return json(
          request,
          200,
          [...threads.values()].map((each) => ({
            id: each.id,
            unread: each.unread,
            subject: { title: each.title, type: "CheckSuite" },
            repository: { full_name: repo },
          })),
        );

      const thread = /^\/notifications\/threads\/(.+)$/.exec(path);

      if (thread?.[1] !== undefined && request.method === "DELETE") {
        threads.delete(thread[1]);

        return json(request, 204, null);
      }

      return json(request, 404, { message: "Not Found" });
    }),
  };

  return fake;
};

const clientOf = (http: HttpClient.HttpClient) =>
  Effect.gen(function* () {
    return yield* GitHub;
  }).pipe(
    Effect.provide(
      layerHttpClient({ token: Redacted.make("token") }).pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
        Layer.provide(BunServices.layer),
      ),
    ),
  );

/** Only a `ci` token carries Actions: read, as the server mints them; any other use is refused the workflow runs, jobs and logs as GitHub refuses an App token without it. */
const withoutActions = (fake: Fake) =>
  HttpClient.make((request, url) =>
    url.pathname.includes("/actions/")
      ? json(request, 403, {
          message: "Resource not accessible by integration",
        })
      : fake.client.execute(request),
  );

const access = (fake: Fake) =>
  Layer.effect(
    GitHubAccess,
    Effect.gen(function* () {
      const client = yield* clientOf(fake.client);
      const narrow = yield* clientOf(withoutActions(fake));

      return GitHubAccess.of({
        client: ({ use }) => Effect.succeed(use === "ci" ? client : narrow),
        asUser: () => Effect.succeed(client),
        token: () => Effect.succeed(Option.none()),
      });
    }),
  );

const unused = () => Effect.die("not used by ci");

const checkouts = Layer.succeed(
  Checkouts,
  Checkouts.of({
    mirror: unused,
    fetchRef: unused,
    worktree: (input) =>
      Effect.succeed({
        repo: input.repo,
        path: "/nowhere",
        base: Schema.decodeUnknownSync(Sha)("a".repeat(40)),
        ref: input.ref ?? "main",
      }),
    keep: unused,
    release: unused,
    open: unused,
    install: () => Effect.void,
    checkoutSubmodules: () => Effect.void,
    commit: unused,
    commits: unused,
    uncommitted: unused,
    authorEnv: {},
    push: unused,
    pushMany: unused,
    sweep: unused,
    submodules: unused,
  }),
);

const checks = (fake: Fake) =>
  Layer.succeed(
    CheckRunner,
    CheckRunner.of({
      run: () =>
        Effect.suspend(() => fake.checking).pipe(
          Effect.andThen(
            Effect.sync(() => {
              fake.counters.localRuns += 1;

              return {
                passed: fake.counters.localPasses,
                skipped: false,
                summary: fake.counters.localPasses
                  ? "ok"
                  : "src/index.ts: error",
              };
            }),
          ),
        ),
    }),
  );

const config = Layer.succeed(
  WorkerConfig,
  WorkerConfig.of({
    path: "worker.json",
    token: Option.none(),
    selfUpdate: Option.none(),
    tools: Option.none(),
    steps: [],
    section: (_key, schema) =>
      Effect.orDie(Schema.decodeUnknownEffect(schema)({})),
  }),
);

const setup = Layer.effectDiscard(
  Effect.gen(function* () {
    const fixture = yield* Fixture;
    const infra = yield* Infra;

    yield* fixture.put(definitionOf({ id: automation }));

    const settings = yield* infra.settings();

    yield* infra.setSettings(Object.assign({}, settings, { repos: [repo] }));
  }),
);

/** The step's real services over the stand-in GitHub, worktree and checks. */
export const layer = (fake: Fake) =>
  Layer.mergeAll(
    access(fake),
    stepStateLayer,
    checkouts,
    checks(fake),
    config,
    setup,
  ).pipe(
    Layer.provideMerge(runLogLayer),
    Layer.provideMerge(sessionsLayer()),
    Layer.provideMerge(BunServices.layer),
  );

/** What the step sees of its run; each act of the model is a run of its own, so its log rows are its own. */
export const run = (n: number): Current => {
  const claimed = claimedRun({
    id: `run_${n}`,
    automation,
    steps: [StepCall.cases.noop.make({})],
    leaseUntil: 0,
  });

  return {
    run: claimed,
    step: "ci",
    index: 0,
    automation: claimed.automation,
    coordinator: claimed.coordinator,
    machine: Schema.decodeUnknownSync(MachineId)("worker-a"),
    fired: claimed.fired,
    bindings: claimed.bindings,
    hold: claimed.hold,
    previous: [],
  };
};

/** The step's input, bound to `repo` and `sha` as Runs binds it from a firing. */
export const input = (sha: string): StepInput<"ci"> => {
  const call = StepCall.cases.ci.make({
    repo,
    sha: Schema.decodeUnknownSync(Sha)(sha),
  });

  if (!isBound(call) || !Predicate.isTagged(call, "ci"))
    throw new Error("The ci step's repo and sha didn't bind");

  return call;
};

export const context = (n: number): StepContext => ({
  run: Schema.decodeUnknownSync(RunId)(`run_${n}`),
  automation: Schema.decodeUnknownSync(AutomationId)(automation),
  coordinator: Schema.decodeUnknownSync(CoordinatorId)("upkeep"),
  machine: Schema.decodeUnknownSync(MachineId)("worker-a"),
  bindings: {},
  hold: false,
});
