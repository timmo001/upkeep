import { expect, test } from "bun:test";
import { RepoSlug } from "@upkeep/api/ids";
import { BranchClaim, defaultFlow, Link, Work } from "@upkeep/api/work/Schema";
import { Effect, Schema } from "effect";
import { chooseWork, nearestWorkThread } from "./place.ts";

const work = (
  id: string,
  links: ReadonlyArray<typeof Link.Type>,
  thread?: string,
  changed: { readonly state?: string; readonly updatedAt?: string } = {},
) =>
  Schema.decodeUnknownSync(Work)({
    id: `work_${id}`,
    kind: "task",
    title: id,
    body: "",
    stages: [],
    state: "in-progress",
    stale: false,
    coordinator: "home-assistant",
    ...(thread !== undefined && { thread }),
    repos: ["home-assistant/core"],
    flow: defaultFlow,
    links,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...changed,
  });

const core = Schema.decodeUnknownSync(RepoSlug)("home-assistant/core");

const lyric = work("lyric", [
  Link.cases.Branch.make({ repo: core, branch: "lyric-zero" }),
]);

const zigbee = work(
  "zigbee",
  [Link.cases.PullRequest.make({ repo: core, number: 7 })],
  "msg_zigbee",
);

test("a coordinator's permission goes to the work its call names, and to none when that isn't certain", () => {
  const known = { open: [lyric, zigbee], claims: [], threads: [] };
  const repo = "home-assistant/core";

  expect(
    [
      // The branch decides, over the thread the turn was woken from
      { repo, branches: ["lyric-zero"], threads: ["msg_zigbee"] },
      { repo, numbers: [7] },
      { threads: ["msg_zigbee"] },
      // The repository alone says nothing
      { repo },
      // Nor do two pieces of work at once
      { repo, threads: ["msg_zigbee", "msg_lyric"] },
    ].map(
      (refs) =>
        chooseWork(refs, {
          ...known,
          threads: [{ id: "msg_lyric", work: lyric.id }],
        })?.title,
    ),
  ).toEqual(["lyric", "zigbee", "zigbee", undefined, undefined]);

  expect(
    chooseWork(
      { branches: ["shared"] },
      {
        ...known,
        claims: [lyric, zigbee].map((each) =>
          Schema.decodeUnknownSync(BranchClaim)({
            repo: "home-assistant/core",
            branch: "shared",
            work: each.id,
            since: "2026-12-01T00:00:00.000Z",
          }),
        ),
      },
    ),
  ).toBeUndefined();
});

test("the nearest thread is a linked work's, either way round, open before done and then the newest", async () => {
  const relates = (to: Work, relation: "related" | "blocks" | "split-from") =>
    Link.cases.Work.make({ work: to.id, relation });

  const none = work("none", []);
  const main = work("main", [relates(none, "related")]);

  const done = work("done", [relates(main, "blocks")], "msg_done", {
    state: "done",
    updatedAt: "2026-12-09T00:00:00.000Z",
  });

  const older = work("older", [relates(main, "split-from")], "msg_older");

  const newer = work("newer", [relates(main, "related")], "msg_newer", {
    updatedAt: "2026-12-02T00:00:00.000Z",
  });

  const unlinked = work("unlinked", [], "msg_unlinked");

  const nearest = (all: ReadonlyArray<Work>) =>
    Effect.runPromise(
      nearestWorkThread(main, all, () => Effect.succeed(undefined)),
    );

  expect([
    (await nearest([none, done, older, newer, unlinked]))?.title,
    (await nearest([none, done, older]))?.title,
    (await nearest([none, done]))?.title,
    await nearest([none, unlinked]),
  ]).toEqual(["newer", "older", "done", undefined]);
});
