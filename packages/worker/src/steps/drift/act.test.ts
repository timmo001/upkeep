/**
 * What drift's `act` does when a repository's pin move fails, over real git
 * (a bare `file://` origin, Checkouts' mirror and worktree, the update
 * command run as `sh`) and the real Runs, Held and StepState: the repository
 * is parked, but its sources and branches findings still pass on with their
 * cursors moved, and the outcome is `failed` only when nothing else came of
 * the run. Under `hold` nothing is parked, and the summary doesn't say so.
 */
import { BunServices } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Service as Runs } from "@upkeep/api/runs/Service";
import { StepCall, type Finding, type StepContext } from "@upkeep/api/steps";
import {
  Fixture,
  definitionOf,
  layer as runsLayer,
  start,
} from "@upkeep/server/runs/testing";
import { Effect, Layer, ManagedRuntime, Option } from "effect";
import { CheckRunner } from "../../agents/run/Checks.ts";
import {
  layer as checkoutsLayer,
  originOf,
  outsidePush,
  removeRoot,
  repoSlug,
  seedOrigin,
  sh,
  tempRoot,
} from "../../checkouts/testing.ts";
import { layerOf as configLayer } from "../../runtime/Config.ts";
// oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- a plain fixture that builds the run a step sees, not a service constructor
import { claimedRun, makeCurrent } from "../../runtime/fixtures.ts";
import { layer as runLogLayer } from "../../runtime/RunLog.ts";
import { layer as stepStateLayer, StepState } from "../../runtime/StepState.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import * as Branches from "./branches.ts";
import { act } from "./index.ts";
import { dataOf } from "./pins.ts";
import * as Sources from "./sources.ts";

const repo = repoSlug("acme/b");

const input = StepCall.cases.drift.make({
  parts: ["pins", "sources", "branches"],
});

const tooling = [
  "tools:",
  "  - repo: up/fail",
  "    reviewed: v1.0.0",
  "    update: sh ./fail.sh",
  "",
].join("\n");

const pin: Finding = {
  key: `drift:${repo}:pins:up/fail`,
  kind: "pins",
  summary: "up/fail moved from v1.0.0 to v1.1.0",
  repo,
  data: dataOf({
    tool: "up/fail",
    from: "v1.0.0",
    to: "v1.1.0",
    update: "sh ./fail.sh",
    pins: ["pins/**"],
  }),
};

const link = "https://spec.test/";

const source: Finding = {
  key: `drift:${repo}:source:Spec`,
  kind: "source",
  summary: "Spec changed",
  repo,
  data: Sources.encodeSourceData({
    source: "Spec",
    look: ["Anything new"],
    links: [link],
    from: "v1",
    to: "v2",
    values: { [link]: "v2" },
  }),
};

const branch: Finding = {
  key: `drift:${repo}:branch:feat`,
  kind: "branch",
  summary: "feat is 2 commits behind main",
  repo,
  data: Branches.encodeBranchData({
    branch: "feat",
    parent: "main",
    ref: "feat",
    rewrite: true,
    behind: 2,
  }),
};

const checksPass = Layer.succeed(
  CheckRunner,
  CheckRunner.of({
    run: () =>
      Effect.succeed({ passed: true, skipped: false, summary: "passed" }),
  }),
);

/** Runs `act` on `findings` for `acme/b`, whose pin update fails, and what it left behind. */
const acted = async <A = undefined>(
  findings: ReadonlyArray<Finding>,
  hold: boolean,
  origin?: {
    readonly seed: (root: string) => void;
    readonly read: (root: string) => A;
  },
) => {
  const root = tempRoot();

  seedOrigin(root, repo);
  outsidePush(root, repo, "main", "tooling.yml", tooling);
  outsidePush(root, repo, "main", "fail.sh", "echo nope >&2\nexit 1\n");
  origin?.seed(root);

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      stepStateLayer.pipe(
        Layer.provideMerge(runLogLayer),
        Layer.provideMerge(runsLayer()),
      ),
      checkoutsLayer(root),
      configLayer({
        checkouts: {
          mirrors: `${root}/mirrors`,
          worktrees: `${root}/worktrees`,
          remote: `file://${root}/origins/{repo}.git`,
        },
      }),
      checksPass,
      BunServices.layer,
    ),
  );

  try {
    await runtime.runPromise(
      Effect.flatMap(Fixture, (fixture) =>
        fixture.put(definitionOf({ id: "drift" })),
      ),
    );

    const claimed = claimedRun({
      id: "run_1",
      automation: "drift",
      steps: [input],
      leaseUntil: start,
      hold,
    });

    const current = makeCurrent(claimed, "drift");

    const context: StepContext = {
      run: claimed.id,
      automation: claimed.automation,
      coordinator: claimed.coordinator,
      machine: current.machine,
      bindings: {},
      hold,
    };

    return await runtime.runPromise(
      Effect.gen(function* () {
        const result = yield* act(findings, input, context);
        const state = yield* StepState;
        const runs = yield* Runs;

        return {
          result,
          parks: (yield* runs.parks()).map((each) => each.repo),
          source: Option.getOrUndefined(
            yield* state.get(`source/${repo}`, Sources.SourcesState),
          ),
          branch: Option.getOrUndefined(
            yield* state.get(`branch/${repo}`, Branches.BranchesState),
          ),
          read: origin?.read(root),
        };
      }).pipe(Effect.provideService(CurrentRun, current)),
    );
  } finally {
    await runtime.dispose();
    removeRoot(root);
  }
};

