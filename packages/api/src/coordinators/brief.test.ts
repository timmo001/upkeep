/**
 * The brief's text as a property: for any brief, however many messages, work
 * items, workers, repositories and commits it has, the state page keeps its
 * budget and is cut with a pointer to its wiki page, every list is cut with
 * a count, the text never carries a log entry (a brief has no place for
 * one), and what a coordinator needs to act is in it: the work's titles, the
 * workers, the scan or why there is none, and the commits. When messages
 * have to go, the oldest go first; held items read in the order the brief
 * gives them, each with its kind and age.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { DateTime, Schema } from "effect";
import { budgets, renderBrief, statePathOf } from "./brief.ts";
import { Brief, Tile } from "./Schema.ts";

const decode = Schema.decodeUnknownSync(Brief);

const now = DateTime.makeUnsafe("2026-12-18T14:00:00.000Z");

const text = (max: number) => gen.string({ minLength: 0, maxLength: max });

const kinds = ["handover", "fyi", "ask", "reply"] as const;

interface Parts {
  readonly name: string;
  readonly description: string;
  readonly prompt: string;
  readonly state?: string;
  readonly others: ReadonlyArray<{ name: string; description: string }>;
  readonly work: ReadonlyArray<{ title: string; thread: boolean }>;
  readonly workers: ReadonlyArray<{ title: string; why: string }>;
  readonly repos?: ReadonlyArray<unknown>;
  readonly otherRepos?: ReadonlyArray<number>;
  readonly onRepos: ReadonlyArray<number>;
  readonly wiki: ReadonlyArray<number>;
  readonly held: ReadonlyArray<{ title: string; hours: number }>;
  readonly heldMore?: number;
  readonly messages: ReadonlyArray<{
    kind: (typeof kinds)[number];
    body: string;
  }>;
}

const parts = gen.record({
  name: text(40),
  description: text(900),
  prompt: text(900),
  others: gen.array(gen.record({ name: text(30), description: text(300) }), {
    maxLength: 30,
  }),
  work: gen.array(gen.record({ title: text(300), thread: gen.bool() }), {
    maxLength: 60,
  }),
  workers: gen.array(gen.record({ title: text(200), why: text(300) }), {
    maxLength: 40,
  }),
  onRepos: gen.array(gen.int({ min: 0, max: 99999 }), { maxLength: 40 }),
  wiki: gen.array(gen.int({ min: 0, max: 99999 }), { maxLength: 60 }),
  held: gen.array(
    gen.record({
      title: text(300),
      hours: gen.int({ min: 1, max: 20 }),
    }),
    { maxLength: 10 },
  ),
  messages: gen.array(
    gen.record({ kind: gen.constantFrom(...kinds), body: text(1500) }),
    { maxLength: 25 },
  ),
});

/** Message `index` is written at minute `index * 7 % 60`: all different, and not in list order. */
const minuteOf = (index: number) => (index * 7) % 60;

const empty: Parts = {
  name: "",
  description: "",
  prompt: "",
  others: [],
  work: [],
  workers: [],
  onRepos: [],
  wiki: [],
  held: [],
  messages: [],
};

const repoOf = (index: number, commits: number) => ({
  repo: `timmo001/repo-${index}`,
  scan: {
    machine: "station",
    branch: "main",
    worktrees: [{ path: `/work/repo-${index}-wt`, branch: "fix" }],
    dirty: 2,
    unpushed: 1,
  },
  versions: [{ machine: "station", version: "0.88.0.r1.gabc1234" }],
  pullRequests: [{ number: index + 1, title: "A change", state: "open" }],
  commits: Array.from({ length: commits }, (_, at) => ({
    sha: `abc${at}`,
    subject: `Commit ${at}`,
  })),
});

const briefOf = (given: Parts) =>
  decode({
    coordinator: {
      id: "upkeep",
      name: given.name === "" ? "Upkeep" : given.name,
      description: given.description,
      remit: {
        repos: ["timmo001/upkeep"],
        ownerGlobs: [],
        paths: [],
        machines: [],
        topics: [],
      },
      state: "active",
    },
    others: given.others.map((other, index) => ({
      id: `other${index}`,
      name: other.name,
      description: other.description,
    })),
    ...(given.state !== undefined && { state: given.state }),
    decisions: [],
    openWork: given.work.map((item, index) => ({
      id: `work-${index}`,
      title: item.title === "" ? `Work ${index}` : item.title,
      stage: "build",
      state: "in-progress",
      ...(item.thread && { thread: `thread-${index}` }),
      updatedAt: "2026-12-18T12:00:00.000Z",
    })),
    workers: given.workers.map((worker, index) => ({
      id: `ses_${index}`,
      title: worker.title === "" ? `Worker ${index}` : worker.title,
      role: "builder",
      state: "idle",
      why: worker.why === "" ? "Waiting" : worker.why,
    })),
    repos: given.repos ?? [],
    otherRepos: (given.otherRepos ?? []).map((commits, index) => ({
      repo: `timmo001/other-${index}`,
      commits,
    })),
    othersOnRepos: given.onRepos.map((id) => ({
      work: `work-${id}`,
      coordinator: "dotfiles",
      repo: "timmo001/skills",
    })),
    unreadMessages: given.messages.map((entry, index) => ({
      id: `msg-${index}`,
      kind: entry.kind,
      from: "dotfiles",
      to: "upkeep",
      body: `[m${index}] ${entry.body}`,
      wiki: [],
      state: "open",
      read: false,
      at: `2026-12-18T12:${String(minuteOf(index)).padStart(2, "0")}:00.000Z`,
    })),
    held: given.held.map((item, index) => ({
      id: `held_${index}`,
      kind: "failure",
      title: item.title === "" ? `Failure ${index}` : item.title,
      at: DateTime.formatIso(DateTime.subtract(now, { hours: item.hours })),
    })),
    ...(given.heldMore !== undefined && { heldMore: given.heldMore }),
    wiki: given.wiki.map((id) => `repos/page-${id}`),
    prompt: given.prompt,
    text: "",
  });

