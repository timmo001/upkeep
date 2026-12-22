/**
 * The seven coordinators the store starts with: names, descriptions and
 * remits from `spec/coordinators.md`, in the order that is also their
 * routing tie-break. Only public repositories are here; the import at the
 * switch adds the private ones and every machine with `coordinators.update`.
 */
import { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import {
  Installed,
  type NewCoordinator,
  type Remit,
} from "@upkeep/api/coordinators/Schema";

interface RemitEntries {
  readonly repos?: ReadonlyArray<string>;
  readonly ownerGlobs?: ReadonlyArray<string>;
  readonly paths?: Remit["paths"];
  readonly topics?: ReadonlyArray<string>;
  readonly mainRepo?: string;
  readonly installed?: Installed;
}

const remit = (entries: RemitEntries): Remit => ({
  repos: (entries.repos ?? []).map((slug) => RepoSlug.make(slug)),
  ownerGlobs: entries.ownerGlobs ?? [],
  paths: entries.paths ?? [],
  machines: [],
  topics: entries.topics ?? [],
  ...(entries.mainRepo !== undefined && {
    mainRepo: RepoSlug.make(entries.mainRepo),
  }),
  ...(entries.installed !== undefined && { installed: entries.installed }),
});

const coordinator = (
  id: string,
  name: string,
  description: string,
  remits: Remit,
): NewCoordinator => ({
  id: CoordinatorId.make(id),
  name,
  description,
  remit: remits,
});

export const seeds: ReadonlyArray<NewCoordinator> = [
  coordinator(
    "general",
    "General",
    "The general manager. Takes anything, owns what no remit claims, can reach every coordinator, suggests a new one when a topic keeps coming.",
    remit({
      topics: [
        "personal research",
        "purchases",
        "games console",
        "cross-area questions",
      ],
    }),
  ),
  coordinator(
    "upkeep",
    "Upkeep",
    "Upkeep itself and the tooling that keeps repositories current: skills, workflows, renovate-config, oxlint-rules, agent-checks; automations, models and the agent workflow.",
    remit({
      repos: [
        "timmo001/upkeep",
        "timmo001/skills",
        "timmo001/workflows",
        "timmo001/renovate-config",
        "timmo001/oxlint-rules",
        "timmo001/agent-checks",
      ],
      topics: [
        "automations",
        "coordinators",
        "agent workflow",
        "models",
        "skills",
        "CI conventions",
      ],
      installed: Installed.cases.UpkeepMachines.make({}),
    }),
  ),
  coordinator(
    "home-assistant",
    "Home Assistant",
    "Everything in the Home Assistant workspace (core, frontend, docs, my links, contributors site, installer, apps, bots, webawesome, the user's cards, dashboards and integrations, ha-bridge, app-opencode) plus the house: automations, ESPHome, the HA Green.",
    remit({
      repos: [
        "timmo001/app-opencode",
        "timmo001/ha-integration-opencode",
        "timmo001/ha-bridge",
      ],
      ownerGlobs: [
        "home-assistant/*",
        "OpenHomeFoundation/*",
        "OHF-Voice/*",
        "esphome/*",
        "timmo001/ha-*",
        "timmo001/home-assistant-*",
      ],
      topics: ["Home Assistant", "house automations", "ESPHome devices"],
      mainRepo: "timmo001/ha-bridge",
      installed: Installed.cases.HaUpdate.make({
        entity: "update.home_assistant_core_update",
      }),
    }),
  ),
  coordinator(
    "groundwork",
    "Groundwork",
    "The Groundwork library only; apps on it stay with their own coordinator and hand library fixes here.",
    remit({
      repos: ["timmo001/groundwork"],
      topics: [
        "design system",
        "Android and desktop shell",
        "docs-kit",
        "report pages",
      ],
    }),
  ),
  coordinator(
    "kestrel",
    "Kestrel",
    "Kestrel: cameras, recordings, its server, Android app and popup.",
    remit({
      repos: ["timmo001/kestrel"],
      topics: ["cameras", "recordings", "NVR"],
      installed: Installed.cases.HttpJson.make({
        url: "http://127.0.0.1:7380/api/devices/server",
        field: "version",
      }),
    }),
  ),
  coordinator(
    "machines",
    "Machines",
    "The machines and dotfiles: setup, services, disks, OpenCode, Herdr and Plannotator setup, packages. Hands app causes to their owner.",
    remit({
      repos: ["timmo001/dotfiles"],
      ownerGlobs: ["timmo001/omarchy-*"],
      topics: [
        "OpenCode",
        "Herdr and Plannotator setup",
        "disks",
        "services",
        "host issues",
      ],
    }),
  ),
  coordinator(
    "system-bridge",
    "System Bridge",
    "System Bridge in full, including its Home Assistant Core integration and its own dashboards.",
    remit({
      repos: ["timmo001/system-bridge"],
      paths: [
        {
          repo: RepoSlug.make("home-assistant/core"),
          path: "homeassistant/components/system_bridge",
        },
      ],
      topics: ["System Bridge"],
      installed: Installed.cases.Pacman.make({ package: "system-bridge-git" }),
    }),
  ),
];
