import { expect, test } from "bun:test";
import { RepoSlug } from "@upkeep/api/ids";
import { BranchClaim, defaultFlow, Link, Work } from "@upkeep/api/work/Schema";
import { Schema } from "effect";
import { chooseWork } from "./place.ts";

const work = (
  id: string,
  links: ReadonlyArray<typeof Link.Type>,
  thread?: string,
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