propTest(
  "a rendered brief is bounded by its section budgets, whatever the lists and texts run to",
  property(parts, (given) => {
    expect(renderBrief(briefOf(given), now).length).toBeLessThan(40_000);
  }),
);

propTest(
  "a brief has no place for a log entry: one smuggled onto it never reaches the text",
  property(parts, (given) => {
    const brief = Object.assign({}, briefOf(given), {
      log: [{ text: "LOG-ENTRY-MARKER" }],
    });

    expect(renderBrief(brief, now)).not.toContain("LOG-ENTRY-MARKER");
  }),
);

propTest(
  "when messages have to go the oldest go first: the ones kept are the newest",
  property(parts, (given) => {
    const rendered = renderBrief(briefOf(given), now);

    const byAge = given.messages
      .map((_entry, index) => index)
      .toSorted((a, b) => minuteOf(a) - minuteOf(b));

    const kept = byAge.map((index) => rendered.includes(`[m${index}] `));

    const firstKept = kept.indexOf(true);

    if (firstKept !== -1)
      expect(kept.slice(firstKept).every(Boolean)).toBe(true);

    expect(kept.filter(Boolean).length).toBe(
      Math.min(given.messages.length, budgets.messages),
    );
  }),
);

propTest(
  "held items show their id, kind and age, in the order the brief gives them",
  property(
    gen.array(gen.int({ min: 1, max: 20 }), { minLength: 1, maxLength: 4 }),
    (hours) => {
      const rendered = renderBrief(
        briefOf({
          ...empty,
          held: hours.map((each, index) => ({
            title: `Failure ${index}`,
            hours: each,
          })),
        }),
        now,
      );

      const lines = rendered
        .split("\n")
        .filter((line) => line.startsWith("- held_"));

      expect(lines).toEqual(
        hours.map(
          (each, index) =>
            `- held_${index} (failure, ${each}h): Failure ${index}`,
        ),
      );
    },
  ),
);

propTest(
  "held items the server's cap cut off are counted on the last line of their section",
  property(
    gen.int({ min: 1, max: 30 }),
    gen.int({ min: 1, max: 10 }),
    (more, shown) => {
      const rendered = renderBrief(
        briefOf({
          ...empty,
          held: Array.from({ length: shown }, (_, index) => ({
            title: `Failure ${index}`,
            hours: 1,
          })),
          heldMore: more,
        }),
        now,
      );

      const section = rendered
        .split("\n")
        .slice(rendered.split("\n").indexOf("## Held for the user") + 1);

      expect(section.slice(0, shown + 1).at(-1)).toBe(`- ... and ${more} more`);
      expect(section.filter((line) => line.startsWith("- held_"))).toHaveLength(
        shown,
      );
    },
  ),
);

propTest(
  "unread messages show their id, kind and sender, so one can be answered or accepted by id",
  property(gen.int({ min: 1, max: 4 }), (count) => {
    const rendered = renderBrief(
      briefOf({
        ...empty,
        messages: Array.from({ length: count }, (_, index) => ({
          kind: kinds[index % kinds.length] ?? "ask",
          body: `Body ${index}`,
        })),
      }),
      now,
    );

    for (let index = 0; index < count; index++) {
      const kind = kinds[index % kinds.length];

      expect(rendered).toContain(`- ${kind} msg-${index} from dotfiles at `);
    }
  }),
);

/** Letters only, so trimming and line folding never change what's counted. */
const letters = (length: number) => "x".repeat(length);

propTest(
  "the state page is in the text whole up to its budget, and cut after it with a pointer to its wiki page",
  property(gen.int({ min: 1, max: budgets.state + 3000 }), (length) => {
    const rendered = renderBrief(
      briefOf({ ...empty, state: letters(length) }),
      now,
    );

    const pointer = `the rest is on the wiki page ${statePathOf("upkeep")}`;

    if (length <= budgets.state) {
      expect(rendered).toContain(letters(length));
      expect(rendered).not.toContain(pointer);
    } else {
      expect(rendered).toContain(letters(budgets.state));
      expect(rendered).not.toContain(letters(budgets.state + 1));
      expect(rendered).toContain(pointer);
    }
  }),
);

