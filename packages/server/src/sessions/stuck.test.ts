/**
 * When a session has stalled, as properties: a starting session is stalled
 * exactly when it has been starting for `startingStuckAfter`, a running one
 * exactly when its newest activity (or, with none read, when it was first
 * seen) is at least `runningStuckAfter` old, one waiting on a permission
 * exactly when it has waited `waitingStuckAfter`, and nothing else ever is;
 * and the activity of a message is never older than the message. A turn ends
 * `waiting` only on a short status about something the agent started, and
 * `report` for everything else it says, including the live cases that went
 * unseen when any waiting word in the last 300 characters counted.
 */
import { expect, test } from "bun:test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import { DateTime, Duration } from "effect";
import {
  activityOf,
  asksYou,
  backgroundFor,
  backgroundIn,
  endingOf,
  idleText,
  lastDoing,
  readsAsReport,
  runningStuckAfter,
  stallOf,
  startingStuckAfter,
  turnDue,
  turnDueWithin,
  waitingStuckAfter,
} from "./stuck.ts";

const minute = 60_000;
const start = Date.parse("2026-03-10T12:00:00Z");

const waits = gen.constantFrom(
  "permission: run ls",
  "question: which one?",
  undefined,
);

const state = gen.constantFrom(
  "starting",
  "running",
  "waiting",
  "idle",
  "compacting",
  "ended",
);

propTest(
  "a session is stalled exactly when it has been quiet or waiting long enough, and only a running or permission-waiting one",
  property(
    state,
    waits,
    gen.int({ min: 0, max: 90 }),
    gen.int({ min: 0, max: 90 }),
    gen.constantFrom(true, false),
    (given, wait, quiet, since, read) => {
      const now = start + 100 * minute;

      const stall = stallOf({
        state: given,
        until: wait ?? null,
        now,
        since: now - since * minute,
        activity: read ? now - quiet * minute : undefined,
      });

      const running =
        given === "running" &&
        (read ? quiet : since) * minute >= Duration.toMillis(runningStuckAfter);

      const starting =
        given === "starting" &&
        since * minute >= Duration.toMillis(startingStuckAfter);

      const waiting =
        given === "waiting" &&
        wait?.startsWith("permission") === true &&
        since * minute >= Duration.toMillis(waitingStuckAfter);

      expect(stall?.kind).toBe(
        running
          ? "running"
          : starting
            ? "starting"
            : waiting
              ? "waiting"
              : undefined,
      );
    },
  ),
);

propTest(
  "a message's activity is its newest time, never before the message, and what it was doing is always a line",
  property(
    gen.int({ min: 0, max: 1_000_000 }),
    gen.array(gen.int({ min: 0, max: 2_000_000 }), { maxLength: 4 }),
    (at, times) => {
      const message = {
        id: "m",
        role: "assistant" as const,
        text: "",
        parts: times.map((time) => ({
          type: "tool",
          name: "shell",
          state: { status: "running" },
          time: { created: start + time },
        })),
        at: DateTime.makeUnsafe(start + at),
      };

      expect(activityOf(message)).toBe(
        Math.max(start + at, ...times.map((time) => start + time)),
      );
      expect(lastDoing(message)).not.toContain("\n");
    },
  ),
);

const statuses = gen.constantFrom(
  "Waiting on background checks.",
  "Still running the suite, will check back.",
  "Standing by for CI.",
  "Pushing waits until the publish run finishes; waiting on it.",
);

const finished = gen.constantFrom(
  "All done: tests pass and it is pushed.",
  "Fixed, committed and pushed as abc123.",
  "Nothing to change.",
);

const outcomes = gen.constantFrom(
  "All done: tests pass and it is pushed.",
  "Fixed, committed and pushed as abc123.",
  "CI passed on the branch.",
);

const said = (text: string) => ({
  id: "m",
  role: "assistant" as const,
  text,
  parts: [],
  at: DateTime.makeUnsafe(start),
});

const toYou = gen.constantFrom(
  "Awaiting your reply.",
  "I'm waiting for your wake.",
  "Waiting on your go-ahead.",
  "Waiting for you.",
  "Please confirm.",
  "Let me know which one.",
  "Say if you want it rebased.",
);

