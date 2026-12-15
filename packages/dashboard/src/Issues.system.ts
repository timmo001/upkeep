/**
 * The Issues panel's owner filter under Tear in headless Chromium, on the
 * shared harness in `system-harness.ts`: the panel opens on the viewer's own
 * repositories, another owner or every owner can be picked, the Repository
 * picker follows the filter, and the choice survives a reload. The stand-in
 * service answers the issues list from the `owner` the page sends, while the
 * expectations here are written from the model's own choice. A launch goes to
 * the chat that was selected, whichever session or machine that is.
 */
import { choice, expect, type Choice } from "@anomaly/tear/mbt";
import {
  dashboardTest,
  expectedIssueRepos,
  isSsePath,
  issuesOtherOwner,
  machineOfSession,
  type Action,
} from "./system-harness.ts";

export default dashboardTest({
  id: "dashboard-issues",
  maxSteps: 80,
  choices(w, snap) {
    const out: Array<Choice<Action>> = [];

    if (!snap.composerVisible) return out;

    if (w.state.issuesFresh)
      return [choice<Action>({ ui: { kind: "settleIssues" } })];

    if (w.state.askedLaunch !== null) return out;

    if (!w.state.issuesOpened) {
      // Which chat is selected before the panel opens is what a launch follows
      if (snap.switcherOpen)
        return (["ses_coord", "ses_worker", "ses_desktop"] as const).map(
          (session) => choice<Action>({ ui: { kind: "pickSession", session } }),
        );

      return [
        choice<Action>({ ui: { kind: "openIssues" } }, 3),
        choice<Action>({ ui: { kind: "toggleSessions" } }),
      ];
    }

    for (const value of ["", issuesOtherOwner, "*"])
      out.push(choice<Action>({ ui: { kind: "pickIssuesOwner", value } }, 3));

    if (snap.issuesRepos.length > 0)
      out.push(choice<Action>({ ui: { kind: "launchIssue" } }, 12));

    if (!w.state.switched)
      out.push(choice<Action>({ ui: { kind: "reloadPage" } }));

    return out;
  },
  check(w, snap) {
    const { askedLaunch, sentLaunch } = w.state;

    // A launch prompts the chat it was launched from, on that chat's machine
    if (askedLaunch !== null && sentLaunch !== null)
      expect(
        {
          session: sentLaunch.session ?? "ses_coord",
          machine: sentLaunch.machine ?? "station",
        },
        "launch-goes-to-the-selected-chat",
      ).toEqual({
        session: askedLaunch,
        machine: machineOfSession[askedLaunch],
      });

    const settled = w.calls.every((call) =>
      isSsePath(new URL(call.path, "http://api.tear.localhost").pathname),
    );

    if (
      !w.state.issuesOpened ||
      !snap.issuesListed ||
      !settled ||
      w.state.issuesFresh ||
      askedLaunch !== null
    )
      return;

    const repos = expectedIssueRepos(w.state.issuesOwner).toSorted();

    expect(snap.issuesOwner, "issues-owner-choice-kept").toEqual(
      w.state.issuesOwner,
    );
    expect(
      [...new Set(snap.issuesRepos)].toSorted(),
      "issues-follow-owner-filter",
    ).toEqual(repos);
    expect(
      snap.issuesRepoOptions.toSorted(),
      "repository-picker-follows-owner-filter",
    ).toEqual(repos);
  },
});
