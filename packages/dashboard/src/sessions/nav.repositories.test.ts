/**
 * The left column's rows named for their repositories, through `navOf` over a
 * real tree: a row for a repository that isn't its group's own has the
 * repository's name as its first line, one for the group's own has none, and
 * with no repositories listed the rows are the plain titles. Every name,
 * path and slug is invented.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { Coordinator } from "@upkeep/api/coordinators/Schema";
import type { Repository } from "@upkeep/api/repositories";
import { Session } from "@upkeep/api/sessions/Schema";
import { Work } from "@upkeep/api/work/Schema";
import { Schema } from "effect";
import { navOf, sessionsOn } from "./nav.ts";
import { buildTree } from "./tree.ts";

const remit = {
  repos: [],
  ownerGlobs: [],
  paths: [],
  machines: [],
  topics: [],
};

const coordinators = [
  { id: "general", name: "General" },
  { id: "alpha", name: "Alpha" },
  { id: "beta", name: "Beta" },
].map((each) =>
  Schema.decodeUnknownSync(Coordinator)({
    ...each,
    state: "active",
    description: "",
    remit,
  }),
);

const repository = (
  name: string,
  path: string,
  slug: string,
  aliases: ReadonlyArray<string>,
): Repository => ({ name, path, slug, aliases });

const repositories = [
  repository("Alpha", "/work/alpha", "acme/alpha", []),
  repository("[XX] Thing", "/work/xx/thing", "acme/thing", ["xt"]),
  repository("[XX] Other", "/work/xx/other", "acme/other", []),
];

const work = [
  Schema.decodeUnknownSync(Work)({
    id: "w1",
    kind: "task",
    title: "A job",
    body: "",
    stages: [],
    stale: false,
    coordinator: "beta",
    state: "in-progress",
    repos: ["acme/other"],
    flow: { research: "full", agents: "separate", review: true, push: "push" },
    links: [],
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  }),
];

const session = (
  id: string,
  title: string,
  directory: string,
  owner: { readonly coordinator: string; readonly work?: string },
) =>
  Schema.decodeUnknownSync(Session)({
    id,
    title,
    role: "builder",
    owner,
    why: "",
    profile: "stand-in/worker",
    machine: "worker-a",
    runner: "headless",
    directory,
    state: "running",
    startedAt: new Date(0).toISOString(),
  });

const sessions = [
  session("s1", "alpha: wire the list", "/work/alpha/src", {
    coordinator: "alpha",
  }),
  session("s2", "xt: fix the badge", "/work/xx/thing", { coordinator: "beta" }),
  session("s3", "a plain topic", "/elsewhere", { coordinator: "beta" }),
  session("s4", "name it by its work", "/elsewhere", {
    coordinator: "beta",
    work: "w1",
  }),
  session("s5", "frontend: not a repository", "/elsewhere", {
    coordinator: "beta",
  }),
];

const labels = (listed: ReadonlyArray<Repository>) => {
  const tree = buildTree(coordinators, work, sessions, null);

  const items = navOf({
    branches: tree.branches,
    work: tree.work,
    unread: new Map(),
    asking: new Map(),
    repositories: listed,
    now: 0,
  });

  const result: Record<string, string> = {};

  for (const row of items.flatMap((group) => group.children ?? []))
    result[row.value ?? ""] = `${row.label}`;

  return result;
};

test("a row says its repository above its topic, unless it's the group's own", () => {
  expect(labels(repositories)).toEqual({
    "session:s1": "Wire the list",
    "session:s2": "[XX] Thing\nFix the badge",
    "session:s3": "A plain topic",
    "session:s4": "[XX] Other\nName it by its work",
    "session:s5": "Frontend: not a repository",
  });
});

test("with no repositories listed the rows are the plain titles, as when dot isn't there", () => {
  expect(labels([])).toEqual({
    "session:s1": "Wire the list",
    "session:s2": "Xt: fix the badge",
    "session:s3": "A plain topic",
    "session:s4": "Name it by its work",
    "session:s5": "Frontend: not a repository",
  });
});

propTest(
  "every session is on one row whatever the repositories, and no label is empty or opens with a line break",
  property(
    gen.array(gen.constantFrom(...repositories), { maxLength: 3 }),
    (listed) => {
      const tree = buildTree(coordinators, work, sessions, null);

      const items = navOf({
        branches: tree.branches,
        work: tree.work,
        unread: new Map(),
        asking: new Map(),
        repositories: listed,
        now: 0,
      });

      expect(sessionsOn(items).toSorted()).toEqual(
        sessions.map((each) => each.id).toSorted(),
      );

      for (const label of Object.values(labels(listed))) {
        expect(label.trim()).not.toBe("");
        expect(label.startsWith("\n")).toBe(false);
      }
    },
  ),
);