propTest(
  "a short status that waits on something the agent started is waiting, and nothing else is: a result, a long message, a question or a wait on the coordinator makes it a report",
  property(statuses, outcomes, toYou, (waiting, done, you) => {
    expect(endingOf(said(waiting))).toBe("waiting");
    expect(endingOf(said(done))).toBe("report");
    expect(endingOf(said(`${done} ${waiting}`))).toBe("waiting");
    expect(endingOf(said(`${waiting} ${done}`))).toBe("report");
    expect(endingOf(said(`${waiting} ${you}`))).toBe("report");
    expect(endingOf(said(`${waiting} Which branch next?`))).toBe("report");
    expect(endingOf(said(`${waiting} ${"x".repeat(400)}`))).toBe("report");
    expect(endingOf(said(`${waiting}\n\n- one\n- two`))).toBe("report");
  }),
);

propTest(
  "a turn with no text, a person's last message or an unfinished tool call is stopped, even when its words say it is waiting",
  property(
    finished,
    statuses,
    gen.constantFrom("running", "pending"),
    (done, waiting, status) => {
      const unfinished = [{ type: "tool", name: "shell", state: { status } }];

      expect(endingOf(undefined)).toBe("stopped");
      expect(endingOf(said(""))).toBe("stopped");
      expect(endingOf({ ...said(done), role: "user" as const })).toBe(
        "stopped",
      );
      expect(endingOf({ ...said(done), parts: unfinished })).toBe("stopped");
      expect(endingOf({ ...said(waiting), parts: unfinished })).toBe("stopped");
    },
  ),
);

const asks = gen.constantFrom(
  "Which branch should I use?",
  "I need the token before I can go on.",
  "Need you to approve the deploy.",
  "Tell me which one you prefer.",
  "Please confirm the version.",
  "Let me know if that works.",
  "Say if you want it rebased.",
  "Awaiting your reply.",
  "Waiting on your approval.",
  "I'm waiting for your wake with the version.",
);

propTest(
  "a message asks the coordinator something wherever it says so in its own words, and not in code or a quote",
  property(finished, asks, (done, ask) => {
    expect(asksYou(done)).toBe(false);
    expect(asksYou(`${done} ${ask}`)).toBe(true);
    expect(asksYou(`${ask} ${"x".repeat(400)} ${done}`)).toBe(true);
    expect(asksYou(`${done}\n\`\`\`\n${ask}\n\`\`\`\n${done}`)).toBe(false);
    expect(asksYou(`${done}\n> ${ask}`)).toBe(false);
    expect(asksYou(`${done} See https://example.com/a?b=1 for it.`)).toBe(
      false,
    );
  }),
);

const rowSix = [
  "Both review findings are fixed in the worktree. They're uncommitted and unpushed, and will go out with the badge or popover change, whichever lands first.",
  "",
  "**1. Nearest-ancestor repository match** (`names.ts`)",
  "- It now walks from the session's folder upwards and takes the nearest folder that is one of three things:",
  "  - a repository's own path;",
  "  - Upkeep's worktree of one, `…/<owner-name>/upkeep-<id>`;",
  "  - a sibling `<repo-dir>-wt-<branch>` worktree.",
  "- A session in a subfolder of any of these now gets the repository.",
  "- The old longest-path-wins rule for nested repositories is kept, since the nearest ancestor is the longest path.",
  "- `names.test.ts` has a new case for subfolders and sibling worktrees. The old expectation that `/work/apps-wt-a` matches no repository is now `Apps`.",
  "",
  "**2. Failure caching and output cap** (`Repositories.ts`)",
  "- A good answer is kept for 15 minutes as before.",
  "- A failed run (no `dot`, a non-zero exit, a timeout, or more than 1 MiB of output) is kept for 1 minute. During that minute the last good list still shows, or none if there never was one.",
  "- Output past 1 MiB is read and dropped, so `dot` never blocks on a full pipe.",
  '- New test: fail first, then recover after about a minute, then fail again at 16 minutes and keep the last good list. The "no list" test now also covers output over the cap.',
  "",
  "**Checks:** the server `repositories` tests (7), the dashboard `sessions` tests (23) and lint (which includes the type check) pass in both packages. I haven't re-run the full `mise run check` or the browser suites on these two changes.",
  "",
  "I'm waiting for your wake with the Groundwork version, and for the stage 4 popover to land for the Repository row.",
].join("\n");

