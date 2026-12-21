/**
 * The status tiles Upkeep fills in for its own coordinator, as a pure function
 * of what the server knows: the build it runs, each machine's build (offline
 * or waiting to restart onto a newer one are said), and what CI last did on
 * the default branch of Upkeep's repository, read from the webhook events
 * already kept. They are made afresh on every read, so they are never stale.
 */
import type { Tile } from "@upkeep/api/coordinators/Schema";
import type { Event } from "@upkeep/api/github/Schema";
import type { Machine } from "@upkeep/api/machines/Schema";
import { revisionOf, sameBuild } from "@upkeep/api/swap";
import { type DateTime } from "effect";

/** How long a server tile lasts, in seconds: it is made again on every read. */
const serverTtl = 300;

export interface UpkeepFacts {
  /** The version the server runs. */
  readonly server: string;
  readonly machines: ReadonlyArray<
    Pick<Machine, "id" | "name" | "version" | "connected" | "restart">
  >;
  /** The repository's recent events, newest first. */
  readonly events: ReadonlyArray<
    Pick<
      Event,
      "event" | "action" | "defaultBranch" | "workflow" | "conclusion"
    >
  >;
  readonly now: DateTime.Utc;
}

const tile = (
  facts: UpkeepFacts,
  label: string,
  value: string,
  state: Tile["state"],
): Tile => ({
  label,
  value,
  state,
  ttl: serverTtl,
  setAt: facts.now,
  by: "server",
});

const machineTile = (
  facts: UpkeepFacts,
  machine: UpkeepFacts["machines"][number],
) => {
  const label = machine.name ?? machine.id;
  const revision = revisionOf(machine.version);

  if (!machine.connected)
    return tile(facts, label, `${revision}, offline`, "off");

  if (machine.restart !== undefined)
    return tile(
      facts,
      label,
      machine.restart.installed === undefined
        ? `${revision}, restart pending`
        : `${revision}, restart pending onto ${revisionOf(machine.restart.installed)}`,
      "warn",
    );

  return sameBuild(machine.version, facts.server)
    ? tile(facts, label, revision, "ok")
    : tile(facts, label, `${revision}, not the server's build`, "warn");
};

/** What CI last did on the default branch, workflow by workflow, as one tile; none when no run has been seen. */
const ciTiles = (facts: UpkeepFacts) => {
  const latest = new Map<string, UpkeepFacts["events"][number]>();

  for (const event of facts.events)
    if (
      event.event === "workflow_run" &&
      event.defaultBranch === true &&
      event.workflow !== undefined &&
      !latest.has(event.workflow)
    )
      latest.set(event.workflow, event);

  const runs = [...latest.values()];

  if (runs.length === 0) return [];

  const failing = runs.filter(
    (run) =>
      run.action === "completed" &&
      ["failure", "timed_out", "startup_failure", "cancelled"].includes(
        run.conclusion ?? "",
      ),
  );

  const running = runs.filter((run) => run.action !== "completed");

  if (failing.length > 0)
    return [
      tile(
        facts,
        "CI on main",
        `failing: ${failing.map((run) => run.workflow).join(", ")}`,
        "warn",
      ),
    ];

  return [
    running.length > 0
      ? tile(facts, "CI on main", "running", "warn")
      : tile(facts, "CI on main", "passing", "ok"),
  ];
};

export const upkeepTiles = (facts: UpkeepFacts): ReadonlyArray<Tile> => [
  tile(facts, "Server build", revisionOf(facts.server), "ok"),
  ...facts.machines.map((machine) => machineTile(facts, machine)),
  ...ciTiles(facts),
];
