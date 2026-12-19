/**
 * Step 7: every machine, one at a time. Update the binary (`first-party`, or
 * `upkeep self-update` on the NAS: each machine's configured `update`),
 * `git pull` and build the plugin in the live plugin checkout, start the
 * worker, and restart OpenCode with a delay so the restart can't cut the
 * runbook off; the machine marked `last` goes last. The step is done when
 * every machine reports the new protocol and the server lists every machine
 * as connected.
 */
import {
  type Context,
  type Machine,
  type Step,
  asJson,
  isDone,
  notDone,
  unasked,
} from "./step.ts";

const worker = "upkeep-worker.service";

/** The machines in the order they're updated: the one restarted last at the end. */
export const inOrder = (machines: ReadonlyArray<Machine>) => [
  ...machines.filter((each) => each.last !== true),
  ...machines.filter((each) => each.last === true),
];

const connectedIds = (text: string) => {
  const parsed = asJson(text);

  if (!Array.isArray(parsed)) return new Set<string>();

  const ids = new Set<string>();

  for (const row of parsed) {
    if (typeof row !== "object" || row === null) continue;

    const fields = new Map(Object.entries(row));
    const id = fields.get("id");

    if (typeof id === "string" && fields.get("connected") === true) ids.add(id);
  }

  return ids;
};

const reports = async (ctx: Context, machine: Machine) => {
  const ops = await ctx.probe(["upkeep", "ops"], { machine });

  return (
    ops?.stdout.split("\n")[0]?.includes(`protocol ${ctx.config.protocol}`) ===
    true
  );
};

export const updateMachines: Step = {
  id: "07-machines",
  title:
    "Update every machine, start its worker and restart OpenCode last on the desktop",
  check: async (ctx) => {
    const listed = await ctx.probe(["upkeep", "machines", "list"], {
      machine: ctx.config.server,
    });

    if (listed === undefined) return unasked;

    const connected = connectedIds(listed.stdout);

    for (const machine of ctx.config.machines) {
      if (!(await reports(ctx, machine)))
        return notDone(
          `${machine.id} isn't on protocol ${ctx.config.protocol}`,
        );

      if (!connected.has(machine.id))
        return notDone(`${machine.id} isn't listed as connected`);
    }

    return isDone("every machine is on the new protocol and connected");
  },
  action: async (ctx) => {
    for (const machine of inOrder(ctx.config.machines)) {
      ctx.say(`   ${machine.id}`);

      if (await reports(ctx, machine))
        ctx.say("   already on the new protocol: only restarting");
      else {
        await ctx.sh(machine.update, { machine });
        await ctx.sh(["git", "-C", machine.plugin, "pull", "--ff-only"], {
          machine,
        });
        await ctx.sh(["mise", "-C", machine.plugin, "run", "build"], {
          machine,
        });
      }

      await ctx.sh(["systemctl", "--user", "start", worker], { machine });
      await ctx.sh(
        [
          "systemd-run",
          "--user",
          "--on-active=20",
          "systemctl",
          "--user",
          "restart",
          machine.opencode,
        ],
        { machine },
      );
    }
  },
};
