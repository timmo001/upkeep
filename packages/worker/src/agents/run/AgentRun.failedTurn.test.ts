/** A run whose agent's turn fails on its model: no repair is asked, and the server's move is waited for. */
/* oxlint-disable timmo-effect/prefer-platform-services -- the test lays out a folder for the run to work in */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { BunServices } from "@effect/platform-bun";
import { Coordinator } from "@upkeep/api/coordinators/Schema";
import { Service as Coordinators } from "@upkeep/api/coordinators/Service";
import { Service as Held } from "@upkeep/api/held/Service";
import { RepoSlug, SessionId, Sha } from "@upkeep/api/ids";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { Service as Infra } from "@upkeep/api/infra/Service";
import { Service as Log } from "@upkeep/api/log/Service";
import { Session } from "@upkeep/api/sessions/Schema";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { Service as Summary } from "@upkeep/api/summary/Service";
import { Service as Wiki } from "@upkeep/api/wiki/Service";
import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Layer, Option, Schema } from "effect";
import { Checkouts, type Worktree } from "../../checkouts/Checkouts.ts";
import { WorkerConfig } from "../../runtime/Config.ts";
import { claimedRun, makeCurrent } from "../../runtime/fixtures.ts";
import { RunLog } from "../../runtime/RunLog.ts";
import { CurrentRun } from "../../runtime/Steps.ts";
import * as AgentRun from "./AgentRun.ts";
import { CheckRunner } from "./Checks.ts";
import { OpenCodeAccess } from "./OpenCodeAccess.ts";
import { Outages } from "./Outages.ts";

const said =
  "Claude Code is not logged in. Run `claude auth login` in a terminal.";

const answer =
  'Done.\n```outcome\n{"outcome":"done","summary":"Done","findings":[],"outputs":[]}\n```';

interface Turn {
  readonly id: string;
  readonly failed?: string;
  readonly text: string;
}

/** Runs one agent whose newest turn is each of `turns` at each look, the last holding; `stopped` once the server has nowhere to move it. */
const runWith = async (turns: ReadonlyArray<Turn>, stopped = false) => {
  const root = mkdtempSync(`${tmpdir()}/upkeep-failed-turn-`);
  const session = SessionId.make("ses_one");
  const prompts: Array<string> = [];
  let looks = 0;

  const turn = (): Turn =>
    turns[Math.min(looks, turns.length - 1)] ?? { id: "", text: "" };

  const linked = {
    id: session,
    title: "Look",
    role: "investigator",
    owner: { coordinator: "general" },
    why: "A test",
    profile: "made-up/m",
    machine: "box",
    runner: "headless",
    directory: root,
    state: "idle",
    startedAt: "2026-12-30T00:00:00.000Z",
  };

  const found = Schema.decodeUnknownSync(Session)({
    ...linked,
    ...(stopped && {
      stopped: { message: said, at: "2026-12-30T00:00:00.000Z" },
    }),
  });

  const general = Schema.decodeUnknownSync(Coordinator)({
    id: "general",
    name: "General",
    description: "Everything else",
    remit: { repos: [], ownerGlobs: [], paths: [], machines: [], topics: [] },
    state: "active",
  });

  const worktree: Worktree = {
    repo: Schema.decodeSync(RepoSlug)("acme/widgets"),
    path: root,
    base: Schema.decodeSync(Sha)("0".repeat(40)),
    ref: "main",
  };

  const services = Layer.mergeAll(
    Layer.mock(Checkouts, {
      authorEnv: {},
      open: () => Effect.succeed(worktree),
      release: () => Effect.void,
    }),
    Layer.mock(Sessions, {
      start: () => Effect.succeed(found),
      get: () => Effect.succeed(found),
      end: () => Effect.succeed(undefined),
    }),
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
    Layer.mock(Coordinators, { get: () => Effect.succeed(general) }),
    Layer.mock(Held, {}),
    Layer.mock(Inbox, {}),
    Layer.mock(Infra, {}),
    Layer.mock(Log, {}),
    Layer.mock(OpenCodeAccess, {
      available: () => Effect.succeed(true),
      prompt: (_, text) => Effect.sync(() => void prompts.push(text)),
      wait: () => Effect.void,
      asking: () => Effect.succeed(false),
      // The next look finds the next turn, as a carry-on makes one
      lastTurn: () =>
        Effect.sync(() => {
          const { id, failed } = turn();

          looks += 1;

          return { id, ...(failed !== undefined && { failed }) };
        }),
      lastAssistantText: () => Effect.sync(() => turn().text),
      interrupt: () => Effect.void,
      archive: () => Effect.void,
    }),
    Layer.mock(Outages, {}),
    Layer.mock(Summary, {}),
    Layer.mock(Wiki, {}),
    ConfigProvider.layer(ConfigProvider.fromUnknown({ XDG_CACHE_HOME: root })),
    BunServices.layer,
  );

  try {
    const result = await Effect.runPromise(
      AgentRun.make.pipe(
        Effect.flatMap((agent) =>
          agent.run({
            key: "look",
            role: "investigator",
            prompt: "Look",
            output: "findings",
            title: "Look",
            why: "A test",
            findings: [],
            workspace: "scratch",
            edits: false,
          }),
        ),
        Effect.map((done) => String(done.outcome.outcome)),
        Effect.catch((error) => Effect.succeed(String(error.message))),
        Effect.scoped,
        Effect.provideService(
          CurrentRun,
          makeCurrent(claimedRun({ id: "run-failed", leaseUntil: 0 }), "agent"),
        ),
        Effect.provide(services),
      ),
    );

    return {
      result,
      repairs: prompts.filter((each) => each.includes("outcome block: ")),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const failedTurn: Turn = { id: "m1", failed: said, text: "" };

test("a turn that failed waits for the session to carry on, and asks for no block", async () => {
  const { result, repairs } = await runWith([
    failedTurn,
    { id: "m2", text: answer },
  ]);

  // The second turn's block was read: no findings
  expect(result).toBe("nothing");
  expect(repairs).toEqual([]);
});

test("with nowhere to move to, the run's error is what the provider said", async () => {
  const { result, repairs } = await runWith([failedTurn], true);

  expect(result).toBe(`The model's turn failed: ${said}`);
  expect(repairs).toEqual([]);
});

test("a turn that ended well with no block is still asked for it once", async () => {
  const { result, repairs } = await runWith([{ id: "m1", text: "All done." }]);

  expect(result).toStartWith("Broken output");
  expect(repairs).toHaveLength(1);
});
