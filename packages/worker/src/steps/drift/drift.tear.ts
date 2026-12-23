/**
 * A Tear model of the `drift` step: its real `check` and `act` over real git
 * (bare `file://` origins, Checkouts' real mirrors and worktrees, the update
 * commands run as `sh`), Runs, Held and Automations' real `layerSql` over
 * `:memory:`, and GitHub's releases served from memory to the real effect-gh
 * client. Three repositories: `acme/a` has two tools (a pin move, and one
 * whose update changes a file outside its pins, so needs a review), a source
 * and two branches that follow one another; `acme/b` has a tool whose update
 * command fails; `acme/c` has a pin move and its `tooling.yml` can be broken
 * and fixed from outside.
 *
 * Seeded, one action at a time: a tool or the source releases; someone else
 * pushes to a repository's default branch or to a branch that others follow,
 * or merges a parent into its child; `acme/c`'s file breaks and is fixed; a
 * race is armed, so an outside push lands on `acme/a` while its update
 * command is running; `check` and `act` run, held or not.
 *
 * It checks that a broken repository parks only itself and the rest carry on
 * (`acme/a` is never parked, `acme/c` only once it has been broken); that
 * what `check` finds is exactly what the origins and GitHub say is due, with
 * a branch found only when every branch above it is in step; that a release
 * needing a review never reaches an origin; that an outside push is never
 * lost to a leased push; that a check never pushes and a held run changes
 * nothing; that a failure is transient exactly when the push lost a race, and
 * the outcome is `failed` only when every repository failed; and that after a
 * clean `act`, one made on what `check` saw, a second `check` finds nothing
 * more to move.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- fixtures write files and read real git synchronously, outside the step under test */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { Service as Held } from "@upkeep/api/held/Service";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { StepCall, type Finding } from "@upkeep/api/steps";
import {
  Fixture,
  definitionOf,
  layer as runsLayer,
} from "@upkeep/server/runs/testing";
import {
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Option,
  Random,
  Redacted,
  Result,
  Schema,
} from "effect";
import {
  HttpClient,
  HttpClientResponse,
  type HttpClientRequest,
} from "effect/http";
import { CheckRunner } from "../../agents/run/Checks.ts";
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
import { layerOf as configLayer } from "../../runtime/Config.ts";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- a plain fixture that builds the run a step sees, not a service constructor
import { claimedRun, makeCurrent } from "../../runtime/fixtures.ts";
import { GitHubAccess } from "../../runtime/GitHub.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { layer as stepStateLayer } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import { Tracked } from "../../runtime/Tracked.ts";
import { step } from "./index.ts";
import { decode } from "./tooling.ts";
import { isNewer } from "./versions.ts";

const a = repoSlug("acme/a");
const b = repoSlug("acme/b");
const c = repoSlug("acme/c");

const tools = ["up/pin", "up/review", "up/fail", "up/spec"];

const toolingA = [
  "tools:",
  "  - repo: up/pin",
  "    reviewed: v1.0.0",
  "    update: sh ./update.sh",
  "    pins:",
  "      - pins/**",
  "  - repo: up/review",
  "    reviewed: v1.0.0",
  "    update: sh ./review.sh",
  "    pins:",
  "      - pins/**",
  "sources:",
  "  - name: Spec",
  "    links:",
  "      - https://github.com/up/spec",
  "    look:",
  "      - Anything new",
  "",
].join("\n");

const toolingB = [
  "tools:",
  "  - repo: up/fail",
  "    reviewed: v1.0.0",
  "    update: sh ./fail.sh",
  "",
].join("\n");

const toolingC = [
  "tools:",
  "  - repo: up/pin",
  "    reviewed: v1.0.0",
  "    update: sh ./update.sh",
  "    pins:",
  "      - pins/**",
  "",
].join("\n");

/** Writes the pin, and when the race is armed pushes someone else's commit to `acme/a` while it runs. */
const updateA = (root: string) =>
  [
    "mkdir -p pins",
    'echo "$1" > pins/version.txt',
    `if [ -f ${root}/race ]; then`,
    `  rm ${root}/race`,
    "  clone=$(mktemp -d)",
    `  git clone -q ${originOf(root, a)} "$clone"`,
    '  echo raced > "$clone/raced-$$.txt"',
    '  git -C "$clone" add -A',
    '  git -C "$clone" -c user.name=outside -c user.email=outside@example.test commit -q -m "raced $$"',
    '  git -C "$clone" push -q origin HEAD:main',
    `  git -C "$clone" rev-parse HEAD > ${root}/race-sha`,
    '  rm -rf "$clone"',
    "fi",
    "",
  ].join("\n");

