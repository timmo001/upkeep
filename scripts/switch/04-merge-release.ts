/**
 * Step 4: merge `rebuild` into `main` and release. The merge publishes the
 * package, the docs, the events Worker and the Android build; the release
 * carries `protocol = 15`, so the server refuses older workers and the NAS
 * can update to it. Before it, every commit on `main` since `pre-rebuild`
 * must be one `spec/ported-fixes.md` records, or the merge would drop it.
 */
import { type Step, StepFailed, isDone, notDone, unasked } from "./step.ts";

export const release: Step = {
  id: "04-merge-release",
  title: "Merge rebuild into main and cut the release",
  check: async (ctx) => {
    const { upkeep } = ctx.config;

    await ctx.probe(["git", "-C", upkeep, "fetch", "--quiet", "origin"]);

    const merged = await ctx.probe([
      "git",
      "-C",
      upkeep,
      "merge-base",
      "--is-ancestor",
      "origin/rebuild",
      "origin/main",
    ]);

    if (merged === undefined) return unasked;

    if (merged.code !== 0) return notDone("rebuild isn't on main yet");

    const released = await ctx.probe(ctx.command("releaseCheck"));

    return released?.code === 0
      ? isDone("rebuild is on main and the release is out")
      : notDone("rebuild is on main, but its release isn't out");
  },
  action: async (ctx) => {
    const { upkeep, protocol } = ctx.config;

    await ctx.sh(["git", "-C", upkeep, "fetch", "--quiet", "origin"]);

    const protocolFile = await ctx.sh([
      "git",
      "-C",
      upkeep,
      "show",
      "origin/rebuild:packages/api/src/protocol.ts",
    ]);

    if (
      !ctx.dry &&
      !new RegExp(`protocol\\s*=\\s*${protocol}\\b`).test(protocolFile.stdout)
    )
      throw new StepFailed(
        `rebuild's packages/api/src/protocol.ts isn't protocol = ${protocol}`,
      );

    const onMain = await ctx.sh([
      "git",
      "-C",
      upkeep,
      "log",
      "--format=%h",
      "pre-rebuild..origin/main",
    ]);

    if (!ctx.dry && onMain.stdout.trim() !== "") {
      const ported = await ctx.sh([
        "git",
        "-C",
        upkeep,
        "show",
        "origin/rebuild:spec/ported-fixes.md",
      ]);

      const missing = onMain.stdout
        .trim()
        .split("\n")
        .filter((sha) => !ported.stdout.includes(sha));

      if (missing.length > 0)
        throw new StepFailed(
          `main has commits spec/ported-fixes.md doesn't record: ${missing.join(", ")}`,
        );
    }

    const merged = await ctx.sh(
      [
        "git",
        "-C",
        upkeep,
        "merge-base",
        "--is-ancestor",
        "origin/rebuild",
        "origin/main",
      ],
      { allow: [1] },
    );

    if (merged.code !== 0 || ctx.dry) {
      await ctx.sh(["git", "-C", upkeep, "switch", "main"]);
      await ctx.sh([
        "git",
        "-C",
        upkeep,
        "pull",
        "--ff-only",
        "origin",
        "main",
      ]);
      await ctx.sh([
        "git",
        "-C",
        upkeep,
        "merge",
        "--no-ff",
        "origin/rebuild",
        "-m",
        "Switch to the rebuild",
      ]);
      await ctx.sh(["git", "-C", upkeep, "push", "origin", "main"]);
    }

    await ctx.sh(ctx.command("release"));
  },
};
