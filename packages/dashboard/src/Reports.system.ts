/**
 * The report page's export buttons under Tear in headless Chromium, on the
 * shared harness in `system-harness.ts`:
 * - An entry on show has an Export HTML and an Export Markdown button, and
 *   no others.
 * - Pressing them again for the same entry in the same format doesn't ask the
 *   server again, since an entry never changes once saved.
 * - A failed export isn't reported on a working server.
 */
import { assert, choice, expect, type Choice } from "@anomaly/tear/mbt";
import { dashboardTest, type Action } from "./system-harness.ts";

export default dashboardTest({
  id: "dashboard-reports",
  maxSteps: 120,
  choices(_w, snap) {
    const out: Array<Choice<Action>> = [];

    if (snap.onReportPage) {
      out.push(
        choice<Action>({ ui: { kind: "exportReport", format: "html" } }, 3),
        choice<Action>({ ui: { kind: "exportReport", format: "markdown" } }, 3),
        choice<Action>({ ui: { kind: "goChat" } }),
      );
    } else {
      out.push(choice<Action>({ ui: { kind: "openReport" } }, 3));
    }

    return out;
  },
  check(w, snap) {
    if (snap.onReportPage) {
      expect(
        snap.reportExportButtons,
        "report-page-offers-both-exports",
      ).toEqual(["html", "markdown"]);
    }

    assert(
      w.state.reportExportRequests <= w.state.reportExported.length,
      "an-export-is-fetched-once-per-session",
      `${w.state.reportExportRequests} requests for ${w.state.reportExported.length} formats`,
    );

    expect(snap.reportExportFailed, "export-does-not-fail").toEqual(false);
  },
});
