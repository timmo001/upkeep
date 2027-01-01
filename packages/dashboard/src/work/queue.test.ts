import { describe, expect, test } from "bun:test";
import {
  CoordinatorId,
  HeldId,
  MachineId,
  RepoSlug,
  SessionId,
  WorkId,
} from "@upkeep/api/ids";
import { countsOf, type Group, Reason, type Row } from "@upkeep/api/work/Queue";
import { Speaker, type Work } from "@upkeep/api/work/Schema";
import { DateTime } from "effect";
import {
  also,
  applyChange,
  chipOf,
  movesOf,
  saidOf,
  searchText,
  summaryOf,
} from "./queue.ts";

const now = Date.parse("2026-12-30T12:00:00Z");

const at = (hoursAgo: number) =>
  DateTime.makeUnsafe(now - hoursAgo * 3_600_000);

const own = CoordinatorId.make("coord-a");

const row = (
  id: string,
  group: Group,
  extra: Partial<Row> = {},
  work: Partial<Work> = {},
): Row => ({
  work: {
    id: WorkId.make(id),
    kind: "task",
    title: id,
    body: "",
    state: "todo",
    stages: ["build"],
    flow: { research: "light", agents: "one", review: false, push: "push" },
    coordinator: own,
    repos: [],
    links: [],
    stale: false,
    createdAt: at(24),
    updatedAt: at(24),
    ...work,
  },
  group,
  reasons: [],
  on: [],
  since: at(1),
  ...extra,
});

const rows = [
  row("a", "waiting-on-you"),
  row("b", "queued"),
  row("c", "queued"),
  row("d", "backlog"),
  row("e", "done"),
];

const order = (found: ReadonlyArray<Row>) =>
  found.map((each) => `${each.work.id}:${each.group}`);

describe("moves", () => {
  test("up is before the row above in the same group", () => {
    expect(movesOf(rows, WorkId.make("c"))).toEqual({
      up: { before: WorkId.make("b") },
      top: { to: "top" },
    });
  });

  test("the first of a group, the backlog and done have none", () => {
    for (const id of ["b", "d", "e"])
      expect(movesOf(rows, WorkId.make(id))).toEqual({});
  });

  test("only work still to do is moved, or moved against", () => {
    const mixed = [
      row("f", "queued", {}, { state: "in-progress" }),
      row("g", "queued"),
      row("h", "queued", {}, { state: "review" }),
    ];

    expect(movesOf(mixed, WorkId.make("g"))).toEqual({});
    expect(movesOf(mixed, WorkId.make("h"))).toEqual({});
  });

  test("the top is above the other work still to do, never above what can't move", () => {
    const mixed = [
      row("f", "waiting-on-you", {}, { state: "in-progress" }),
      row("g", "waiting-on-you"),
      row("h", "waiting-on-you"),
    ];

    expect(movesOf(mixed, WorkId.make("h")).top).toEqual({ to: "top" });
    expect(
      order(
        applyChange(mixed, {
          kind: "move",
          work: WorkId.make("h"),
          move: { to: "top" },
        }),
      ),
    ).toEqual(["f:waiting-on-you", "h:waiting-on-you", "g:waiting-on-you"]);
  });

  test("a move shows at once, within its group", () => {
    expect(
      order(
        applyChange(rows, {
          kind: "move",
          work: WorkId.make("c"),
          move: { to: "top" },
        }),
      ),
    ).toEqual([
      "a:waiting-on-you",
      "c:queued",
      "b:queued",
      "d:backlog",
      "e:done",
    ]);
  });

  test("park, done and put back move the row to their group", () => {
    expect(
      order(applyChange(rows, { kind: "put-back", work: WorkId.make("e") })),
    ).toEqual([
      "a:waiting-on-you",
      "e:queued",
      "b:queued",
      "c:queued",
      "d:backlog",
    ]);

    expect(
      order(applyChange(rows, { kind: "park", work: WorkId.make("a") })),
    ).toEqual(["b:queued", "c:queued", "a:backlog", "d:backlog", "e:done"]);

    expect(
      order(applyChange(rows, { kind: "done", work: WorkId.make("b") })),
    ).toEqual([
      "a:waiting-on-you",
      "c:queued",
      "d:backlog",
      "b:done",
      "e:done",
    ]);
  });
  test("search reads who's on a row, its coordinator, kind and repository", () => {
    const found = row(
      "a",
      "working",
      {
        on: [
          {
            session: SessionId.make("s"),
            role: "builder",
            state: "running",
            title: "Machines",
            machine: MachineId.make("station"),
            since: at(1),
          },
        ],
      },
      { repos: [RepoSlug.make("acme/upkeep")] },
    );

    for (const word of ["builder", "Machines", "General", "task", "upkeep"])
      expect(searchText(found, "General")).toContain(word);
  });
});

describe("words", () => {
  const thread = Reason.cases.Held.make({
    group: "waiting-on-you",
    since: at(1),
    held: HeldId.make("held_1"),
    title: "Ship it?",
  });

  const worker = Reason.cases.Worker.make({
    group: "working",
    since: at(2),
    session: SessionId.make("ses_1"),
    role: "builder",
    state: "running",
  });

  test("a row's later reasons read as the rest of its sentence", () => {
    const found = row("a", "waiting-on-you", { reasons: [thread, worker] });

    expect(chipOf(found, now).words).toBe("Waits in Decisions");
    expect(also(found)).toBe("and a builder is running");
  });

  test("a running worker says for how long, and a bare row its group", () => {
    expect(chipOf(row("a", "working", { reasons: [worker] }), now).words).toBe(
      "Running 2h",
    );
    expect(chipOf(row("a", "nobody"), now).words).toBe("Nobody on it");
  });

  test("the written line fades after a day or past its date", () => {
    const line = (hours: number, until?: number) =>
      saidOf(
        row(
          "a",
          "queued",
          { saidBy: own },
          {
            status: {
              text: "Waiting on the release",
              by: Speaker.cases.Agent.make({}),
              at: at(hours),
              ...(until !== undefined && { until: at(until) }),
            },
          },
        ),
        now,
        () => "Machines",
      );

    expect(line(6)).toMatchObject({
      lead: "Said by Machines, 6h ago",
      faded: false,
    });
    expect(line(30)?.faded).toBe(true);
    expect(line(2, 1)?.faded).toBe(true);
  });

  test("the right column's line counts one coordinator", () => {
    const elsewhere = {
      group: "queued",
      work: { coordinator: CoordinatorId.make("other") },
    } as const;

    expect(summaryOf(countsOf([...rows, elsewhere], own))).toBe(
      "1 waiting, 0 working, 2 queued",
    );
  });
});

test("a pull request reason names its repository and number", () => {
  const found = row("a", "waiting", {
    reasons: [
      Reason.cases.PullRequest.make({
        group: "waiting",
        since: at(1),
        repo: RepoSlug.make("home-assistant/frontend"),
        number: 5,
        url: "https://github.com/home-assistant/frontend/pull/5",
        section: "waiting",
      }),
    ],
  });

  expect(chipOf(found, now).words).toBe("Waits on others");
});
