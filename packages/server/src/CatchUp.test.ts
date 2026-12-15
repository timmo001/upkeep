/**
 * The Catch up page's rules: which areas there are, where a group goes and
 * what comes first in Needs doing now. A wrong rule hides something quietly,
 * so they're checked here rather than through the page.
 */
import type { Domain } from "@upkeep/api";
import { expect, test } from "bun:test";
import {
  catchUpPage,
  headline,
  hitsOf,
  isBotTalk,
  needsNow,
  personalAreas,
  placeGroup,
  type CatchUpInput,
} from "./CatchUp";

const subject = (
  repo: string,
  number: number,
  title: string,
  labels: ReadonlyArray<string> = [],
  author = "someone",
): Domain.TimelineSubject => ({
  key: `${repo}#${number}`,
  kind: "pull_request",
  number,
  title,
  state: "merged",
  author,
  url: `https://github.com/${repo}/pull/${number}`,
  labels,
});

const group = (
  repo: string,
  number: number,
  title: string,
  options: { labels?: ReadonlyArray<string>; actor?: string } = {},
): Domain.TimelineGroup => {
  const about = subject(repo, number, title, options.labels);

  return {
    key: about.key,
    subject: about,
    lastAt: 1000,
    items: [
      {
        id: `pr:${about.key}`,
        kind: "pull_request",
        action: "merged",
        repo,
        actor: options.actor ?? "someone",
        at: 1000,
        title,
        url: about.url,
        subject: about,
      },
    ],
    more: 0,
  };
};

const area = (
  id: string,
  repos: ReadonlyArray<string>,
  options: Partial<Domain.CatchUpArea> = {},
): Domain.CatchUpArea => ({
  id,
  name: id,
  context: "work",
  repos,
  labels: [],
  checked: false,
  ...options,
});

test("a hub stays an area of its own and doesn't join the repositories it's used by", () => {
  const areas = personalAreas(
    ["me/dotfiles", "me/kit", "me/app-a", "me/app-b", "me/lonely"],
    [
      { repo: "me/kit", consumer: "me/app-a" },
      { repo: "me/kit", consumer: "me/app-b" },
      { repo: "me/dotfiles", consumer: "me/app-a" },
      { repo: "me/dotfiles", consumer: "me/app-b" },
      { repo: "me/dotfiles", consumer: "me/kit" },
      { repo: "me/dotfiles", consumer: "me/lonely" },
    ],
    4,
  );

  expect(areas.map((each) => [each.name, each.repos])).toEqual([
    ["dotfiles", ["me/dotfiles"]],
    ["kit", ["me/app-a", "me/app-b", "me/kit"]],
    ["lonely", ["me/lonely"]],
  ]);
});

test("a group goes to the first area whose repository and labels it matches", () => {
  const areas = [
    area("ai", ["org/frontend"], { labels: ["AI"] }),
    area("frontend", ["org/frontend"]),
  ];

  const dropped = new Map<string, number>();

  expect(
    placeGroup(
      group("org/frontend", 1, "Add a prompt", { labels: ["ai"] }),
      areas,
      new Map(),
      dropped,
    ),
  ).toEqual({ section: "ai", unchecked: false });

  expect(
    placeGroup(
      group("org/frontend", 2, "Fix a card"),
      areas,
      new Map(),
      dropped,
    ),
  ).toEqual({ section: "frontend", unchecked: false });

  expect(
    placeGroup(group("org/other", 3, "Fix a card"), areas, new Map(), dropped),
  ).toEqual({ section: "other" });
});

test("a checked area shows what it hasn't checked yet, and passes on what it left out", () => {
  const areas = [
    area("ai", ["org/frontend"], { checked: true }),
    area("frontend", ["org/frontend"]),
  ];

  const unchecked = group("org/frontend", 1, "Add a prompt");
  const left = group("org/frontend", 2, "Fix a card");
  const dropped = new Map<string, number>();

  const placements = new Map([
    [
      `${left.key}\u0000ai`,
      {
        key: left.key,
        area: "ai",
        keep: false,
        why: "12% about AI",
        subject: null,
        at: 1000,
      },
    ],
  ]);

  expect(placeGroup(unchecked, areas, placements, dropped)).toEqual({
    section: "ai",
    unchecked: true,
  });

  expect(placeGroup(left, areas, placements, dropped)).toEqual({
    section: "frontend",
    unchecked: false,
  });

  expect(dropped.get("ai")).toBe(1);
});

