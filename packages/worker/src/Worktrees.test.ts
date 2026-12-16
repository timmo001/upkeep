/**
 * Properties of discarding an agent's folder of worktrees: every checkout in
 * it is removed from its repository and the folder goes, files beside the
 * checkouts too, such as the wiki's attributes file, without a warning.
 */
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { BunServices } from "@effect/platform-bun";
import { expect } from "bun:test";
import { ConfigProvider, Effect, FileSystem, Layer, Path } from "effect";
import { run } from "./Command";
import * as RunLog from "./RunLog";
import { discard } from "./Worktrees";

const git = (cwd: string, ...args: Array<string>) =>
  run("git", args, { cwd, trusted: "" }).pipe(Effect.map((out) => out.trim()));

/** What an agent's folder holds besides its one checkout. */
const folder = gen.record({
  checkout: gen.bool(),
  attributes: gen.bool(),
  stray: gen.bool(),
});

propTest(
  "discarding an agent's folder removes its checkouts and everything beside them, without a warning",
  { timeout: 120_000 },
  property(folder, async ({ checkout, attributes, stray }, cx) => {
    cx.collect(
      [checkout && "checkout", attributes && "attributes", stray && "stray"]
        .filter(Boolean)
        .join(", ") || "empty",
    );

    const seen = await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "discard-" });
        const repo = path.join(home, "repo");
        const own = path.join(home, ".herdr", "worktrees", "upkeep-agent-a1");
        const notes = path.join(own, "timmo001", "notes");
        const warnings: Array<string> = [];

        yield* fs.makeDirectory(path.join(own, "timmo001"), {
          recursive: true,
        });

        yield* fs.makeDirectory(repo);
        yield* git(repo, "init", "--quiet", "-b", "main");
        yield* git(repo, "config", "user.email", "test@example.com");
        yield* git(repo, "config", "user.name", "Test");
        yield* git(repo, "commit", "--quiet", "--allow-empty", "-m", "Start");

        if (checkout)
          yield* git(repo, "worktree", "add", "--quiet", "--detach", notes);

        if (attributes)
          yield* fs.writeFileString(
            path.join(own, "timmo001", ".notes-attributes"),
            "wiki/log.md merge=union\n",
          );

        if (stray) yield* fs.writeFileString(path.join(own, "notes.txt"), "");

        yield* discard(notes).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(
                RunLog.RunLog,
                RunLog.RunLog.of({
                  write: (level, message) =>
                    Effect.sync(() => {
                      if (level !== "info") warnings.push(message);
                    }),
                }),
              ),
              ConfigProvider.layer(ConfigProvider.fromUnknown({ HOME: home })),
            ),
          ),
        );

        return {
          warnings,
          left: yield* fs.exists(own),
          worktrees: (yield* git(repo, "worktree", "list", "--porcelain"))
            .split("\n")
            .filter((line) => line.startsWith("worktree ")).length,
        };
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    );

    expect(seen.warnings).toEqual([]);
    expect(seen.left).toBe(false);
    expect(seen.worktrees).toBe(1);
  }).withOptions({ maxRuns: 8, suppressHealthChecks: ["TooSlow"] }),
);
