/**
 * The dashboard's links drawer under Tear in headless Chromium, on the shared
 * harness in `system-harness.ts`: links open as in-app tabs, deduplicated and
 * closable, and a link to an Inbox thread shows Upkeep's own thread view
 * rather than the framing notice, whichever machine's Inbox it names. A thread
 * the connected Inbox doesn't list says so, and with no Inbox connected the
 * tab says that instead. `LinksUnpaired.system.ts` runs the unpaired case.
 */
import { choice, expect, type Choice } from "@anomaly/tear/mbt";
import {
  dashboardTest,
  inboxLinkLabel,
  missingLinkLabel,
  type Action,
} from "./system-harness.ts";

export const linksSuite = (unpaired: boolean) =>
  dashboardTest({
    id: unpaired ? "dashboard-links-unpaired" : "dashboard-links",
    maxSteps: 45,
    unpaired,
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

        if (!w.state.openLinks.includes(missingLinkLabel))
          out.push(
            choice<Action>(
              { ui: { kind: "openLink", id: "link-inbox-missing" } },
              2,
            ),
          );

        for (const tab of snap.linkTabs)
          out.push(
            choice<Action>({ ui: { kind: "closeLinkTab", label: tab } }, 2),
          );
      } else if (snap.composerVisible) {
        out.push(
          choice<Action>({ ui: { kind: "openLink", id: "link-issue" } }, 2),
          choice<Action>({ ui: { kind: "openLink", id: "link-inbox" } }, 2),
          choice<Action>(
            { ui: { kind: "openLink", id: "link-inbox-missing" } },
            2,
          ),
        );

        if (w.state.activeSession !== "ses_desktop") {
          out.push(
            choice<Action>(
              {
                ui: {
                  kind: "deepLinkSession",
                  session: "ses_desktop",
                  machine: "desktop",
                },
              },
              2,
            ),
          );
        }

        if (w.state.activeSession !== "ses_worker") {
          out.push(
            choice<Action>(
              {
                ui: {
                  kind: "deepLinkSession",
                  session: "ses_worker",
                  machine: "station",
                },
              },
              2,
            ),
          );
        }
      }

      return out;
    },
    check(w, snap) {
      // In-app link tabs match opened minus closed, with no duplicates
      if (snap.linkTabs.length > 0) {
        expect(snap.linkTabs.length, "unique-link-tabs").toEqual(
          new Set(snap.linkTabs).size,
        );
        expect(snap.linkTabs, "link-tabs-match-state").toEqual(
          w.state.openLinks,
        );
      }

      // Every Inbox thread link shows Upkeep's own thread view, never the
      // framing notice: the thread when the Inbox has it (or while it loads),
      // "Thread not found" when it doesn't, and "No Plannotator Inbox
      // connected" when none is paired
      const threadLabels = w.state.openLinks.filter(
        (label) => label === inboxLinkLabel || label === missingLinkLabel,
      );

      expect(snap.linkThreadTexts.length, "inbox-link-thread-views").toEqual(
        threadLabels.length,
      );

      threadLabels.forEach((label, index) => {
        const text = snap.linkThreadTexts[index] ?? "";

        const shown = unpaired
          ? /No Plannotator Inbox connected/
          : label === missingLinkLabel
            ? /Loading thread|Thread not found/
            : /Loading thread|Where should the losing edit go/;

        expect(shown.test(text), `inbox-link-shows-${label}`).toEqual(true);
      });
    },
  });

export default linksSuite(false);