const updateC = ["mkdir -p pins", 'echo "$1" > pins/version.txt', ""].join(
  "\n",
);

const reviewA = ["mkdir -p src", 'echo "$1" > src/generated.txt', ""].join(
  "\n",
);

const failB = ["echo nope >&2", "exit 1", ""].join("\n");

const seed = (root: string) => {
  for (const repo of [a, b, c]) seedOrigin(root, repo);

  const push = (repo: string, file: string, content: string) =>
    outsidePush(root, repo, "main", file, content, `Seed ${file}`);

  push(a, "tooling.yml", toolingA);
  push(a, "update.sh", updateA(root));
  push(a, "review.sh", reviewA);
  push(b, "tooling.yml", toolingB);
  push(b, "fail.sh", failB);
  push(c, "tooling.yml", toolingC);
  push(c, "update.sh", updateC);

  outsidePush(
    root,
    a,
    "feat-1",
    ".dot-branch.yml",
    "mode: rebase\nparent: main\n",
    "Follow main",
  );

  outsidePush(
    root,
    a,
    "feat-2",
    ".dot-branch.yml",
    "mode: rebase\nparent: feat-1\n",
    "Follow feat-1",
    "feat-1",
  );
};

const exists = (root: string, repo: string, ref: string, file: string) =>
  tryGit(originOf(root, repo), ["cat-file", "-e", `${ref}:${file}`]) === 0;

const fileOn = (root: string, repo: string, ref: string, file: string) =>
  exists(root, repo, ref, file)
    ? sh(originOf(root, repo), ["show", `${ref}:${file}`])
    : undefined;

const behind = (root: string, repo: string, child: string, parent: string) =>
  Number(
    sh(originOf(root, repo), ["rev-list", "--count", `${child}..${parent}`]),
  );

const merged = (root: string, repo: string, child: string, parent: string) => {
  const dir = `${root}/merge-${child}`;

  rmSync(dir, { recursive: true, force: true });
  sh(root, ["clone", "--quiet", originOf(root, repo), dir]);
  sh(dir, ["checkout", "--quiet", "-B", child, `origin/${child}`]);
  sh(dir, ["merge", "--quiet", "--no-edit", `origin/${parent}`]);
  sh(dir, ["push", "--quiet", "origin", `HEAD:refs/heads/${child}`]);
  rmSync(dir, { recursive: true, force: true });
};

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

/** GitHub's latest release of each tool, from memory. */
const releasesFrom = (latest: ReadonlyMap<string, string>) =>
  HttpClient.make((request, url) => {
    const found = /^\/repos\/(?<tool>up\/[^/]+)\/releases\/latest$/.exec(
      url.pathname,
    )?.groups?.["tool"];

    const tag = found === undefined ? undefined : latest.get(found);

    return tag === undefined
      ? json(request, 404, { message: "Not Found" })
      : json(request, 200, { tag_name: tag });
  });

const accessFrom = (latest: ReadonlyMap<string, string>) =>
  Layer.effect(
    GitHubAccess,
    Effect.gen(function* () {
      const client = yield* GitHub.pipe(
        Effect.provide(
          layerHttpClient({ token: Redacted.make("token") }).pipe(
            Layer.provide(
              Layer.succeed(HttpClient.HttpClient, releasesFrom(latest)),
            ),
            Layer.provide(BunServices.layer),
          ),
        ),
      );

      return GitHubAccess.of({
        client: () => Effect.succeed(client),
        asUser: () => Effect.succeed(client),
        token: () => Effect.succeed(Option.none()),
      });
    }),
  ).pipe(Layer.provide(BunServices.layer));

const checksPass = Layer.succeed(
  CheckRunner,
  CheckRunner.of({
    run: () =>
      Effect.succeed({ passed: true, skipped: false, summary: "passed" }),
  }),
);

const tracked = Layer.succeed(
  Tracked,
  Tracked.of({
    repos: () => Effect.succeed([a, b, c]),
    known: () => Effect.succeed([a, b, c]),
    of: () => Effect.succeed([]),
  }),
);