test("a search hit shows on its own unless it's yours or the timeline has it", () => {
  const hit = (number: number, author: string) => {
    const about = subject("org/core", number, "A change", [], author);

    return {
      key: about.key,
      area: "area:ai",
      keep: true,
      why: "found",
      subject: about,
      at: 1000,
    };
  };

  expect(
    hitsOf(
      [hit(1, "peer"), hit(2, "Me"), hit(3, "peer")],
      new Set(["org/core#3"]),
      "me",
    ).map((group) => group.key),
  ).toEqual(["org/core#1"]);
});

test("what Upkeep pushed alone makes no area, and folds into Everything else", () => {
  const page = catchUpPage({
    now: 5000,
    marks: { work: 100, personal: 100 },
    from: { work: 100, personal: 100 },
    rules: { areas: [], workSites: [], priorityRepos: [], hubAt: 8 },
    groups: [group("me/busy", 1, "Fix a card")],
    login: "me",
    placements: [],
    consumers: [],
    tracked: ["me/busy", "me/quiet"],
    failed: [],
    changes: [
      { repo: "me/busy", run: "r1", at: 1000 },
      { repo: "me/quiet", run: "r2", at: 1000 },
    ],
    attention: {
      items: [],
      comments: [],
      rules: [],
      changes: [],
      releases: [],
      since: null,
      collectedAt: null,
      refreshAt: null,
      workTime: true,
      staleDays: 14,
    },
    ciJob: "ci",
    sorting: false,
  });

  expect(
    page.sections.map((section) => [
      section.id,
      section.automation.map((each) => each.repo),
    ]),
  ).toEqual([
    ["uses:me/busy", ["me/busy"]],
    ["other", ["me/quiet"]],
  ]);
});

test("a failure shows only the first line of its error, cut short", () => {
  expect(
    headline("\n  StageFailed: typecheck failed\n$ tsc\nerror TS2345 ..."),
  ).toBe("StageFailed: typecheck failed");
  expect(headline("x".repeat(500))).toHaveLength(160);
  expect(
    headline(
      "ConsumersFailed: Couldn't bump me/a, me/b:\nme/a: mise run check exited with 1\n$ tsc",
    ),
  ).toBe("me/a: mise run check exited with 1");
});

test("a run that failed for several repositories is one item, naming its release", () => {
  const page = catchUpPage({
    now: 5000,
    marks: { work: 100, personal: 100 },
    from: { work: 100, personal: 100 },
    rules: { areas: [], workSites: [], priorityRepos: [], hubAt: 8 },
    groups: [],
    login: "me",
    placements: [],
    consumers: [],
    tracked: [],
    failed: [
      {
        id: "r1",
        job: "bump",
        repos: ["me/a", "me/b", "me/c"],
        release: "me/kit@1.2.0",
        error:
          "ConsumersFailed: Couldn't bump me/a, me/b, me/c:\n$ tsc\nerror TS2322: not assignable",
        at: 1000,
      },
    ],
    changes: [],
    attention: {
      items: [],
      comments: [],
      rules: [],
      changes: [],
      releases: [],
      since: null,
      collectedAt: null,
      refreshAt: null,
      workTime: true,
      staleDays: 14,
    },
    ciJob: "ci",
    sorting: false,
  });

  expect(page.now.map((item) => [item.title, item.repo, item.excerpt])).toEqual(
    [
      [
        "bump of me/kit@1.2.0 failed for a, b and c",
        "me/a",
        "ConsumersFailed: Couldn't bump me/a, me/b, me/c:\nerror TS2322: not assignable",
      ],
    ],
  );
});