test("a brief with no state page says there is none, naming its page", () => {
  expect(renderBrief(briefOf(empty), now)).toContain(
    `None saved yet (${statePathOf("upkeep")})`,
  );
});

propTest(
  "open work lists its title, stage and thread, and workers their role, state and why, up to the budget and then counts the rest",
  property(
    gen.int({ min: 1, max: budgets.work + 10 }),
    gen.int({ min: 1, max: budgets.workers + 10 }),
    (work, workers) => {
      const rendered = renderBrief(
        briefOf({
          ...empty,
          work: Array.from({ length: work }, (_, index) => ({
            title: `Title ${index}`,
            thread: true,
          })),
          workers: Array.from({ length: workers }, (_, index) => ({
            title: `Builder ${index}`,
            why: `Waiting for go ${index}`,
          })),
        }),
        now,
      );

      expect(rendered).toContain(
        "- work-0 [build, in-progress] Title 0 (thread thread-0), updated 2h ago",
      );
      expect(rendered).toContain(
        '- ses_0 builder idle "Builder 0": Waiting for go 0',
      );

      const shownWork = Math.min(work, budgets.work);
      const shownWorkers = Math.min(workers, budgets.workers);

      expect(
        rendered.split("\n").filter((line) => line.startsWith("- work-")),
      ).toHaveLength(shownWork + 0);
      expect(
        rendered.split("\n").filter((line) => line.startsWith("- ses_")),
      ).toHaveLength(shownWorkers);

      if (work > budgets.work)
        expect(rendered).toContain(`- ... and ${work - budgets.work} more`);

      if (workers > budgets.workers)
        expect(rendered).toContain(
          `- ... and ${workers - budgets.workers} more`,
        );
    },
  ),
);

propTest(
  "a scanned repository shows its branch, what isn't committed or pushed, its running builds, pull requests and commits, cut to the budget",
  property(gen.int({ min: 1, max: budgets.commits + 10 }), (commits) => {
    const rendered = renderBrief(
      briefOf({ ...empty, repos: [repoOf(0, commits)] }),
      now,
    );

    expect(rendered).toContain("### timmo001/repo-0");
    expect(rendered).toContain(
      "main on station: 2 uncommitted, 1 unpushed, 1 worktrees",
    );
    expect(rendered).toContain("running: station 0.88.0.r1.gabc1234");
    expect(rendered).toContain("- #1 A change (open)");
    expect(rendered).toContain("- abc0 Commit 0");

    expect(
      rendered.split("\n").filter((line) => line.startsWith("- abc")),
    ).toHaveLength(Math.min(commits, budgets.commits));

    if (commits > budgets.commits)
      expect(rendered).toContain(`- ... and ${commits - budgets.commits} more`);
  }),
);

propTest(
  "a repository whose scan couldn't be had says so with the reason, and the brief still has everything else",
  property(
    gen.stringOf(gen.char(), { minLength: 1, maxLength: 40 }),
    (reason) => {
      const rendered = renderBrief(
        briefOf({
          ...empty,
          work: [{ title: "Keep going", thread: false }],
          repos: [
            {
              repo: "timmo001/upkeep",
              versions: [],
              pullRequests: [],
              commits: [],
              unavailable: reason,
            },
          ],
        }),
        now,
      );

      expect(rendered).toContain("### timmo001/upkeep");
      expect(rendered).toContain("scan unavailable: ");
      expect(rendered).toContain("Keep going");
    },
  ),
);

test("other repositories show only how many commits they have", () => {
  expect(renderBrief(briefOf({ ...empty, otherRepos: [3, 1] }), now)).toContain(
    "- timmo001/other-0: 3 since a week ago (no checkpoint yet)",
  );
});

test("the status rows and notes are in the brief, and a coordinator with none of its own says so", () => {
  const withStatus = (status: ReadonlyArray<unknown>) =>
    renderBrief(
      Object.assign({}, briefOf(empty), {
        status: Schema.decodeUnknownSync(Schema.Array(Tile))(status),
      }),
      now,
    );

  const tile = (label: string, by: string, more: { kind?: string } = {}) => ({
    label,
    value: "fine",
    state: "ok",
    ttl: 60,
    setAt: "2026-12-18T14:00:00.000Z",
    by,
    ...more,
  });

  const rendered = withStatus([
    tile("Session", "server"),
    tile("Deploy", "coordinator"),
    tile("Sweep", "coordinator", { kind: "running" }),
  ]);

  expect(rendered).toContain("Session: fine [ok] (filled by Upkeep)");
  expect(rendered).toContain("Deploy: fine [ok]\n");
  expect(rendered).toContain("Sweep: fine [ok] (running)");
  expect(rendered).not.toContain("none of yours");
  expect(withStatus([])).toContain("none of yours");
});