const nothingToFetch = HttpClient.make((request) =>
  json(request, 404, { message: "Not Found" }),
);

const newRuntime = (root: string, latest: ReadonlyMap<string, string>) => {
  const config = configLayer({
    checkouts: {
      mirrors: `${root}/mirrors`,
      worktrees: `${root}/worktrees`,
      remote: `file://${root}/origins/{repo}.git`,
    },
  });

  const state = stepStateLayer.pipe(
    Layer.provideMerge(runLogLayer),
    Layer.provideMerge(runsLayer()),
  );

  return ManagedRuntime.make(
    Layer.mergeAll(
      state,
      checkoutsLayer(root),
      config,
      tracked,
      accessFrom(latest),
      checksPass,
      Layer.succeed(HttpClient.HttpClient, nothingToFetch),
      BunServices.layer,
    ),
  );
};

type Act =
  | { op: "check"; hold: boolean }
  | { op: "act"; hold: boolean }
  | { op: "release"; tool: string }
  | { op: "push-main"; repo: string }
  | { op: "push-feature" }
  | { op: "merge"; child: string }
  | { op: "break" }
  | { op: "fix" }
  | { op: "race" };

const Failure = Schema.NullOr(Schema.Struct({ transient: Schema.Boolean }));

const Keys = Schema.Array(Schema.String);

const Reply = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("check"),
    hold: Schema.Boolean,
    failure: Failure,
    findings: Keys,
    expected: Keys,
    tipsChanged: Schema.Boolean,
    parked: Schema.Number,
    parkedBefore: Schema.Number,
  }),
  Schema.Struct({
    op: Schema.Literal("act"),
    hold: Schema.Boolean,
    outcome: Schema.String,
    failure: Failure,
    raced: Schema.Boolean,
    tipsChanged: Schema.Boolean,
    parked: Schema.Number,
    parkedBefore: Schema.Number,
    pendingRepos: Keys,
    clean: Schema.Boolean,
    recheck: Schema.NullOr(Keys),
    rechecked: Schema.Boolean,
  }),
  Schema.Struct({ op: Schema.Literal("outside") }),
]);

const decodeReply = Schema.decodeUnknownSync(Reply);

type Reply = typeof Reply.Type;

interface Seen {
  held: number;
  rechecked: number;
  raced: number;
  parked: number;
  waiting: number;
}

interface Snap {
  readonly pending: number;
  readonly lostOutside: ReadonlyArray<string>;
  readonly reviewOnOrigin: boolean;
  readonly parks: ReadonlyArray<string>;
  readonly everBroken: boolean;
  readonly heldOpen: number;
  readonly broken: boolean;
  readonly armed: boolean;
  readonly behindFeature: number;
  readonly behindChild: number;
}

interface App {
  readonly runtime: ReturnType<typeof newRuntime>;
  readonly root: string;
  readonly latest: Map<string, string>;
  readonly seed: string;
  readonly calls: { n: number };
  /** Commits someone else pushed to a default branch, which no push of the step may lose. */
  readonly outside: Array<{ readonly repo: string; readonly sha: string }>;
  pending: ReadonlyArray<Finding> | null;
  dirty: boolean;
  broken: boolean;
  everBroken: boolean;
  armed: boolean;
}

const start = Date.parse("2026-12-18T12:00:00Z");

const failureOf = (result: Result.Result<unknown, { transient: boolean }>) =>
  Result.isFailure(result) ? { transient: result.failure.transient } : null;

const tips = (
  app: App,
  except?: { readonly repo: string; readonly branch: string },
) =>
  [a, b, c]
    .flatMap((repo) =>
      ["main", "feat-1", "feat-2"].flatMap((branch) =>
        except?.repo === repo && except.branch === branch
          ? []
          : [`${repo}:${branch}:${tipOn(app.root, repo, branch)}`],
      ),
    )
    .join(" ");

const parksOf = (app: App) =>
  app.runtime
    .runPromiseExit(Effect.flatMap(Runs, (runs) => runs.parks()))
    .then((exit) =>
      Exit.isSuccess(exit) ? exit.value.map((park) => park.repo) : [],
    );

