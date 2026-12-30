/**
 * What happens after a push-first change is pushed, and to a check that fails
 * before it, one scripted run each on the Tear model's stand-ins: real git on
 * a throwaway repository, a scripted builder and reviewer.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
/* oxlint-disable timmo-effect/prefer-platform-services -- the test counts a file's links on disk */
import { statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { Push } from "@upkeep/api/summary/Schema";
import { Schema } from "effect";
import { render } from "../../steps/summary/report.ts";
import { agentHost } from "./AgentRun.tear.ts";

type App = Awaited<ReturnType<typeof agentHost.open>>;

type Act = Parameters<typeof agentHost.act>[1];

const kept = ["PATH", "XDG_CACHE_HOME"].map(
  (name) => [name, process.env[name]] as const,
);

let app: App;

const ctx = { seed: 1n, services: {}, dataDir: tmpdir() };

beforeEach(async () => {
  app = await agentHost.open(ctx);
});

afterEach(async () => {
  await agentHost.close?.(app, ctx);

  for (const [name, value] of kept)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
});

const run = (act: Partial<Act>) =>
  agentHost.act(
    app,
    {
      op: "run",
      contract: "change",
      agent: "valid",
      reviewer: "points",
      rework: "fix",
      end: "works",
      repo: "acme/widgets",
      hold: false,
      outage: "none",
      ...act,
    },
    ctx,
  );

const fixes = (added: ReadonlyArray<string>) =>
  added.filter((subject) => subject === "Agent change").length;

test("a small fix is pushed on top, with nothing held and nobody woken", async () => {
  const reply = await run({});

  expect(reply.outcome).toEqual("done");
  expect(reply.outputs).toEqual(["Push", "Push"]);
  expect(new Set(reply.pushes).size).toEqual(2);
  expect(fixes(reply.added)).toEqual(2);
  expect([reply.reviewers, reply.heldOpened, reply.woken.length]).toEqual([
    1, 0, 0,
  ]);
}, 60_000);

test("an agent starts in a folder that shares no file with another", async () => {
  const outside = `${app.root}/outside`;

  writeFileSync(outside, "cached");
  // `mise trust` runs in the folder just before the agent starts
  writeFileSync(
    `${app.root}/bin/mise`,
    `#!/bin/sh
[ "$1" = trust ] || exit 0
echo linked >>"$(git rev-parse --git-path info/exclude)"
ln '${outside}' linked 2>/dev/null
exit 0
`,
  );

  // Held, so the folder is kept and its file is still there to count
  const reply = await run({ reviewer: "points-and-asks" });

  expect([reply.outcome, statSync(outside).nlink]).toEqual(["held", 1]);
}, 60_000);

test("with a question, the points are fixed and only the question is held", async () => {
  const reply = await run({ reviewer: "points-and-asks" });

  expect(reply.outcome).toEqual("held");
  expect(reply.outputs).toEqual(["Push", "Push", "Held"]);
  expect(reply.heldSummaries).toEqual(["Two options"]);
  expect(reply.woken).toEqual([]);
}, 60_000);

test("a large fix with points left gets no second fix, and wakes the coordinator", async () => {
  const reply = await run({ rework: "large" });

  expect(reply.outputs).toEqual(["Push", "Push"]);
  expect([reply.reviewers, reply.feedback, reply.heldOpened]).toEqual([
    2, 1, 0,
  ]);
  expect(reply.woken).toHaveLength(1);
  expect(reply.woken[0]).toContain("no second round of fixing");
}, 60_000);

for (const [name, act, why] of [
  ["fails its check", { checks: "breaks" }, "model check"],
  ["amends what was pushed", { rework: "amend" }, "rewrote"],
  ["disagrees", { rework: "refuse" }, "the list is never empty"],
  ["asks instead", { rework: "ask" }, "asked instead of fixing"],
] as const)
  test(`a fix that ${name} pushes nothing more, and wakes the coordinator`, async () => {
    const reply = await run(act);

    expect([reply.outcome, reply.heldOpened]).toEqual(["done", 0]);
    expect(reply.outputs).toEqual(["Push"]);
    expect(reply.woken).toHaveLength(1);
    expect(reply.woken[0]).toContain(why);
    expect(reply.woken[0]).toContain(reply.pushes[0] ?? "no push");
  }, 60_000);

test("with no coordinator session, what's left is held as a failure", async () => {
  const reply = await run({ rework: "amend", asleep: true });

  expect(reply.outputs).toEqual(["Push", "Held"]);
  expect(reply.heldSummaries[0]).toContain("review points still open");
  expect(reply.woken).toEqual([]);
}, 60_000);

test("a branch that moved takes the fix on its new tip", async () => {
  const reply = await run({ moves: "clean" });

  expect(reply.outputs).toEqual(["Push", "Push"]);
  expect(reply.added.slice(0, 2)).toEqual(["Agent change", "Someone else"]);
  expect(reply.woken).toEqual([]);
}, 60_000);

test("a fix that conflicts with the moved branch never overwrites it", async () => {
  const reply = await run({ moves: "conflict" });

  expect(reply.outputs).toEqual(["Push"]);
  expect(reply.added[0]).toEqual("Someone else");
  expect(reply.woken[0]).toContain("conflicts");
}, 60_000);

for (const restart of ["review", "fix"] as const)
  test(`a restart during the ${restart} pushes the change once and fixes it once`, async () => {
    const reply = await run({ restart });

    expect(reply.outcome).toEqual("done");
    expect(reply.outputs).toEqual(["Push", "Push"]);
    expect(fixes(reply.added)).toEqual(2);
    expect([reply.builders, reply.feedback, reply.woken.length]).toEqual([
      1, 1, 0,
    ]);
  }, 60_000);

test("a fix turn that asks, cut off by a restart, is still passed on with the push", async () => {
  const reply = await run({ restart: "fix", rework: "ask" });

  expect([reply.outcome, reply.heldOpened]).toEqual(["done", 0]);
  expect(reply.outputs).toEqual(["Push"]);
  expect(reply.woken[0]).toContain("asked instead of fixing");
}, 60_000);

test("a fix turn that fails after a restart wakes the coordinator, as without one", async () => {
  const reply = await run({ restart: "fix", rework: "broken" });

  expect([reply.outcome, reply.builders]).toEqual(["done", 1]);
  expect(reply.outputs).toEqual(["Push"]);
  expect(reply.woken).toHaveLength(1);
  expect(reply.woken[0]).toContain("didn't finish the fix");
}, 60_000);

test("with the fix pushed, a restart starts no new builder for one that's gone", async () => {
  const reply = await run({ restart: "second", rework: "large", gone: true });

  expect([reply.outcome, reply.builders]).toEqual(["done", 1]);
  expect(reply.outputs).toEqual(["Push", "Push"]);
  expect(reply.woken).toHaveLength(1);
  expect(reply.woken[0]).toContain("no second round of fixing");
}, 60_000);

const line = "The list now sorts by name";

test("a change people will notice is passed on once to be shown", async () => {
  const reply = await run({ noticeable: true, restart: "fix" });
  const [first, last] = reply.pushes;

  expect(reply.outcome).toEqual("done");
  expect(reply.woken).toHaveLength(1);

  for (const part of [line, "acme/widgets", first, last, "submit_guide"])
    expect(reply.woken[0]).toContain(part ?? "no commit");

  expect(reply.woken[0]).toContain("in a thread of its own");
  expect(reply.said).toEqual([]);
}, 60_000);

test("a change people will notice is marked in the Daily summary", async () => {
  const reply = await run({ noticeable: true, moves: "clean" });

  // The mark lands on the commits each push recorded, the moved one included
  expect(reply.recorded.map((row) => row.commit)).toEqual([...reply.pushes]);

  const { message } = render({
    day: "2026-12-30",
    publicUrl: "",
    changes: reply.recorded.map((row) => ({
      push: Schema.decodeUnknownSync(Push)({
        ...row,
        automation: "deps",
        at: "2026-12-30T01:00:00Z",
      }),
      commits: [],
    })),
  });

  for (const sha of reply.pushes)
    expect(message).toMatch(
      new RegExp(`changes how something looks or works.*${sha.slice(0, 7)}`),
    );
}, 60_000);

test("one with a thread already is shown there", async () => {
  const reply = await run({ noticeable: true, checks: "pass" });

  expect(reply.woken[0]).toContain(
    'in the thread "acme/widgets: security alerts"',
  );
}, 60_000);

test("with no session to wake, Upkeep says it itself", async () => {
  const reply = await run({
    noticeable: true,
    asleep: true,
    reviewer: "pass",
  });

  expect(reply.said).toHaveLength(1);
  expect(reply.said[0]).toContain(line);
  expect(reply.said[0]).toContain(reply.pushes[0] ?? "no commit");
}, 60_000);

test("a restart while a failed check is being fixed doesn't send it back again", async () => {
  const reply = await run({ checks: "fail", restart: "check" });

  expect(reply.outcome).toEqual("held");
  expect([reply.checkFeedback, reply.tipMoved]).toEqual([1, false]);
}, 60_000);

test("a check that hangs is stopped at its limit and counts as failed", async () => {
  const reply = await run({ checks: "hang" });

  expect(reply.outcome).toEqual("held");
  expect([reply.checkFeedback, reply.tipMoved]).toEqual([1, false]);
  expect(reply.heldSummaries[0]).toContain("didn't finish within 30 minutes");
}, 60_000);

test("Approve on a change held for a failed check runs the check that failed", async () => {
  const reply = await run({ checks: "fail", from: "settings" });

  expect(reply.outcome).toEqual("held");
  expect(reply.validateCmd).toEqual("settings check");
}, 60_000);

test("the settings' check is found however its repository is cased", async () => {
  const reply = await run({ checks: "fail", from: "settings-cased" });

  expect(reply.ran).toContain("settings check");
}, 60_000);

test("a builder that asks while fixing a failed check holds its question", async () => {
  const reply = await run({ checks: "fail", rework: "ask" });

  expect(reply.outputs).toEqual(["Held"]);
  expect(reply.heldSummaries).toEqual(["Two options"]);
  expect(reply.tipMoved).toEqual(false);
}, 60_000);

test("a builder that stops while fixing a failed check leaves the change held", async () => {
  const reply = await run({ checks: "fail", rework: "refuse" });

  expect(reply.outcome).toEqual("held");
  expect([reply.checkFeedback, reply.tipMoved, reply.failure]).toEqual([
    1,
    false,
    null,
  ]);
}, 60_000);
