/**
 * Who a landed commit names, over real git origins: an automatic bump credits
 * the App's bot, and an approved review names only the user, unless an agent
 * gave the answer itself. The file an approved review lands is the one
 * approved, its Windows line endings included.
 */
import { expect, test } from "bun:test";
import { Service as Inbox } from "@upkeep/api/inbox/Service";
import { Service as Machines } from "@upkeep/api/machines/Service";
import { SessionId } from "@upkeep/api/ids";
import { Service as Held } from "@upkeep/api/held/Service";
import { Service as GitHubData } from "@upkeep/api/github/Service";
import { Service as Sessions } from "@upkeep/api/sessions/Service";
import { GitHubAccess } from "../../runtime/GitHub.ts";
import { StepCall } from "@upkeep/api/steps";
import { Effect, FileSystem, Layer, Schema } from "effect";
import { AgentRun } from "../../agents/run/AgentRun.ts";
import {
  bot,
  layerApp,
  messagesOn,
  originOf,
  sh,
  tipOn,
} from "../../checkouts/testing.ts";
import { step as bump } from "../bump/index.ts";
import {
  bumpInput,
  checkCommand,
  context,
  openWorld,
  repo,
} from "../deps/testing.ts";
import { step } from "./index.ts";

const session = Schema.decodeUnknownSync(SessionId)("ses_reviewer");

const unused = Layer.mergeAll(
  Layer.mock(AgentRun)({}),
  Layer.mock(Inbox)({}),
  Layer.mock(Machines)({}),
  Layer.mock(GitHubAccess)({}),
  Layer.mock(GitHubData)({}),
  Layer.mock(Sessions)({}),
);

const open = () => openWorld([repo], {}, layerApp);

type World = ReturnType<typeof open>;

/** Holds a change for review, approves and settles it. The user's commit already has the bot's line; an agent's hasn't. */
const settle = async (world: World, byAgent: boolean) => {
  const clone = `${world.root}/author`;

  sh(world.root, ["clone", "--quiet", originOf(world.root, repo), clone]);

  const base = tipOn(world.root, repo, "main") ?? "";

  const lines = [
    "Co-authored-by: Ann <ann@example.test>",
    ...(byAgent ? [] : [`Co-authored-by: ${bot}`]),
  ];

  return world.run(
    Effect.gen(function* () {
      const held = yield* Held;
      const fs = yield* FileSystem.FileSystem;

      yield* fs.writeFileString(`${clone}/change.txt`, "change\r\n");
      sh(clone, ["add", "change.txt"]);
      // A date of its own, as the helpers give every other commit the same one
      sh(clone, [
        "commit",
        "--quiet",
        "--date=2026-12-19T12:00:00Z",
        "-m",
        `Change\n\n${lines.join("\n")}`,
      ]);

      const commit = sh(clone, ["rev-parse", "HEAD"]);
      const patch = sh(clone, ["format-patch", "--stdout", `${base}..HEAD`]);

      const item = yield* held.hold({
        key: "review",
        kind: "review",
        coordinator: context(false).coordinator,
        title: "Change",
        summary: "A change",
        choices: [{ id: "approve", label: "Approve" }],
        about: { repo },
        detail: {
          repo,
          branch: "main",
          base,
          commits: [{ sha: commit, subject: "Change" }],
          patch: `${patch}\n`,
        },
      });

      yield* held.answer({
        held: item.id,
        choice: "approve",
        from: "dashboard",
        ...(byAgent && { decidedBy: { session, name: "Kestrel" } }),
      });

      return yield* step.act(
        [],
        StepCall.cases["review-settle"].make({ held: item.id }),
        context(false),
      );
    }).pipe(Effect.provide(unused)),
    false,
  );
};

test("an automatic bump names the bot", async () => {
  const world = open();

  try {
    world.recording.settings.bump = { checks: { [repo]: [checkCommand] } };
    world.registry.get("alpha")?.push("1.1.0");

    await world.run(
      bump.act(
        [
          {
            key: `bump:${repo}:alpha@1.1.0`,
            kind: "bump-consumer",
            summary: "Move alpha",
            repo,
          },
        ],
        bumpInput("alpha", "1.1.0"),
        context(false),
      ),
      false,
    );

    expect(messagesOn(world.root, repo, "main")[0]).toBe(
      `Bump alpha to 1.1.0\n\nUpkeep-Run: run_1\nCo-authored-by: ${bot}`,
    );
  } finally {
    await world.close();
  }
}, 60_000);

test("an approved change lands as it was and names only the user, though its commit already had the bot", async () => {
  const world = open();

  try {
    expect((await settle(world, false)).outcome).toBe("done");

    expect(messagesOn(world.root, repo, "main")[0]).toBe(
      "Change\n\nCo-authored-by: Ann <ann@example.test>\nUpkeep-Run: run_1",
    );
    expect(
      sh(originOf(world.root, repo), ["rev-parse", "main:change.txt"]),
    ).toBe(sh(`${world.root}/author`, ["rev-parse", "HEAD:change.txt"]));
  } finally {
    await world.close();
  }
}, 60_000);

test("a change an agent approved itself is not the user's approval, so it names the bot", async () => {
  const world = open();

  try {
    expect((await settle(world, true)).outcome).toBe("done");

    expect(messagesOn(world.root, repo, "main")[0]).toBe(
      `Change\n\nCo-authored-by: Ann <ann@example.test>\nUpkeep-Run: run_1\nCo-authored-by: ${bot}`,
    );
  } finally {
    await world.close();
  }
}, 60_000);