const rowSeven = [
  "CI passed on `65bea8ad`, which is on `main`. The CI run `50561998473` was all green: Build (check, test, build and smoke test), markdownlint, jsonlint, yamllint and actionlint.",
  "",
  "Still outstanding:",
  "- **Groundwork badge:** waiting on your wake with the Groundwork version that adds `badge`/`badgeTone`. I'll then bump `@timmo001/groundwork-ui`, draw the repository name as that badge, and remove the first-line label and its `pre-line` CSS.",
  "- **Repository row:** waiting on the stage 4 popover landing on origin/main, then I apply `about-repository-row.patch`.",
  "- **Worktree:** `/home/me/repos/upkeep-wt-reponames` stays until both are pushed; I'll remove it without `--force` then.",
].join("\n");

const questionThenTail = [
  "Which of the two repositories should I bump first?",
  "",
  "Worktree status:",
  ...Array.from(
    { length: 12 },
    (_, line) => `M packages/server/src/file${line}.ts`,
  ),
  "",
  "Waiting on the suite run.",
].join("\n");

const reports = [
  ["row 6, a finished report waiting on his wake", rowSix],
  ["row 7, a passed CI report with outstanding bullets", rowSeven],
  [
    "a report that mentions a build it didn't wait on",
    "The rail rebuild is pushed to origin/main at `f044571d`, and CI is green. The publish run I didn't wait on, and the build is live.",
  ],
  ["awaiting his reply", "Awaiting your reply."],
  [
    "a wait that closes with its result",
    "Waiting on the Settings suite. It passed and the build is pushed.",
  ],
  [
    "waiting for his wake",
    "I'm waiting for your wake with the Groundwork version.",
  ],
  ["waiting on his approval", "Waiting on your approval before I deploy."],
  ["waiting on his go-ahead", "Waiting on your go-ahead for the CI run."],
  [
    "asking him to confirm",
    "Please confirm the version before I run the build.",
  ],
  ["asking to be told", "Let me know when the suite is fixed."],
  ["offering a choice", "Say if you want the test run split in two."],
  ["a question ahead of a long closing block", questionThenTail],
  [
    "a running wait that asks which branch",
    "The suites are running. Which branch should I rebase onto?",
  ],
  [
    "a passed result with a swap running",
    "CI passed on 1234abcd, and the swap is running live now.",
  ],
] as const;

const quiet = [
  "Waiting on `mise run check` and the Chat suite.",
  "CI run 50566124123 is still running. I'll report when it finishes.",
  "Waiting on the suite run; it prints the group keys this time so I can see why a second group is drawn.",
  "Local work is in good shape. I'm waiting on the Chat browser suite before running the full check and rebasing.",
  "Header is still running; the completion notice will wake me.",
  "Waiting on the recorded check and dry run for the rebased commit.",
  "Waiting on CI and the publish run; I'll continue when they report.",
  "Both watches are still running (CI on e67602d5 and its publish). Station's upgrade to a build with my commit hasn't happened yet, so I'll check it after CI finishes.",
  "Lint is clean; waiting on the Tear run in the background.",
  "Chat Tear suite passed (5 runs, 60 steps) and turns.test.ts passed (7 tests). Waiting on the Settings Tear suite (mise run test:tear:dashboard Settings) before starting the dev server and browser review.",
  "The checks and suites are running in the background. I'll continue when they finish.",
  "Both are running: the wiki suite and the dev-store scenarios with corrected seed pages.",
  "The replay of the failing Review case is running in the background. I'll pick up when it reports.",
  "Both Tear models (the filing one and the server's Wiki one) are running. I'll carry on once they report.",
  "The wiki suite, the dev-store scenarios and `mise run check` are all running in the background.",
  "The swap is running; I'll check the live chats once it reports.",
  "Waiting for it to finish or time out.",
] as const;

for (const [what, text] of reports)
  test(`a turn that is ${what} is a report that wakes its coordinator`, () => {
    expect(endingOf(said(text))).toBe("report");
  });

