/**
 * A run picked up again, as after a worker restart, while its agent is still at
 * work in its folder.
 */
/* oxlint-disable timmo-effect/prefer-platform-services -- the test lays out a folder on disk and keeps a process writing in it */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { BunServices } from "@effect/platform-bun";
import { Coordinator } from "@upkeep/api/coordinators/Schema";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { RepoSlug, SessionId, Sha } from "@upkeep/api/ids";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Service as Summary } from "@upkeep/api/summary/Service";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import { expect, test } from "bun:test";
import {
  ConfigProvider,
  Deferred,
  Effect,
  Layer,
  Option,
  Result,
  Schema,
} from "effect";
import { Checkouts, type Worktree } from "../../checkouts/Checkouts.ts";
import { WorkerConfig } from "../../runtime/Config.ts";
import { claimedRun, makeCurrent } from "../../runtime/fixtures.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import * as AgentRun from "./AgentRun.ts";
import { StuckStops, type StuckStop } from "../runners/StuckStops.ts";
import { CheckRunner } from "./Checks.ts";
import * as Handoffs from "./Handoff.ts";
import { OpenCodeAccess } from "./OpenCodeAccess.ts";
import { Outages } from "./Outages.ts";

/** Keeps thousands of files in the folder, always dropping the oldest, as a build might. */
const churn = `const { unlinkSync, writeFileSync } = require("node:fs");
for (let n = 0; ; n++) {
  writeFileSync("tmp-" + n, "");
  if (n >= 5000) unlinkSync("tmp-" + (n - 5000));
}`;

