/**
 * The dashboard's app bar and session header under Tear in headless
 * Chromium, on the shared harness in `system-harness.ts`:
 * - Capture opening from the app bar menu over the chat and over another
 *   page, filing one capture per submit, with no Capture button in the chat
 *   header.
 * - The app bar showing no version text, and its version button opening a
 *   drawer with the running version and Upkeep's commits, the running one
 *   marked and a newer one not live yet.
 * - The session header's context badge sitting clear of the model label.
 * - The session actions inline with no ⋮ on a 2000px window, and those that
 *   don't fit moving into ⋮ at 800px.
 * - At a phone's 390px, the app bar showing the page name in full, the
 *   session title readable, and no header or composer controls overlapping.
 */
import { assert, choice, expect, type Choice } from "@anomaly/tear/mbt";
import {
  dashboardTest,
  expectedPlaces,
  resizeChoices,
  runningVersion,
  type Action,
} from "./system-harness.ts";

export default dashboardTest({
  id: "dashboard-header",
  maxSteps: 50,
  choices(w, snap) {
    const out: Array<Choice<Action>> = [];

    if (snap.versionSheetOpen) {
      out.push(choice<Action>({ ui: { kind: "closeSheet" } }));
    } else if (snap.captureSheetOpen) {
      out.push(
        choice<Action>({ ui: { kind: "submitCapture" } }, 3),
        choice<Action>({ ui: { kind: "closeSheet" } }),
      );
    } else if (snap.composerVisible) {
      out.push(
        choice<Action>({ ui: { kind: "openCaptureFromMenu", from: "chat" } }),
      );

      // At the phone width the Jobs page stalls the browser host after Capture
      // opens there (on main too), so the phone checks stay on the chat
      if (!w.state.phone)
        out.push(
          choice<Action>({ ui: { kind: "openCaptureFromMenu", from: "jobs" } }),
        );

      if (snap.versionButton)
        out.push(choice<Action>({ ui: { kind: "openVersion" } }));

      out.push(...resizeChoices(w, 2));

      if (!w.state.phone)
        out.push(choice<Action>({ ui: { kind: "resize", to: "phone" } }, 2));
    } else if (snap.onJobsPage) {
      out.push(
        choice<Action>(
          { ui: { kind: "openCaptureFromMenu", from: "jobs" } },
          2,
        ),
        choice<Action>({ ui: { kind: "goChat" } }),
        choice<Action>({ ui: { kind: "openVersion" } }),
      );
    }

    return out;
  },
  check(w, snap) {
    // The Capture button left the chat header for the menu
    expect(
      snap.captureHeaderButton,
      "no-capture-button-in-chat-header",
    ).toEqual(false);

    // The sheet only opens from the menu, on any page, and files each capture once
    if (snap.captureSheetOpen) {
      assert(
        w.state.captureOpens > 0,
        "capture-opens-from-menu",
        "the Capture sheet opened without the menu item being picked",
      );
    }

    assert(
      w.state.captureRequests <= w.state.captureSubmits,
      "capture-filed-once-per-submit",
      `${w.state.captureRequests} captures filed for ${w.state.captureSubmits} submits`,
    );

    // The version is a button of its own, never text beside the brand
    assert(
      !snap.brandText.includes(runningVersion) &&
        !snap.brandText.includes("0.0.0"),
      "no-version-in-app-bar",
      `the brand reads ${snap.brandText}`,
    );

    // The button opens the drawer, which shows the running version and
    // places each commit against it: newer ones not live yet
    if (w.state.versionOpened) {
      expect(snap.versionSheetOpen, "version-button-opens-drawer").toEqual(
        true,
      );
      expect(snap.versionShown, "drawer-shows-running-version").toEqual(
        runningVersion,
      );
    }

    for (const row of snap.commitRows)
      expect(row.place, `commit-${row.sha.slice(0, 7)}-placed`).toEqual(
        expectedPlaces.get(row.sha) ?? "unknown commit",
      );

    // The session actions (menuItems: the header's buttons and ⋮'s items)
    // show inline while the header has room for them, with no ⋮, and on a
    // narrow window the ones that don't fit move into ⋮
    if (snap.composerVisible && snap.menuItems.length > 0) {
      if (w.state.huge)
        expect(
          { inline: snap.sessionActionsInline, more: snap.sessionMoreVisible },
          "wide-window-actions-inline-without-more",
        ).toEqual({ inline: snap.menuItems.length, more: false });
      else if (w.state.narrow)
        expect(
          {
            overflowed: snap.sessionActionsInline < snap.menuItems.length,
            more: snap.sessionMoreVisible,
          },
          "narrow-window-actions-overflow-into-more",
        ).toEqual({ overflowed: true, more: true });
    }

    // A phone upright keeps both headings readable: the page name in full,
    // the session title beyond a letter, and nothing overlapping
    if (w.state.phone && snap.composerVisible) {
      expect(snap.viewportWidth, "phone-viewport").toEqual(390);
      expect(
        { label: snap.commandLabel, clipped: snap.commandLabelClipped },
        "phone-page-name-shown-in-full",
      ).toEqual({ label: "Chat", clipped: false });
      // A long title may still end in an ellipsis, but never shrinks to a letter
      assert(
        snap.chatTitleWidth >= 96,
        "phone-session-title-readable",
        `the title "${snap.chatTitle}" is ${snap.chatTitleWidth}px wide, clipped: ${snap.chatTitleClipped}`,
      );
      expect(snap.chatBarOverlap, "phone-chat-header-no-overlap").toEqual(
        false,
      );
      expect(snap.composerOverlap, "phone-composer-no-overlap").toEqual(false);
    }

    if (snap.metaGap !== null) {
      expect(snap.metaGap >= 6, "context-badge-clear-of-model-label").toEqual(
        true,
      );
    }
  },
});