/** What the origins and GitHub say is due, as the keys the step finds it by. */
const expectedKeys = (app: App) => {
  const keys: Array<string> = [];

  for (const repo of [a, b, c]) {
    const text = fileOn(app.root, repo, "main", "tooling.yml");

    if (text === undefined) continue;

    const decoded = decode(text);

    if (Result.isFailure(decoded)) continue;

    for (const tool of decoded.success.tools) {
      const tag = app.latest.get(tool.repo);

      if (tag !== undefined && isNewer(tag, tool.reviewed))
        keys.push(`drift:${repo}:pins:${tool.repo}`);
    }
  }

  const behindFeature = behind(app.root, a, "feat-1", "main");
  const behindChild = behind(app.root, a, "feat-2", "feat-1");

  if (behindFeature > 0) keys.push(`drift:${a}:branch:feat-1`);

  if (behindChild > 0 && behindFeature === 0)
    keys.push(`drift:${a}:branch:feat-2`);

  return keys.toSorted();
};

const kindsOf = (findings: ReadonlyArray<Finding>) =>
  findings.filter((each) => each.kind !== "source");

const driftHost = host<App, Act, Reply, Snap>({
  open: async (ctx) => {
    const root = tempRoot();

    seed(root);

    const latest = new Map(tools.map((tool) => [tool, "v1.0.0"]));

    const app: App = {
      runtime: newRuntime(root, latest),
      root,
      latest,
      seed: ctx.seed.toString(),
      calls: { n: 0 },
      outside: [],
      pending: null,
      dirty: false,
      broken: false,
      everBroken: false,
      armed: false,
    };

    await app.runtime.runPromise(
      Effect.flatMap(Fixture, (fixture) =>
        fixture.put(definitionOf({ id: "drift" })),
      ),
    );

    return app;
  },
  act: async (app, action): Promise<Reply> => {
    const run = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        ManagedRuntime.ManagedRuntime.Services<App["runtime"]>
      >,
    ) =>
      app.runtime.runPromiseExit(
        effect.pipe(Random.withSeed(`${app.seed}:${app.calls.n++}`)),
      );

    const input = StepCall.cases.drift.make({
      parts: ["pins", "sources", "branches"],
    });

    const as = (hold: boolean) => {
      const claimed = claimedRun({
        id: "run_1",
        automation: "drift",
        steps: [input],
        leaseUntil: start,
        hold,
      });

      return {
        current: makeCurrent(claimed, "drift"),
        context: {
          run: claimed.id,
          automation: claimed.automation,
          coordinator: claimed.coordinator,
          machine: makeCurrent(claimed, "drift").machine,
          bindings: {},
          hold,
        },
      };
    };

    const check = (hold: boolean) => {
      const { current, context } = as(hold);

      return run(
        Effect.result(step.check(input, context)).pipe(
          Effect.provideService(CurrentRun, current),
        ),
      );
    };

    const bump = (tag: string | undefined) => {
      const minor = Number(/^v1\.(\d+)\./.exec(tag ?? "")?.[1] ?? 0);

      return `v1.${minor + 1}.0`;
    };

    switch (action.op) {
      case "check": {
        const before = tips(app);
        const parkedBefore = (await parksOf(app)).length;
        const exit = await check(action.hold);

        if (!Exit.isSuccess(exit)) throw new Error("check died");

        if (Result.isSuccess(exit.value) && !action.hold) {
          app.pending = exit.value.success;
          app.dirty = false;
        }

        return {
          op: "check",
          hold: action.hold,
          failure: failureOf(exit.value),
          findings: Result.isSuccess(exit.value)
            ? kindsOf(exit.value.success)
                .map((each) => each.key)
                .toSorted()
            : [],
          expected: expectedKeys(app),
          tipsChanged: tips(app) !== before,
          parked: (await parksOf(app)).length,
          parkedBefore,
        };
      }

      case "act": {
        const findings = app.pending ?? [];
        const before = tips(app);
        const beforeWithoutMain = tips(app, { repo: a, branch: "main" });
        const parkedBefore = (await parksOf(app)).length;
        const armed = app.armed;
        const clean = !action.hold && !app.dirty && !armed;
        const { current, context } = as(action.hold);

        const exit = await run(
          Effect.result(step.act(findings, input, context)).pipe(
            Effect.provideService(CurrentRun, current),
          ),
        );

        if (!Exit.isSuccess(exit)) throw new Error("act died");

        const result = exit.value;

        const outcome = Result.isSuccess(result)
          ? result.success.outcome
          : "threw";

        if (existsSync(`${app.root}/race-sha`)) {
          app.outside.push({
            repo: a,
            sha: readFileSync(`${app.root}/race-sha`, "utf8").trim(),
          });
          rmSync(`${app.root}/race-sha`);
          app.armed = false;
        }

        if (Result.isSuccess(result) && !action.hold) app.pending = null;

        const parked = (await parksOf(app)).length;
        const raced = armed && !app.armed;

        const tipsChanged = raced
          ? tips(app, { repo: a, branch: "main" }) !== beforeWithoutMain
          : tips(app) !== before;

        let recheck: ReadonlyArray<string> | null = null;

        if (clean && Result.isSuccess(result)) {
          const again = await check(false);

          if (!Exit.isSuccess(again)) throw new Error("recheck died");

          recheck = Result.isSuccess(again.value)
            ? again.value.success.map((each) => each.key).toSorted()
            : ["failed"];
        }

        return {
          op: "act",
          hold: action.hold,
          outcome,
          failure: failureOf(result),
          raced,
          tipsChanged,
          parked,
          parkedBefore,
          pendingRepos: [
            ...new Set(findings.flatMap((each) => each.repo ?? [])),
          ].toSorted(),
          clean,
          recheck,
          rechecked: recheck !== null,
        };
      }

      case "release":
        app.dirty = true;
        app.latest.set(action.tool, bump(app.latest.get(action.tool)));

        return { op: "outside" };

      case "push-main": {
        app.dirty = true;

        const sha = outsidePush(
          app.root,
          action.repo,
          "main",
          `outside-${app.calls.n++}.txt`,
          "outside\n",
        );

        app.outside.push({ repo: action.repo, sha });

        return { op: "outside" };
      }

      case "push-feature":
        app.dirty = true;
        outsidePush(
          app.root,
          a,
          "feat-1",
          `feature-${app.calls.n++}.txt`,
          "feature\n",
        );

        return { op: "outside" };

      case "merge":
        app.dirty = true;

        if (action.child === "feat-1") merged(app.root, a, "feat-1", "main");
        else merged(app.root, a, "feat-2", "feat-1");

        return { op: "outside" };

      case "break":
        if (app.broken) return { op: "outside" };

        app.dirty = true;
        app.broken = true;
        app.everBroken = true;
        app.outside.push({
          repo: c,
          sha: outsidePush(app.root, c, "main", "tooling.yml", "tools: [\n"),
        });

        return { op: "outside" };

      case "fix":
        if (!app.broken) return { op: "outside" };

        app.dirty = true;
        app.broken = false;
        app.outside.push({
          repo: c,
          sha: outsidePush(app.root, c, "main", "tooling.yml", toolingC),
        });

        return { op: "outside" };

      case "race":
        writeFileSync(`${app.root}/race`, "armed\n");
        app.armed = true;

        return { op: "outside" };
    }
  },
  observe: async (app): Promise<Snap> => {
    const held = await app.runtime.runPromiseExit(
      Effect.flatMap(Held, (service) => service.list({ states: ["open"] })),
    );

    const lostOutside = app.outside.flatMap((each) =>
      tryGit(originOf(app.root, each.repo), [
        "merge-base",
        "--is-ancestor",
        each.sha,
        "refs/heads/main",
      ]) === 0
        ? []
        : [`${each.repo}:${each.sha}`],
    );

    return {
      pending: app.pending?.length ?? 0,
      lostOutside,
      reviewOnOrigin:
        exists(app.root, a, "main", "src/generated.txt") ||
        messagesOn(app.root, a, "main").some((message) =>
          message.includes("up/review"),
        ),
      parks: await parksOf(app),
      everBroken: app.everBroken,
      heldOpen: Exit.isSuccess(held) ? held.value.length : -1,
      broken: app.broken,
      armed: app.armed,
      behindFeature: behind(app.root, a, "feat-1", "main"),
      behindChild: behind(app.root, a, "feat-2", "feat-1"),
    };
  },
  close: async (app) => {
    await app.runtime.dispose();
    removeRoot(app.root);
  },
});

