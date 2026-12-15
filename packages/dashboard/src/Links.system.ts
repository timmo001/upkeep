/**
 * The dashboard's links drawer under Tear in headless Chromium, on the shared
 * harness in `system-harness.ts`: links open as in-app tabs, deduplicated and
 * closable, and a link to an Inbox thread shows Upkeep's own thread view
 * rather than the framing notice.
 */
import { choice, expect, type Choice } from "@anomaly/tear/mbt";
import {
  dashboardTest,
  inboxLinkLabel,
  type Action,
} from "./system-harness.ts";

export default dashboardTest({
  id: "dashboard-links",
  maxSteps: 45,
  choices(w, snap) {
    const out: Array<Choice<Action>> = [];

    if (snap.linkTabs.length > 0) {
      if (!w.state.openLinks.includes("timmo001/upkeep#10"))
        out.push(
          choice<Action>({ ui: { kind: "openLink", id: "link-pr" } }, 2),
        );

      if (!w.state.openLinks.includes(inboxLinkLabel))
        out.push(
          choice<Action>({ ui: { kind: "openLink", id: "link-inbox" } }, 2),
        );

      for (const tab of snap.linkTabs)
        out.push(
          choice<Action>({ ui: { kind: "closeLinkTab", label: tab } }, 2),
        );
    } else if (snap.composerVisible) {
      out.push(
        choice<Action>({ ui: { kind: "openLink", id: "link-issue" } }, 2),
        choice<Action>({ ui: { kind: "openLink", id: "link-inbox" } }, 2),
      );
    }

    return out;
  },
  check(w, snap) {
    // In-app link tabs match opened minus closed, with no duplicates
    if (snap.linkTabs.length > 0) {
      expect(snap.linkTabs.length, "unique-link-tabs").toEqual(
        new Set(snap.linkTabs).size,
      );
      expect(snap.linkTabs, "link-tabs-match-state").toEqual(w.state.openLinks);

      // A link to an Inbox thread shows Upkeep's own thread view, from
      // whichever machine's Inbox the link names, never the framing notice
      if (w.state.openLinks.includes(inboxLinkLabel)) {
        const text = snap.linkThreadText ?? "";

        expect(
          /Loading thread|Where should the losing edit go/.test(text),
          "inbox-link-shows-thread",
        ).toEqual(true);
      }
    }
  },
});