test("a run picked up again isn't failed by a folder that keeps changing", async () => {
  const root = mkdtempSync(`${tmpdir()}/upkeep-adopted-`);
  const folder = `${root}/worktree`;
  const run = claimedRun({ id: "run-adopted", leaseUntil: 0 });
  const key = "run-adopted:agent";

  const worktree: Worktree = {
    repo: Schema.decodeSync(RepoSlug)("acme/widgets"),
    path: folder,
    base: Schema.decodeSync(Sha)("0".repeat(40)),
    ref: "main",
  };

  const services = Layer.mergeAll(
    Layer.mock(Checkouts, {
      authorEnv: {},
      open: () => Effect.succeed(worktree),
      release: () => Effect.void,
    }),
    Layer.mock(Sessions, { end: () => Effect.succeed(undefined) }),
    Layer.mock(RunLog, {
      info: () => Effect.void,
      warn: () => Effect.void,
    }),
    Layer.mock(WorkerConfig, {
      path: "worker.json",
      token: Option.none(),
      selfUpdate: Option.none(),
      tools: Option.none(),
      steps: [],
    }),
    Layer.mock(CheckRunner, {}),
    Layer.mock(Coordinators, {}),
    Layer.mock(Held, {}),
    Layer.mock(Inbox, {}),
    Layer.mock(Infra, {}),
    Layer.mock(Log, {}),
    Layer.mock(OpenCodeAccess, {}),
    Layer.mock(Outages, {}),
    Layer.mock(Summary, {}),
    Layer.mock(Wiki, {}),
    ConfigProvider.layer(ConfigProvider.fromUnknown({ XDG_CACHE_HOME: root })),
    BunServices.layer,
  );

  const pickedUp = Effect.gen(function* () {
    // What the worker before the restart left: the folder, and its builder's turn
    const ledger = yield* (yield* Handoffs.make).ledger(
      run.id,
      key,
      { kind: "checkout", path: folder },
      Option.none(),
    );

    yield* ledger.note({
      built: {
        session: SessionId.make("ses_builder"),
        text: "",
        outcome: {
          outcome: "done",
          summary: "Done",
          findings: [],
          outputs: [],
          agent: true,
        },
      },
    });

    const agent = yield* AgentRun.make;

    return yield* agent.run({
      key,
      role: "builder",
      prompt: "Do it",
      output: "findings",
      title: "Look",
      why: "A test",
      findings: [],
      workspace: "checkout",
      edits: false,
    });
  });

  mkdirSync(folder);

  const build = Bun.spawn([process.execPath, "-e", churn], { cwd: folder });

  try {
    while (!existsSync(folder) || readdirSync(folder).length < 4900)
      await Bun.sleep(10);

    const result = await Effect.runPromise(
      pickedUp.pipe(
        Effect.scoped,
        Effect.provideService(CurrentRun, makeCurrent(run, "agent")),
        Effect.provide(services),
      ),
    );

    expect(result.outcome.outcome).toBe("done");
  } finally {
    build.kill();
    await build.exited;
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A run picking up its agent's turn, whose script is stopped as stuck while
 * the run waits for it, with a stand-in for the agent.
 */
const stuckRun = async (again: boolean) => {
  const root = mkdtempSync(`${tmpdir()}/upkeep-stuck-`);
  const run = claimedRun({ id: `run-stuck-${again}`, leaseUntil: 0 });
  const key = `${run.id}:agent`;
  const session = SessionId.make(`ses_stuck_${again}`);
  const stops = new Map<string, StuckStop>();
  const calls: Array<string> = [];

  const services = Layer.mergeAll(
    Layer.mock(Checkouts, {
      authorEnv: {},
      release: () => Effect.void,
    }),
    Layer.mock(Sessions, {
      end: () => Effect.sync(() => void calls.push("end")),
    }),
    Layer.mock(RunLog, { info: () => Effect.void, warn: () => Effect.void }),
    Layer.mock(WorkerConfig, {
      path: "worker.json",
      token: Option.none(),
      selfUpdate: Option.none(),
      tools: Option.none(),
      steps: [],
    }),
    Layer.mock(CheckRunner, {}),
    Layer.mock(Coordinators, {
      get: ({ coordinator }) =>
        Effect.succeed(
          Coordinator.make({
            id: coordinator,
            name: "General",
            description: "",
            remit: {
              repos: [],
              ownerGlobs: [],
              paths: [],
              machines: [],
              topics: [],
            },
            state: "active",
          }),
        ),
    }),
    Layer.mock(Held, {}),
    Layer.mock(Inbox, {}),
    Layer.mock(Infra, {}),
    Layer.mock(Log, {}),
    Layer.mock(OpenCodeAccess, {
      // Quiet because the first script was stopped, then because it's done
      wait: () =>
        Effect.gen(function* () {
          calls.push("wait");

          if (calls.filter((call) => call === "wait").length > 1) return;

          const told = yield* Deferred.make<void>();

          yield* Deferred.succeed(told, undefined);
          stops.set(session, {
            again,
            reason:
              "The agent's execute script was stuck (5,000 calls), after running for 6 minutes",
            told,
          });
        }),
      asking: () => Effect.succeed(false),
      prompt: () => Effect.sync(() => void calls.push("prompt")),
      interrupt: () => Effect.void,
      lastTurn: () => Effect.succeed({ id: "msg_done" }),
      lastAssistantText: () =>
        Effect.succeed(
          calls.filter((call) => call === "wait").length > 1
            ? '```outcome\n{"outcome":"done","summary":"Carried on","findings":[],"outputs":[]}\n```'
            : "",
        ),
    }),
    Layer.mock(Outages, {}),
    Layer.mock(Summary, {}),
    Layer.mock(Wiki, {}),
    ConfigProvider.layer(ConfigProvider.fromUnknown({ XDG_CACHE_HOME: root })),
    BunServices.layer,
  );

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const ledger = yield* (yield* Handoffs.make).ledger(
        run.id,
        key,
        { kind: "scratch", path: root },
        Option.none(),
      );

      yield* ledger.remember(key, session);

      const agent = yield* AgentRun.make;

      return yield* Effect.result(
        agent.run({
          key,
          role: "researcher",
          prompt: "Look",
          output: "findings",
          title: "Look",
          why: "A test",
          findings: [],
          workspace: "scratch",
          edits: false,
        }),
      );
    }).pipe(
      Effect.provideService(CurrentRun, makeCurrent(run, "agent")),
      Effect.provideService(StuckStops, stops),
      Effect.scoped,
      Effect.provide(services),
    ),
  );

  rmSync(root, { recursive: true, force: true });

  return { result, calls };
};

test("a run waits on through a stuck script's first stop, without a repair prompt", async () => {
  const { result, calls } = await stuckRun(false);

  expect(Result.isSuccess(result)).toBe(true);
  expect(result).toMatchObject({
    success: { outcome: { summary: "Carried on" } },
  });
  expect(calls.filter((call) => call !== "end")).toEqual(["wait", "wait"]);
});

test("a run's step fails at once on the second stop, naming the stuck script", async () => {
  const { result, calls } = await stuckRun(true);

  expect(Result.isFailure(result)).toBe(true);
  expect(result).toMatchObject({
    failure: {
      message:
        "The agent's execute script was stuck (5,000 calls), after running for 6 minutes",
    },
  });
  expect(calls).not.toContain("prompt");
});