test("a failed pin move parks the repository but its sources and branches go on, cursors moved", async () => {
  const {
    result,
    parks,
    source: cursor,
    branch: found,
  } = await acted([pin, source, branch], false);

  expect(parks).toEqual([repo]);
  expect(result.outcome).toBe("done");
  expect(result.findings.map((each) => each.key)).toEqual([
    source.key,
    branch.key,
  ]);
  expect(result.summary).toContain("parked 1 repositories");
  expect(cursor).toEqual({ Spec: { values: { [link]: "v2" } } });
  expect(Object.keys(found ?? {})).toEqual(["feat"]);
});

test("under hold nothing is parked, no cursor moves, and the summary doesn't say it was", async () => {
  const {
    result,
    parks,
    source: cursor,
    branch: found,
  } = await acted([pin, source, branch], true);

  expect(parks).toEqual([]);
  expect(result.outcome).toBe("done");
  expect(result.findings).toHaveLength(2);
  expect(result.summary).toContain("failed on 1 repositories");
  expect(result.summary).not.toContain("parked");
  expect(cursor).toBeUndefined();
  expect(found).toBeUndefined();
});

test("a run of nothing but a failed pin move fails, and says parked only when it was", async () => {
  const live = await acted([pin], false);
  const held = await acted([pin], true);

  expect(live.result.outcome).toBe("failed");
  expect(live.result.summary).toContain("now parked");
  expect(live.parks).toEqual([repo]);
  expect(held.result.outcome).toBe("failed");
  expect(held.result.summary).not.toContain("parked");
  expect(held.parks).toEqual([]);
});

test("a submodule that a rejected update moved stays out of the next pin's commit", async () => {
  const library = repoSlug("acme/lib");
  const before = process.env["GIT_ALLOW_PROTOCOL"];
  let pinned = "";

  const moving = (
    tool: string,
    update: string,
    paths: ReadonlyArray<string>,
  ): Finding => ({
    key: `drift:${repo}:pins:${tool}`,
    kind: "pins",
    summary: `${tool} moved from v1.0.0 to v1.1.0`,
    repo,
    data: dataOf({
      tool,
      from: "v1.0.0",
      to: "v1.1.0",
      update,
      pins: paths,
    }),
  });

  process.env["GIT_ALLOW_PROTOCOL"] = "file";

  try {
    // The second pin may change the submodule, so the first's move would pass as its own
    const { read } = await acted(
      [
        moving("up/a", "sh ./move.sh", ["pins/**"]),
        moving("up/b", "true", ["vendor/lib"]),
      ],
      false,
      {
        seed: (root) => {
          const clone = `${root}/submodule`;

          seedOrigin(root, library);
          sh(root, ["clone", "--quiet", originOf(root, repo), clone]);
          sh(clone, [
            "submodule",
            "--quiet",
            "add",
            `file://${originOf(root, library)}`,
            "vendor/lib",
          ]);
          sh(clone, ["commit", "--quiet", "-m", "Add a submodule"]);
          sh(clone, ["push", "--quiet", "origin", "HEAD:refs/heads/main"]);
          pinned = sh(clone, ["rev-parse", "HEAD:vendor/lib"]);
          outsidePush(
            root,
            repo,
            "main",
            "tooling.yml",
            [
              "tools:",
              "  - repo: up/a",
              "    reviewed: v1.0.0",
              "  - repo: up/b",
              "    reviewed: v1.0.0",
              "",
            ].join("\n"),
          );
          outsidePush(
            root,
            repo,
            "main",
            "move.sh",
            "git -C vendor/lib -c user.name=a -c user.email=a@example.test -c commit.gpgsign=false commit --quiet --allow-empty -m moved\n",
          );
        },
        read: (root) =>
          sh(originOf(root, repo), ["rev-parse", "main:vendor/lib"]),
      },
    );

    expect(read).toBe(pinned);
  } finally {
    if (before === undefined) delete process.env["GIT_ALLOW_PROTOCOL"];
    else process.env["GIT_ALLOW_PROTOCOL"] = before;
  }
});