for (const text of quiet)
  test(`"${text.slice(0, 50)}" stays a quiet wait`, () => {
    expect(endingOf(said(text))).toBe("waiting");
  });

const startedBy = (tool: "shell" | "subagent", id: string, at: number) => ({
  ...said("On it."),
  parts: [
    {
      type: "tool",
      name: tool,
      state: {
        status: "completed",
        metadata: {
          status: "running",
          [tool === "shell" ? "shellID" : "sessionID"]: id,
        },
      },
      time: { created: at },
    },
  ],
  at: DateTime.makeUnsafe(at),
});

const resultFrom = (
  tool: "shell" | "subagent",
  id: string,
  state: string,
  at: number,
) => ({
  ...said(""),
  role: "system" as const,
  text: `<background-result kind="${tool}" ${tool === "shell" ? "id" : "sessionID"}="${id}" state="${state}" command="run > log 2>&1">\ndone\n</background-result>`,
  at: DateTime.makeUnsafe(at),
});

propTest(
  "background work is out from the call that started it until a final result, or until it's too old to still be running",
  property(
    gen.constantFrom("shell" as const, "subagent" as const),
    gen.constantFrom("completed", "error"),
    (tool, state) => {
      const minute = 60_000;
      const now = start + minute;
      const call = startedBy(tool, "a", start);

      const ask = (messages: Parameters<typeof backgroundIn>[0]) =>
        backgroundIn(messages, new Set(), now);

      expect(ask([call])).toBe(true);
      expect(ask([resultFrom(tool, "a", state, now), call])).toBeUndefined();
      expect(ask([resultFrom(tool, "a", "running", now), call])).toBe(true);
      expect(ask([resultFrom(tool, "b", state, now), call])).toBe(true);
      // Started again under the same id, as a follow-up to a subagent is
      expect(ask([call, resultFrom(tool, "a", state, start), call])).toBe(true);
      expect(
        backgroundIn(
          [call],
          new Set(),
          start + Duration.toMillis(backgroundFor),
        ),
      ).toBe(false);

      // Across pages, newest first
      const ended = new Set<string>();
      backgroundIn([resultFrom(tool, "a", state, now)], ended, now);
      expect(backgroundIn([call], ended, now)).toBeUndefined();

      const result = resultFrom(tool, "a", state, start);

      expect(turnDue(result, now)).toBe(true);
      expect(turnDue(result, start + Duration.toMillis(turnDueWithin))).toBe(
        false,
      );
      expect(lastDoing(result)).toBe("reading a background result");
      expect(
        idleText({ title: "R", session: "s", last: result }),
      ).not.toContain("done");
    },
  ),
);

test("with background work out, a plain note about the wait isn't a report, and one laid out or long is", () => {
  const notes = [
    "The full test run is going. The report follows when it's done.",
    "Waiting on the demo, now giving batched coordinator wakes time to go out.",
    "I've created the detached worktree at `a1dab474` under `~/.cache/agent-scratch/upkeep-review-a1dab474`, read the full diff (`6e5fc3da..a1dab474`) and surrounding dashboard/server code, and started `mise run build` through `one-check.sh` in the background. Waiting for the build to finish before running the Settings browser suite and browser checks.",
  ];

  for (const note of notes) expect(readsAsReport(note)).toBe(false);

  for (const report of [
    "## Verdict\nSound.",
    "**Checks:** pass.",
    "Done.\n\n- one\n- two",
    "Done.\n\n| Commit | Subject |\n| --- | --- |",
    "Nothing to raise. ".repeat(40),
  ])
    expect(readsAsReport(report)).toBe(true);
});

test("a tool still running is named before one that finished beside it", () => {
  const part = (name: string, status: string) => ({
    type: "tool",
    name,
    state: { status },
  });

  const doing = (parts: Array<ReturnType<typeof part>>) =>
    lastDoing({
      id: "m",
      role: "assistant",
      text: "",
      parts,
      at: DateTime.makeUnsafe(start),
    });

  expect(
    doing([part("execute", "running"), part("shell", "completed")]),
  ).toBe("a execute call (running)");
  expect(doing([part("execute", "completed"), part("shell", "error")])).toBe(
    "a shell call (error)",
  );
});
