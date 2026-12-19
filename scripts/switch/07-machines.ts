/**
 * Step 7: every machine, one at a time. Update the binary (`first-party`, or
 * `upkeep self-update` on the NAS: each machine's configured `update`) unless
 * it already reports the new protocol, always `git pull` and build the plugin
 * in the live plugin checkout (both idempotent), restart the worker so it
 * runs the new binary, and restart OpenCode with a delay so the restart can't
 * cut the runbook off; the machine marked `last` goes last. Then it waits a
 * short while for the workers to say hello to the server. The step is done
 * when every machine reports the new protocol and the server lists every
 * machine as connected.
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

const connectPolls = 15;
const connectEvery = 2000;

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

/** Waits, a bounded while, for the server to list every machine as connected; asks nothing in a dry run. */
const waitConnected = async (ctx: Context) => {
  for (let poll = 1; poll <= connectPolls; poll += 1) {
    const listed = await ctx.probe(["upkeep", "machines", "list"], {
      machine: ctx.config.server,
    });

    if (listed === undefined) return;

    const connected = connectedIds(listed.stdout);
    const missing = ctx.config.machines
      .map((machine) => machine.id)
      .filter((id) => !connected.has(id));

    if (missing.length === 0) return;

    ctx.say(
      `   not connected yet (${poll}/${connectPolls}): ${missing.join(", ")}`,
    );

    if (poll < connectPolls) await ctx.sleep(connectEvery);
  }
};

export const updateMachines: Step = {
  id: "07-machines",
  title:
    "Update every machine, restart its worker and restart OpenCode last on the desktop",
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
        ctx.say("   already on the new protocol: not updating the binary");
      else await ctx.sh(machine.update, { machine });

      await ctx.sh(["git", "-C", machine.plugin, "pull", "--ff-only"], {
        machine,
      });
      await ctx.sh(["mise", "-C", machine.plugin, "run", "build"], {
        machine,
      });
      await ctx.sh(["systemctl", "--user", "restart", worker], { machine });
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

    await waitConnected(ctx);
  },
};
