/**
 * Routing's property tests: the answer is deterministic and independent of
 * the order of `coordinators`, each rank beats every later one, a repository
 * path entry beats every owner glob, the longest glob wins, nothing matching
 * leaves General, and the seeded System Bridge and Home Assistant remits split
 * Home Assistant Core by path.
 */
import { expect, test } from "bun:test";
import { type Gen, gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { CoordinatorId, MachineId, RepoSlug, WorkId } from "../ids.ts";
import type { Coordinator, Remit, RouteRule } from "./Schema.ts";
import { route, type RouteInput } from "./route.ts";

const id = (value: string) => CoordinatorId.make(value);
const repo = (value: string) => RepoSlug.make(value);
const machine = (value: string) => MachineId.make(value);

const emptyRemit: Remit = {
  repos: [],
  ownerGlobs: [],
  paths: [],
  machines: [],
  topics: [],
};

const coordinator = (
  name: string,
  remit: Partial<Remit> = {},
): Coordinator => ({
  id: id(name),
  name,
  description: "",
  remit: Object.assign({}, emptyRemit, remit),
  state: "active",
});

/** The seeded remits that matter for Home Assistant Core's split. */
const seededHomeAssistant = coordinator("home-assistant", {
  repos: [repo("timmo001/ha-bridge")],
  ownerGlobs: ["home-assistant/*", "OpenHomeFoundation/*", "timmo001/ha-*"],
});

const seededSystemBridge = coordinator("system-bridge", {
  repos: [repo("timmo001/system-bridge")],
  paths: [
    {
      repo: repo("home-assistant/core"),
      path: "homeassistant/components/system_bridge",
    },
  ],
});

const subjectRepo = repo("owner/name");

const ranks = [
  "open-work",
  "named",
  "repo",
  "repo-path",
  "owner-glob",
  "machine",
  "topic",
] as const satisfies ReadonlyArray<RouteRule>;

interface Fragment {
  readonly remit: Partial<Remit>;
  readonly subject: RouteInput["subject"];
  readonly openWork: RouteInput["openWork"];
}

/** A remit that matches on one rank only, and the subject fields it needs. */
const fragment = (rank: (typeof ranks)[number], owner: string): Fragment => {
  switch (rank) {
    case "open-work":
      return {
        remit: {},
        subject: { work: WorkId.make("w1") },
        openWork: [
          { work: WorkId.make("w1"), coordinator: id(owner), repos: [] },
        ],
      };

    case "named":
      return { remit: {}, subject: { coordinator: id(owner) }, openWork: [] };

    case "repo":
      return {
        remit: { repos: [subjectRepo] },
        subject: { repo: subjectRepo },
        openWork: [],
      };

    case "repo-path":
      return {
        remit: { paths: [{ repo: subjectRepo, path: "src" }] },
        subject: { repo: subjectRepo, path: "src/deep/file.ts" },
        openWork: [],
      };

    case "owner-glob":
      return {
        remit: { ownerGlobs: ["owner/*"] },
        subject: { repo: subjectRepo },
        openWork: [],
      };

    case "machine":
      return {
        remit: { machines: [machine("m1")] },
        subject: { machine: machine("m1") },
        openWork: [],
      };

    case "topic":
      return {
        remit: { topics: ["t1"] },
        subject: { topic: "T1" },
        openWork: [],
      };
  }
};

const pool = [
  "general",
  "upkeep",
  "kestrel",
  "machines",
  "groundwork",
] as const;

const remitGen = gen.record({
  repos: gen.uniqueArray(gen.constantFrom("a/x", "a/y", "b/x"), {
    maxLength: 2,
  }),
  ownerGlobs: gen.uniqueArray(gen.constantFrom("a/*", "b/*", "*/x", "a/x*"), {
    maxLength: 2,
  }),
  paths: gen.uniqueArray(
    gen.record({
      repo: gen.constantFrom("a/x", "b/x"),
      path: gen.constantFrom("src", "src/deep", "docs"),
    }),
    { maxLength: 2, by: (entry) => `${entry.repo}:${entry.path}` },
  ),
  machines: gen.uniqueArray(gen.constantFrom("m1", "m2"), { maxLength: 1 }),
  topics: gen.uniqueArray(gen.constantFrom("t1", "t2"), { maxLength: 1 }),
});

const worldGen = gen.uniqueArray(
  gen.record({ id: gen.constantFrom(...pool), remit: remitGen }),
  { minLength: 1, maxLength: 5, by: (entry) => entry.id },
);

type World = typeof worldGen extends Gen<infer T> ? T : never;

const subjectGen = gen.record({
  repo: gen.option(gen.constantFrom("a/x", "A/X", "a/y", "b/x", "c/z"), {
    nil: undefined,
  }),
  path: gen.option(gen.constantFrom("src/a.ts", "src/deep/b.ts", "docs/c.md"), {
    nil: undefined,
  }),
  machine: gen.option(gen.constantFrom("m1", "m2", "m3"), { nil: undefined }),
  topic: gen.option(gen.constantFrom("t1", "T2", "t3"), { nil: undefined }),
});

type RawSubject = typeof subjectGen extends Gen<infer T> ? T : never;

const build = (world: World) =>
  world.map((entry) =>
    coordinator(entry.id, {
      repos: entry.remit.repos.map(repo),
      ownerGlobs: entry.remit.ownerGlobs,
      paths: entry.remit.paths.map((p) => ({
        repo: repo(p.repo),
        path: p.path,
      })),
      machines: entry.remit.machines.map(machine),
      topics: entry.remit.topics,
    }),
  );

interface MutableSubject {
  repo?: RepoSlug;
  path?: string;
  machine?: MachineId;
  topic?: string;
}

const subjectOf = (raw: RawSubject) => {
  const subject: MutableSubject = {};

  if (raw.repo !== undefined) subject.repo = repo(raw.repo);

  if (raw.path !== undefined) subject.path = raw.path;

  if (raw.machine !== undefined) subject.machine = machine(raw.machine);

  if (raw.topic !== undefined) subject.topic = raw.topic;

  return subject;
};

const maskGen = gen.array(gen.bool(), { minLength: 4, maxLength: 4 });

/** `owner/name` with each masked character of the name replaced by a star. */
const globOf = (mask: ReadonlyArray<boolean>) =>
  `owner/${"name"
    .split("")
    .map((char, index) => (mask[index] ? "*" : char))
    .join("")}`;

const literals = (mask: ReadonlyArray<boolean>) =>
  mask.filter((star) => !star).length;

propTest(
  "route is deterministic and doesn't depend on the order of coordinators",
  property(
    worldGen,
    subjectGen,
    gen.int({ min: 0, max: 4 }),
    (world, raw, turn) => {
      const coordinators = build(world);
      const input = { subject: subjectOf(raw), coordinators, openWork: [] };
      const answer = route(input);
      const cut = turn % coordinators.length;

      expect(route(input)).toEqual(answer);
      expect(
        route({ ...input, coordinators: coordinators.toReversed() }),
      ).toEqual(answer);
      expect(
        route({
          ...input,
          coordinators: coordinators
            .slice(cut)
            .concat(coordinators.slice(0, cut)),
        }),
      ).toEqual(answer);
    },
  ),
);

propTest(
  "route answers an active coordinator, or General",
  property(worldGen, subjectGen, (world, raw) => {
    const coordinators = build(world);

    const answer = route({
      subject: subjectOf(raw),
      coordinators,
      openWork: [],
    });

    if (answer.by === "general") {
      expect(answer.coordinator).toBe(id("general"));
    } else {
      expect(coordinators.some((c) => c.id === answer.coordinator)).toBe(true);
    }
  }),
);

propTest(
  "a subject nothing in the remits matches goes to General",
  property(worldGen, (world) => {
    const answer = route({
      subject: {
        repo: repo("zz/nothing"),
        path: "nowhere/file",
        machine: machine("m-none"),
        topic: "no-such-topic",
      },
      coordinators: build(world),
      openWork: [],
    });

    expect(answer).toEqual({ coordinator: id("general"), by: "general" });
  }),
);

const rankPairs = ranks.flatMap((first, index) =>
  ranks.slice(index + 1).map((second) => [first, second] as const),
);

propTest(
  "each rank beats every later one",
  property(
    gen.constantFrom(...rankPairs),
    gen.bool(),
    ([winnerRank, loserRank], flip) => {
      const winnerId = flip ? "kestrel" : "upkeep";
      const loserId = flip ? "upkeep" : "kestrel";
      const win = fragment(winnerRank, winnerId);
      const lose = fragment(loserRank, loserId);

      const answer = route({
        subject: Object.assign({}, lose.subject, win.subject),
        coordinators: [
          coordinator("general"),
          coordinator(winnerId, win.remit),
          coordinator(loserId, lose.remit),
        ],
        openWork: win.openWork.concat(lose.openWork),
      });

      expect(answer).toEqual({ coordinator: id(winnerId), by: winnerRank });
    },
  ),
);

propTest(
  "a repository path entry beats every owner glob, however literal",
  property(maskGen, gen.bool(), (mask, flip) => {
    const pathOwner = flip ? "kestrel" : "upkeep";
    const globOwner = flip ? "upkeep" : "kestrel";

    const answer = route({
      subject: { repo: subjectRepo, path: "src/file.ts" },
      coordinators: [
        coordinator("general"),
        coordinator(pathOwner, { paths: [{ repo: subjectRepo, path: "src" }] }),
        coordinator(globOwner, { ownerGlobs: [globOf(mask)] }),
      ],
      openWork: [],
    });

    expect(answer).toEqual({ coordinator: id(pathOwner), by: "repo-path" });
  }),
);

propTest(
  "the longer repository path entry wins when two match the same path",
  property(
    gen.constantFrom("src", "docs"),
    gen.constantFrom("a.ts", "x/y.ts"),
    gen.bool(),
    (shorter, file, flip) => {
      const shortOwner = flip ? "kestrel" : "upkeep";
      const longOwner = flip ? "upkeep" : "kestrel";
      const longer = `${shorter}/deep`;

      const answer = route({
        subject: { repo: subjectRepo, path: `${longer}/${file}` },
        coordinators: [
          coordinator("general"),
          coordinator(shortOwner, {
            paths: [{ repo: subjectRepo, path: shorter }],
          }),
          coordinator(longOwner, {
            paths: [{ repo: subjectRepo, path: longer }],
          }),
        ],
        openWork: [],
      });

      expect(answer).toEqual({ coordinator: id(longOwner), by: "repo-path" });
    },
  ),
);

propTest(
  "the owner glob with the most literal characters wins",
  property(maskGen, maskGen, (maskA, maskB, cx) => {
    cx.assume(literals(maskA) !== literals(maskB));

    const answer = route({
      subject: { repo: subjectRepo },
      coordinators: [
        coordinator("general"),
        coordinator("upkeep", { ownerGlobs: [globOf(maskA)] }),
        coordinator("kestrel", { ownerGlobs: [globOf(maskB)] }),
      ],
      openWork: [],
    });

    expect(answer).toEqual({
      coordinator: id(literals(maskA) > literals(maskB) ? "upkeep" : "kestrel"),
      by: "owner-glob",
    });
  }),
);

propTest(
  "a glob's star stops at a slash, and matching ignores case",
  property(
    gen.constantFrom("owner/name", "OWNER/Name", "Owner/NAME"),
    (slug) => {
      const matches = (glob: string) =>
        route({
          subject: { repo: repo(slug) },
          coordinators: [coordinator("kestrel", { ownerGlobs: [glob] })],
          openWork: [],
        }).by === "owner-glob";

      expect(matches("owner/*")).toBe(true);
      expect(matches("*/name")).toBe(true);
      expect(matches("*")).toBe(false);
      expect(matches("owner/na")).toBe(false);
    },
  ),
);

propTest(
  "a topic only two coordinators carry goes to General",
  property(gen.constantFrom("t1", "T1"), (topic) => {
    const both = [
      coordinator("upkeep", { topics: ["t1"] }),
      coordinator("kestrel", { topics: ["T1"] }),
    ];

    expect(
      route({ subject: { topic }, coordinators: both, openWork: [] }),
    ).toEqual({ coordinator: id("general"), by: "general" });
    expect(
      route({
        subject: { topic },
        coordinators: both.slice(0, 1),
        openWork: [],
      }),
    ).toEqual({ coordinator: id("upkeep"), by: "topic" });
  }),
);

propTest(
  "a named coordinator that isn't active, or other work on the repository, never routes",
  property(gen.constantFrom("a/x", "b/x"), (slug) => {
    const answer = route({
      subject: { coordinator: id("kestrel"), repo: repo(slug) },
      coordinators: [coordinator("upkeep")],
      openWork: [
        {
          work: WorkId.make("w-other"),
          coordinator: id("upkeep"),
          repos: [repo(slug)],
        },
      ],
    });

    expect(answer).toEqual({ coordinator: id("general"), by: "general" });
  }),
);

propTest(
  "System Bridge gets Home Assistant Core's integration and Home Assistant the rest",
  property(
    gen.constantFrom("__init__.py", "coordinator.py", "deep/nested.py"),
    gen.constantFrom(
      "homeassistant/components/hue/light.py",
      "homeassistant/components/system_bridge_extra/a.py",
      "tests/components/hue/test_light.py",
    ),
    (file, elsewhere) => {
      const coordinators = [
        coordinator("general"),
        seededHomeAssistant,
        seededSystemBridge,
      ];

      const core = repo("home-assistant/core");

      expect(
        route({
          subject: {
            repo: core,
            path: `homeassistant/components/system_bridge/${file}`,
          },
          coordinators,
          openWork: [],
        }),
      ).toEqual({ coordinator: id("system-bridge"), by: "repo-path" });

      expect(
        route({
          subject: { repo: core, path: elsewhere },
          coordinators,
          openWork: [],
        }),
      ).toEqual({ coordinator: id("home-assistant"), by: "owner-glob" });

      expect(
        route({ subject: { repo: core }, coordinators, openWork: [] }),
      ).toEqual({ coordinator: id("home-assistant"), by: "owner-glob" });
    },
  ),
);

test("work open on the subject wins over a named coordinator", () => {
  expect(
    route({
      subject: { work: WorkId.make("w1"), coordinator: id("kestrel") },
      coordinators: [coordinator("upkeep"), coordinator("kestrel")],
      openWork: [
        { work: WorkId.make("w1"), coordinator: id("upkeep"), repos: [] },
      ],
    }),
  ).toEqual({ coordinator: id("upkeep"), by: "open-work" });
});
