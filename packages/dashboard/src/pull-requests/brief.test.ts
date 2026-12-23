/**
 * The message "Ask coordinator" sends goes in with the person's authority, so
 * nothing other people wrote may be in it but the title and label names.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { RepoSlug } from "@upkeep/api/ids";
import { defaultAsk, messageOf } from "./brief.ts";

const item = {
  kind: "pull",
  url: "https://github.com/owner/repo/pull/1",
  title: "Fix the thing",
  repo: RepoSlug.make("owner/repo"),
  author: "someone",
  section: "review",
  signals: [{ kind: "unresolved", detail: "1" }],
  labels: ["bug"],
} as const;

const detailSaying = (said: string) => ({
  head: "fix-it",
  base: "main",
  mergeable: "CONFLICTING",
  body: said,
  comments: [{ author: "someone", body: said, bot: false }],
  threads: [{ path: said, line: 1, hunk: said, comments: [{ body: said }] }],
  checks: [
    { name: "lint", state: "failed" as const, url: said, log: said },
    { name: "test", state: "passed" as const, url: said, log: said },
  ],
  closes: [{ url: said, title: said, state: said }],
});

propTest(
  "no description, comment, thread or log is ever in the message",
  property(gen.int(0, 1_000_000), (seed) => {
    const said = `planted-${seed}-words`;

    expect(messageOf(item, detailSaying(said), "")).not.toContain("planted-");
  }),
);

test("the message is what was asked, the item and where it stands", () => {
  expect(messageOf(item, detailSaying("planted"), "Is it ready?")).toBe(
    [
      "Is it ready?",
      "",
      "https://github.com/owner/repo/pull/1",
      "Fix the thing",
      "",
      "- Pull request on owner/repo by someone",
      "- Section: Needs your review",
      "- Signals: unresolved threads (1)",
      "- Labels: bug",
      "- Branch: fix-it into main, with conflicts",
      "- Failing checks: lint",
      "- Open review threads: 1",
    ].join("\n"),
  );
});

test("an issue with nothing typed asks the default and has no branch or checks", () => {
  const issue = { ...item, kind: "issue", signals: [], labels: [] } as const;
  const message = messageOf(issue, null, "");

  expect(message.startsWith(`${defaultAsk}\n`)).toBe(true);
  expect(message).toContain("- Issue on owner/repo by someone");
  expect(message).not.toContain("Branch");
  expect(message).not.toContain("review threads");
});
