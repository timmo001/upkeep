/**
 * The Issues panel's owner filter under Tear in headless Chromium, on the
 * shared harness in `system-harness.ts`: the panel opens on the viewer's own
 * repositories, another owner or every owner can be picked, the Repository
 * picker follows the filter, and the choice survives a reload. The stand-in
 * service answers the issues list from the `owner` the page sends, while the
 * expectations here are written from the model's own choice.
 */
import { choice, expect, type Choice } from "@anomaly/tear/mbt";
import {
  dashboardTest,
  expectedIssueRepos,
  isSsePath,
  issuesOtherOwner,
  type Action,
} from "./system-harness.ts";

export default dashboardTest({
  id: "dashboard-issues",
  maxSteps: 40,
  choices(w, snap) {
    const out: Array<Choice<Action>> = [];

    if (!snap.composerVisible) return out;

    if (w.state.issuesFresh)
      return [choice<Action>({ ui: { kind: "settleIssues" } })];

    if (!w.state.issuesOpened)
      return [choice<Action>({ ui: { kind: "openIssues" } })];

    for (const value of ["", issuesOtherOwner, "*"])
      out.push(choice<Action>({ ui: { kind: "pickIssuesOwner", value } }, 3));

    out.push(choice<Action>({ ui: { kind: "reloadPage" } }));

    return out;
  },
  check(w, snap) {
    const settled = w.calls.every((call) =>
      isSsePath(new URL(call.path, "http://api.tear.localhost").pathname),
    );

    if (
      !w.state.issuesOpened ||
      !snap.issuesListed ||
      !settled ||
      w.state.issuesFresh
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
