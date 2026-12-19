/**
 * Step 2: pause. Shepherd on every watched pull request, every automation,
 * and the OpenCode automations on each machine whose code calls
 * `tools.upkeep.*`, then stop the worker service on every machine. Runs in
 * flight drain; the import logs the queued ones instead of replaying them.
 */
import { type Step, isDone, notDone, unasked } from "./step.ts";

const worker = "upkeep-worker.service";

export const pause: Step = {
  id: "02-pause",
  title: "Pause Shepherd and every automation, then stop every worker",
  check: async (ctx) => {
    const paused = await ctx.probe(ctx.command("paused"));

    if (paused === undefined) return unasked;

    if (paused.code !== 0)
      return notDone("Shepherd or an automation isn't paused yet");

    for (const machine of ctx.config.machines) {
      const active = await ctx.probe(
        ["systemctl", "--user", "is-active", "--quiet", worker],
        { machine },
      );

      if (active?.code === 0)
        return notDone(`${machine.id}'s worker is running`);
    }

    return isDone("everything is paused and every worker is stopped");
  },
  action: async (ctx) => {
    ctx.say("   Shepherd, per pull request");
    await ctx.sh(ctx.command("pauseShepherd"));

    ctx.say("   every automation");
    await ctx.sh(ctx.command("pauseAutomations"));

    ctx.say("   the OpenCode automations that call tools.upkeep.*");
    await ctx.sh(ctx.command("pauseOpenCode"));

    for (const machine of ctx.config.machines)
      await ctx.sh(["systemctl", "--user", "stop", worker], { machine });
  },
};
