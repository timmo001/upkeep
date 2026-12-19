/**
 * Step 6: land the wiki as one commit after the `pre-switch` tag. The import
 * wrote the landing's files into the wiki's working tree and left them
 * uncommitted: the automation definitions (the Grok Build imports off), the
 * decision sort, the trims, his interests page and each coordinator's page.
 * This commits them together and pushes, so rolling back is one reset to the
 * tag.
 */
import { type Step, isDone, notDone, unasked } from "./step.ts";

export const landingMessage =
  "Land the switch: automations, the decision sort, trims, interests and coordinator pages";

export const landWiki: Step = {
  id: "06-land-wiki",
  title: "Commit the wiki's landing as one commit and push it",
  check: async (ctx) => {
    const { wikiDir, server } = ctx.config;

    const status = await ctx.probe(
      ["git", "-C", wikiDir, "status", "--porcelain"],
      {
        machine: server,
      },
    );

    if (status === undefined) return unasked;

    if (status.stdout.trim() !== "")
      return notDone("the landing's files wait uncommitted in the wiki");

    const landed = await ctx.probe(
      ["git", "-C", wikiDir, "log", "--format=%s", "pre-switch..HEAD"],
      { machine: server },
    );

    return landed?.stdout.split("\n").includes(landingMessage)
      ? isDone("the landing is one commit after pre-switch")
      : notDone("no landing commit after pre-switch");
  },
  action: async (ctx) => {
    const { wikiDir, server } = ctx.config;

    await ctx.sh(["git", "-C", wikiDir, "add", "-A"], { machine: server });
    await ctx.sh(["git", "-C", wikiDir, "commit", "-m", landingMessage], {
      machine: server,
    });
    await ctx.sh(["git", "-C", wikiDir, "push", "origin", "HEAD"], {
      machine: server,
    });
  },
};
