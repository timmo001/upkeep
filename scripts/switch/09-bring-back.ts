/**
 * Step 9: bring things back. Shepherd resumes per pull request and the paused
 * OpenCode automations are resumed or recreated with the new tool names
 * (both are the owner's private commands); the built-in automations are on
 * through their own files and the imports stay off, which this checks rather
 * than assumes; then one Inbox report goes out. Done once the report is sent
 * and no imported automation is on.
 */
import {
  type Context,
  type Step,
  asJson,
  isDone,
  notDone,
  unasked,
} from "./step.ts";

/** The ids of the automations that name a `source` (imports and suggestions) and are on, from `automations list`'s output. */
export const importsThatAreOn = (text: string) => {
  const parsed = asJson(text);
  const on: Array<string> = [];

  if (!Array.isArray(parsed)) return on;

  for (const row of parsed) {
    if (typeof row !== "object" || row === null) continue;

    const fields = new Map(Object.entries(row));
    const definition = fields.get("definition");

    if (typeof definition !== "object" || definition === null) continue;

    const inner = new Map(Object.entries(definition));

    if (
      fields.get("enabled") === true &&
      typeof inner.get("source") === "string"
    )
      on.push(String(inner.get("id")));
  }

  return on;
};

const listed = (ctx: Context) =>
  ctx.probe(["upkeep", "automations", "list", "--json", "{}"], {
    machine: ctx.config.server,
  });

export const bringBack: Step = {
  id: "09-bring-back",
  title:
    "Resume Shepherd and the OpenCode automations, and send the Inbox report",
  check: async (ctx) => {
    const automations = await listed(ctx);

    if (automations === undefined) return unasked;

    const on = importsThatAreOn(automations.stdout);

    if (on.length > 0)
      return notDone(`imported automations are on: ${on.join(", ")}`);

    return ctx.facts["reported"] === "yes"
      ? isDone("everything is back and the report is sent")
      : notDone("not brought back yet");
  },
  action: async (ctx) => {
    const automations = await listed(ctx);

    for (const id of importsThatAreOn(automations?.stdout ?? "")) {
      ctx.say(`   ${id} is an import: turning it off`);

      await ctx.sh(
        [
          "upkeep",
          "automations",
          "setEnabled",
          "--json",
          JSON.stringify({ automation: id, enabled: false }),
        ],
        { machine: ctx.config.server },
      );
    }

    await ctx.sh(ctx.command("resumeShepherd"));
    await ctx.sh(ctx.command("resumeOpenCode"));

    ctx.say(
      `   Check one pull request: its next CI event should show in \`upkeep github events --json '{"repo":"<owner>/<repo>","limit":5}'\`.`,
    );

    await ctx.sh(ctx.command("report"));

    ctx.facts["reported"] = "yes";
  },
};
