import { expect, test } from "bun:test";
import type { Coordinator } from "@upkeep/api/coordinators/Schema";
import { CoordinatorId, RepoSlug } from "@upkeep/api/ids";
import type { OpenItem, PullRequestItem } from "@upkeep/api/pull-requests";
import { byRepository, holdersOf } from "./by-repository.ts";

const bridge = CoordinatorId.make("system-bridge");
const house = CoordinatorId.make("home-assistant");

const coordinator = (
  id: CoordinatorId,
  remit: Partial<Coordinator["remit"]>,
): Coordinator => ({
  id,
  name: id,
  description: "",
  state: "active",
  remit: {
    repos: [],
    paths: [],
    ownerGlobs: [],
    machines: [],
    topics: [],
    ...remit,
  },
});

const core = RepoSlug.make("home-assistant/core");

const coordinators = [
  coordinator(bridge, {
    repos: [RepoSlug.make("acme/bridge")],
    paths: [{ repo: core, path: "homeassistant/components/system_bridge" }],
  }),
  coordinator(house, { ownerGlobs: ["home-assistant/*"] }),
];

const pull = (
  repo: string,
  number: number,
  more: Partial<PullRequestItem> = {},
): PullRequestItem => ({
  url: `https://github.com/${repo}/pull/${number}`,
  kind: "pull",
  repo: RepoSlug.make(repo),
  number,
  title: `Item ${number}`,
  author: "someone",
  yours: false,
  work: false,
  crossover: false,
  priority: null,
  github: null,
  youActedLast: false,
  involved: true,
  activityAt: number,
  updatedAt: number,
  signals: [],
  labels: [],
  notification: null,
  fingerprint: "",
  section: "waiting",
  firstSeen: 0,
  changedAt: 0,
  hidden: false,
  hiddenForever: false,
  shepherd: null,
  ...more,
});

const open = (repo: string, number: number, url?: string): OpenItem => ({
  url: url ?? `https://github.com/${repo}/issues/${number}`,
  kind: "issue",
  repo: RepoSlug.make(repo),
  number,
  title: `Item ${number}`,
  author: "someone",
  draft: false,
  labels: [],
  updatedAt: number,
});

const said = (headings: ReturnType<typeof byRepository>["mine"]) =>
  headings.map((heading) => [
    String(heading.repo),
    heading.kind,
    heading.items.map((item) => item.number),
  ]);

test("an integration label gives an item to the coordinator holding its path", () => {
  const holders = holdersOf(coordinators);

  expect(holders(core, ["integration: system_bridge"])).toEqual([bridge]);
  expect(
    holders(core, ["integration: hue", "integration: system_bridge"]),
  ).toEqual([bridge]);
  expect(holders(core, ["integration: hue"])).toEqual([house]);
});

test("the coordinator's own come first, the most pressing at the top", () => {
  const found = byRepository({
    coordinators,
    coordinator: bridge,
    pulls: [
      pull("acme/other", 1, { section: "needs-you" }),
      pull("acme/bridge", 2, { kind: "issue", section: "needs-you" }),
      pull("acme/bridge", 3),
      pull("acme/bridge", 4, { section: "review" }),
      pull(core, 5, { labels: ["integration: system_bridge"] }),
      pull(core, 6, { section: "needs-you" }),
      pull("acme/bridge", 7, { hidden: true }),
    ],
    open: [
      open("acme/bridge", 8),
      open("acme/other", 9),
      // Already on the sheet, though hidden there
      open("acme/bridge", 7, pull("acme/bridge", 7).url),
    ],
  });

  expect(said(found.mine)).toEqual([
    ["acme/bridge", "pull", [4, 3]],
    ["acme/bridge", "issue", [2, 8]],
    ["home-assistant/core", "pull", [5]],
  ]);
  expect(said(found.others)).toEqual([
    ["home-assistant/core", "pull", [6]],
    ["acme/other", "pull", [1]],
  ]);
  // Only the heading already used higher up is the repository's rest
  expect(found.others.map((heading) => heading.rest)).toEqual([true, false]);
});

test("with no coordinator nothing is first and only the sheet's are listed", () => {
  const found = byRepository({
    coordinators,
    coordinator: undefined,
    pulls: [pull("acme/bridge", 1)],
    open: [open("acme/bridge", 2)],
  });

  expect(found.mine).toEqual([]);
  expect(said(found.others)).toEqual([["acme/bridge", "pull", [1]]]);
});
