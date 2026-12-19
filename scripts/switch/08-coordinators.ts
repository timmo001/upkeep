/**
 * Step 8: the seven coordinators start fresh from their descriptions, briefs
 * and the handover each old coordinator wrote, through the running server's
 * `coordinators freshSession` with the reason `switch`. The handovers are in
 * the private overlay's `handovers`, by coordinator id; one with none starts
 * from a line saying so. The old sessions are retired with a successor and
 * stay readable. Done when each of the seven has a live coordinator session.
 */
import { builtInCoordinators } from "../../packages/api/src/ids.ts";
import {
  type Context,
  type Step,
  asJson,
  isDone,
  notDone,
  unasked,
} from "./step.ts";

const live = JSON.stringify({
  states: ["starting", "running", "waiting", "idle"],
});

const noHandover =
  "No handover was written before the switch; start from the brief.";

/** The coordinators that have a live coordinator session, from `sessions list`'s output. */
export const coordinatorsLive = (text: string) => {
  const parsed = asJson(text);
  const found = new Set<string>();

  if (!Array.isArray(parsed)) return found;

  for (const row of parsed) {
    if (typeof row !== "object" || row === null) continue;

    const fields = new Map(Object.entries(row));
    const owner = fields.get("owner");

    if (fields.get("role") !== "coordinator") continue;

    if (typeof owner === "object" && owner !== null) {
      const name = new Map(Object.entries(owner)).get("coordinator");

      if (typeof name === "string") found.add(name);
    }
  }

  return found;
};

/** The handover for each coordinator from the overlay's text. */
export const handoversOf = (text: string) => {
  const parsed = asJson(text);
  const found = new Map<string, string>();

  if (typeof parsed !== "object" || parsed === null) return found;

  const handovers = new Map(Object.entries(parsed)).get("handovers");

  if (typeof handovers !== "object" || handovers === null) return found;

  for (const [name, handover] of Object.entries(handovers))
    if (typeof handover === "string" && handover !== "")
      found.set(name, handover);

  return found;
};

const liveOn = (ctx: Context) =>
  ctx.probe(["upkeep", "sessions", "list", "--json", live], {
    machine: ctx.config.server,
  });

export const startCoordinators: Step = {
  id: "08-coordinators",
  title: "Start the seven coordinators from their handovers",
  check: async (ctx) => {
    const listed = await liveOn(ctx);

    if (listed === undefined) return unasked;

    const found = coordinatorsLive(listed.stdout);
    const missing = builtInCoordinators.filter((name) => !found.has(name));

    return missing.length === 0
      ? isDone("all seven coordinators have a session")
      : notDone(`no live session for ${missing.join(", ")}`);
  },
  action: async (ctx) => {
    const { server, overlay } = ctx.config;

    const overlayText = await ctx.probe(["cat", overlay], { machine: server });
    const handovers = handoversOf(overlayText?.stdout ?? "");

    const listed = await liveOn(ctx);
    const found =
      listed === undefined
        ? new Set<string>()
        : coordinatorsLive(listed.stdout);

    for (const name of builtInCoordinators) {
      if (found.has(name)) {
        ctx.say(`   ${name} already has a session`);
        continue;
      }

      await ctx.sh(
        [
          "upkeep",
          "coordinators",
          "freshSession",
          "--json",
          JSON.stringify({
            coordinator: name,
            handover: handovers.get(name) ?? noHandover,
            reason: "switch",
          }),
        ],
        { machine: server },
      );
    }
  },
};