test("a checked area's label puts a group straight in, with no check", () => {
  const areas = [
    area("llm", ["org/core"], {
      labels: ["integration: ollama"],
      checked: true,
    }),
  ];

  expect(
    placeGroup(
      group("org/core", 1, "Add tool calls", {
        labels: ["integration: Ollama"],
      }),
      areas,
      new Map(),
      new Map(),
    ),
  ).toEqual({ section: "llm", unchecked: false });

  expect(
    placeGroup(
      group("org/core", 2, "Tidy a sensor"),
      areas,
      new Map(),
      new Map(),
    ),
  ).toEqual({ section: "llm", unchecked: true });
});

test("dependency updates go to Dependencies, whoever made them", () => {
  const areas = [area("frontend", ["org/frontend"])];

  expect(
    placeGroup(
      group("org/frontend", 1, "Update dependency lit to v4", {
        actor: "renovate[bot]",
      }),
      areas,
      new Map(),
      new Map(),
    ),
  ).toEqual({ section: "dependencies" });

  expect(
    placeGroup(
      group("org/frontend", 2, "chore(deps): bump vite"),
      areas,
      new Map(),
      new Map(),
    ),
  ).toEqual({ section: "dependencies" });
});

test("bots reviewing or commenting are left out, people and dependency bots stay", () => {
  const item = (actor: string, action: string): Domain.TimelineItem => ({
    id: `${actor}-${action}`,
    kind: "review",
    action,
    repo: "org/frontend",
    actor,
    at: 1,
    title: "t",
    url: "u",
    subject: null,
  });

  expect(isBotTalk(item("Copilot", "reviewed"))).toBe(true);
  expect(isBotTalk(item("coderabbitai[bot]", "commented"))).toBe(true);
  expect(isBotTalk(item("maartenla", "approved"))).toBe(false);
  expect(isBotTalk(item("renovate[bot]", "commented"))).toBe(false);
  expect(isBotTalk(item("github-actions[bot]", "published"))).toBe(false);
});

test("what others in a stack wait on comes first, then the priority repositories", () => {
  const item = (url: string, repo: string, changedAt: number, stack = false) =>
    ({
      url,
      kind: "pull",
      repo,
      number: 1,
      title: url,
      author: "peer",
      yours: false,
      work: true,
      crossover: false,
      priority: null,
      workspace: null,
      github: null,
      youActedLast: false,
      involved: true,
      activityAt: changedAt,
      updatedAt: changedAt,
      signals: [{ kind: "review-requested", detail: null }],
      labels: [],
      notification: null,
      fingerprint: "",
      section: "needs-you",
      firstSeen: 0,
      changedAt,
      hidden: false,
      hiddenForever: false,
      note: null,
      area: { id: `repo:${repo}`, name: repo },
      stack,
    }) satisfies Domain.AttentionItem;

  const input: CatchUpInput = {
    now: 5000,
    marks: { work: 100, personal: 100 },
    from: { work: 100, personal: 100 },
    rules: {
      areas: [],
      workSites: [],
      priorityRepos: ["org/core"],
      hubAt: 8,
    },
    groups: [],
    login: "me",
    placements: [],
    consumers: [],
    tracked: [],
    failed: [],
    changes: [],
    attention: {
      items: [
        item("https://github.com/org/other/pull/1", "org/other", 4000),
        item("https://github.com/org/core/pull/2", "org/core", 3000),
        item("https://github.com/org/other/pull/3", "org/other", 2000, true),
        item("https://github.com/org/other/pull/4", "org/other", 1000, true),
        item("https://github.com/org/other/pull/5", "org/other", 50),
      ],
      comments: [],
      rules: [],
      changes: [],
      releases: [],
      since: null,
      collectedAt: null,
      refreshAt: null,
      workTime: true,
      staleDays: 14,
    },
    ciJob: "ci",
    sorting: false,
  };

  expect(needsNow(input).map((each) => each.url)).toEqual([
    "https://github.com/org/other/pull/3",
    "https://github.com/org/other/pull/4",
    "https://github.com/org/core/pull/2",
    "https://github.com/org/other/pull/1",
  ]);
});
