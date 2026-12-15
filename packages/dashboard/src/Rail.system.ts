/**
 * The dashboard's side panel under Tear in headless Chromium, on the shared
 * harness in `system-harness.ts`:
 * - The Upkeep status block listing every row, Shepherd at 0 included, while
 *   another row has a count.
 * - A task's worker count leaving out its coordinator.
 * - The current session's details docked at the foot of the wide rail and
 *   following the session, with "Session details" out of the session menu,
 *   and back in the menu with no block on a narrow viewport; "All details"
 *   and the menu item both opening the full sheet, each showing the machine
 *   the session runs on, and a Check-in row, "Looks stuck" while it looked
 *   stuck, on the one session with a long turn's check-in.
 * - Opening a Plannotator Inbox thread from the rail's list, picking an
 *   answer choice, and keeping the unsent draft pick across live
 *   `InboxChange` SSE refreshes.
 * - The Inbox list showing only Stopped, Holding, Waiting and New, in that
 *   order, never Sent or Quiet.
 */
import { assert, choice, expect, type Choice } from "@anomaly/tear/mbt";
import {
  dashboardTest,
  desktopCheckIn,
  desktopSummary,
  hasDetailsItem,
  inboxRefreshChoices,
  inboxSectionsShown,
  isSsePath,
  statusRowLabels,
  type Action,
} from "./system-harness.ts";

export default dashboardTest({
  id: "dashboard-rail",
  maxSteps: 50,
  choices(w, snap) {
    const out: Array<Choice<Action>> = [...inboxRefreshChoices(w, snap)];

    if (snap.detailsSheetOpen) {
      out.push(choice<Action>({ ui: { kind: "closeSheet" } }));
    } else if (snap.inboxSheetOpen) {
      if (w.state.pickedInboxChoice === null)
        out.push(
          choice<Action>(
            { ui: { kind: "pickInboxChoice", label: "Local" } },
            3,
          ),
        );

      out.push(choice<Action>({ ui: { kind: "closeSheet" } }));
    } else if (snap.switcherOpen) {
      out.push(
        choice<Action>(
          { ui: { kind: "pickSession", session: "ses_coord" } },
          2,
        ),
        choice<Action>(
          { ui: { kind: "pickSession", session: "ses_worker" } },
          2,
        ),
        choice<Action>(
          { ui: { kind: "pickSession", session: "ses_desktop" } },
          3,
        ),
      );
    } else if (snap.composerVisible) {
      if (snap.inboxThreadLinkVisible)
        out.push(choice<Action>({ ui: { kind: "openInboxThread" } }, 2));

      if (snap.railSessionTitle !== null)
        out.push(choice<Action>({ ui: { kind: "openAllDetails" } }, 2));

      if (hasDetailsItem(snap))
        out.push(choice<Action>({ ui: { kind: "pickMenuDetails" } }, 2));

      out.push(
        choice<Action>({ ui: { kind: "resize", narrow: !w.state.narrow } }, 2),
        choice<Action>({ ui: { kind: "openSwitcher" } }, 2),
      );
    }

    return out;
  },
  check(w, snap) {
    // The status block always lists every row in its fixed order, so
    // Shepherd stays visible at 0 while the waiting proposal has a count
    const proposalsRow = snap.statusRows.find(
      (row) => row.label === "Proposals",
    );

    if (proposalsRow !== undefined && proposalsRow.text !== "Proposals 0") {
      expect(
        snap.statusRows.map((row) => row.label),
        "rail-status-shows-every-row",
      ).toEqual(statusRowLabels);
      // Until Shepherd's own read answers, its count is a chip skeleton
      expect(
        snap.statusRows.find((row) => row.label === "Shepherd")?.text,
        "rail-status-shepherd-at-zero",
      ).toEqual(w.state.shepherdAnswered ? "Shepherd 0" : "Shepherd");
    }

    // The coordinator's own link on a task (worker_start adds it) makes it
    // the task's coordinator, so the rail counts only the running worker
    if (snap.taskWorkerPill !== null)
      expect(snap.taskWorkerPill, "rail-counts-only-workers").toEqual(
        "1 worker",
      );

    // Session details live in one place: docked in the wide rail for the
    // session open in the chat (the 800px-tall viewport has room), with no
    // "Session details" menu item; on a narrow viewport there's no block and
    // the menu item is back
    if (snap.composerVisible && snap.menuItems.length > 0) {
      expect(
        snap.railSessionTitle,
        w.state.narrow
          ? "no-session-block-when-narrow"
          : "session-block-follows-current-session",
      ).toEqual(w.state.narrow ? null : snap.headerTitle);
      expect(
        hasDetailsItem(snap),
        "session-details-menu-item-only-without-block",
      ).toEqual(snap.railSessionTitle === null);
    }

    // Where a session runs shows beside its directory, as the machine's name
    // capitalised ("Station" or "Desktop"), in the rail block and the sheet
    const expectedMachine =
      w.state.activeSession === "ses_desktop" ? "Desktop" : "Station";

    if (snap.railSessionTitle !== null)
      expect(snap.railMachine, "rail-shows-session-machine").toEqual(
        expectedMachine,
      );

    if (snap.detailsSheetOpen)
      expect(snap.detailsMachine, "sheet-shows-session-machine").toEqual(
        expectedMachine,
      );

    // A long turn's check-in shows on its own session in the rail block and
    // the sheet, with "Looks stuck" when it looked stuck, and never on
    // sessions without one. It comes from the merged sessions list, so it's
    // only required once every read has answered
    const settled = !w.calls.some(
      (call) =>
        !isSsePath(new URL(call.path, "http://api.tear.localhost").pathname),
    );

    const checkInShows = (text: string | null) =>
      text !== null &&
      text.includes(desktopCheckIn.status) &&
      text.includes("Looks stuck");

    for (const [where, title, text] of [
      ["rail", snap.railSessionTitle, snap.railCheckIn],
      [
        "sheet",
        snap.detailsSheetOpen ? snap.detailsSheetHeading : null,
        snap.detailsCheckIn,
      ],
    ] as const) {
      if (title !== desktopSummary.title)
        expect(text, `${where}-no-check-in-without-one`).toEqual(null);
      else if (settled)
        assert(
          checkInShows(text),
          `${where}-shows-session-check-in`,
          `${where} check-in reads ${text}`,
        );
    }

    // "All details" and the menu item open the full sheet for that session
    if (w.state.detailsOpened) {
      expect(snap.detailsSheetOpen, "details-sheet-opens").toEqual(true);
      expect(snap.detailsSheetHeading, "details-sheet-for-session").toEqual(
        snap.headerTitle,
      );
    }

    // An unsent Inbox draft pick survives live InboxChange SSE refreshes
    if (snap.inboxSheetOpen && w.state.pickedInboxChoice !== null) {
      expect(
        snap.inboxCheckedChoice,
        "draft-pick-preserved-across-refresh",
      ).toEqual(w.state.pickedInboxChoice);
    }

    // The Inbox list shows Stopped, Holding, Waiting and New, in that order,
    // and never Sent or a Quiet thread whose last word is an agent's,
    // whatever order the list came in
    if (snap.inboxSections.length > 0) {
      expect(snap.inboxSections, "inbox-sections-need-you-in-order").toEqual(
        inboxSectionsShown.map(([id, subject]) => ({
          id,
          subjects: [subject],
        })),
      );
    }
  },
});