export default test<Act, Seen, { drift: typeof driftHost }>({
  id: "drift-step",
  maxSteps: 12,
  hosts: { drift: driftHost },
  state: () => ({ held: 0, rechecked: 0, raced: 0, parked: 0, waiting: 0 }),
  choices(w): Array<Choice<Act>> {
    const snap = w.snapshots.drift;

    const base: Array<Choice<Act>> = [
      choice<Act>({ op: "check", hold: false }, 4),
      choice<Act>({ op: "check", hold: true }),
      ...tools.map((tool) => choice<Act>({ op: "release", tool }, 2)),
      choice<Act>({ op: "push-main", repo: a }),
      choice<Act>({ op: "push-main", repo: b }),
      choice<Act>({ op: "push-main", repo: c }),
      choice<Act>({ op: "push-feature" }),
      choice<Act>({ op: "merge", child: "feat-1" }),
      choice<Act>({ op: "merge", child: "feat-2" }),
      choice<Act>({ op: "break" }),
      choice<Act>({ op: "fix" }),
      choice<Act>({ op: "race" }),
    ];

    const pending: Array<Choice<Act>> =
      (snap?.pending ?? 0) > 0
        ? [
            choice<Act>({ op: "act", hold: false }, 5),
            choice<Act>({ op: "act", hold: true }, 2),
          ]
        : [];

    return [...base, ...pending];
  },
  act(w, action) {
    w.hosts.drift.send(action);
  },
  reply(w, _sent, rawReply) {
    const reply = decodeReply(rawReply);

    if (reply.op === "check") {
      expect(
        reply.failure,
        "a-check-never-fails-while-a-repository-works",
      ).toEqual(null);
      expect(reply.tipsChanged, "a-check-never-pushes").toEqual(false);
      expect(
        reply.findings,
        "a-check-finds-what-the-origins-say-is-due",
      ).toEqual(reply.expected);

      if (reply.hold)
        expect(reply.parked, "a-held-check-parks-nothing").toEqual(
          reply.parkedBefore,
        );

      return;
    }

    if (reply.op !== "act") return;

    if (reply.hold) {
      w.state.held += 1;
      expect(reply.tipsChanged, "a-held-act-pushes-nothing").toEqual(false);
      expect(reply.parked, "a-held-act-parks-nothing").toEqual(
        reply.parkedBefore,
      );
    }

    if (reply.raced) w.state.raced += 1;

    if (reply.failure !== null) {
      assert(
        reply.raced,
        "an-act-fails-only-when-it-lost-a-race",
        reply.outcome,
      );
      assert(
        reply.failure.transient,
        "losing-a-race-is-transient",
        "failed for good",
      );
    }

    if (reply.parked > reply.parkedBefore) w.state.parked += 1;

    if (reply.outcome === "failed")
      assert(
        reply.pendingRepos.every((repo) => repo === b),
        "failed-only-when-every-repository-failed",
        reply.pendingRepos.join(","),
      );

    if (reply.clean && reply.failure === null) {
      w.state.rechecked += 1;
      assert(
        reply.outcome !== "failed" || reply.pendingRepos.every((r) => r === b),
        "a-clean-act-fails-only-for-the-failing-repository",
        reply.outcome,
      );

      for (const key of reply.recheck ?? []) {
        assert(
          !key.includes("pins:up/pin") && !key.includes("source:"),
          "a-second-check-finds-no-pin-or-source-left-to-move",
          key,
        );
      }
    }
  },
  check(w) {
    const snap = w.snapshots.drift;

    expect(snap.lostOutside, "an-outside-push-is-never-lost").toEqual([]);
    expect(
      snap.reviewOnOrigin,
      "a-review-release-never-reaches-an-origin",
    ).toEqual(false);

    assert(
      !snap.parks.includes(a) && (snap.everBroken || !snap.parks.includes(c)),
      "a-repository-parks-only-itself",
      snap.parks.join(","),
    );

    assert(
      snap.heldOpen <= 3,
      "one-held-item-per-repository",
      String(snap.heldOpen),
    );

    if (w.state.held > 0) w.collect("held");

    if (w.state.rechecked > 0) w.collect("clean-act-rechecked");

    if (w.state.raced > 0) w.collect("raced");

    if (w.state.parked > 0) w.collect("parked");

    if (snap.behindFeature > 0 && snap.behindChild > 0)
      w.collect("child-waits-on-its-parent");
  },
  cover: { held: 1, "clean-act-rechecked": 5, raced: 1, parked: 1 },
});
