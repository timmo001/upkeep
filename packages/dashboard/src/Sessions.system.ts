/**
 * The dashboard's sessions across machines under Tear in headless Chromium,
 * on the shared harness in `system-harness.ts`: the Sessions & subagents tree
 * nesting workers under their coordinator, a worker on another machine as
 * well as one on the coordinator's own, labelling each session by its
 * machine and showing offline machines, a long turn's check-in as its
 * session's second line with a warning chip while it looks stuck, switching
 * sessions (whose loading skeletons the shared checks cover), and a message
 * sent in another machine's session going to that machine.
 */
import { assert, choice, expect, type Choice } from "@anomaly/tear/mbt";
import {
  dashboardTest,
  desktopCheckIn,
  hasNestedChild,
  type Action,
} from "./system-harness.ts";

export default dashboardTest({
  id: "dashboard-sessions",
  maxSteps: 45,
  choices(w, snap) {
    const out: Array<Choice<Action>> = [];

    if (snap.switcherOpen) {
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
      if (
        w.state.activeSession === "ses_desktop" &&
        w.state.desktopMessageMachine === null
      )
        out.push(choice<Action>({ ui: { kind: "sendDesktopMessage" } }, 4));

      out.push(choice<Action>({ ui: { kind: "openSwitcher" } }, 2));
    }

    return out;
  },
  check(w, snap) {
    // The Sessions & subagents tree nests worker under coordinator, labels
    // sessions from multiple machines, and shows offline machines
    if (snap.switcherOpen && snap.sessionTree.length > 0) {
      assert(
        hasNestedChild(
          snap.sessionTree,
          "station\0ses_coord",
          "station\0ses_worker",
        ),
        "worker-nested-under-coordinator",
        `ses_worker not nested under ses_coord: ${JSON.stringify(snap.sessionTree)}`,
      );

      // A worker on another machine sits under its coordinator like a local one
      assert(
        hasNestedChild(
          snap.sessionTree,
          "station\0ses_coord",
          "desktop\0ses_desktop_worker",
        ),
        "remote-worker-nested-under-coordinator",
        `the desktop's ses_desktop_worker not nested under Station's ses_coord: ${JSON.stringify(snap.sessionTree)}`,
      );

      const stationNode = snap.sessionTree.find(
        (node) => node.value === "station\0ses_coord",
      );

      const desktopNode = snap.sessionTree.find(
        (node) => node.value === "desktop\0ses_desktop",
      );

      const offlineNode = snap.sessionTree.find(
        (node) => node.value === "offline:laptop",
      );

      assert(
        stationNode?.description?.includes("Station") === true,
        "station-session-labelled-by-machine",
        `Station session missing machine label: ${JSON.stringify(stationNode)}`,
      );

      if (desktopNode !== undefined) {
        assert(
          desktopNode.description?.includes("Desktop") === true,
          "desktop-session-labelled-by-machine",
          `Desktop session missing machine label: ${JSON.stringify(desktopNode)}`,
        );
        // Its long turn's check-in is its second line, with a warning chip
        // while it looks stuck
        assert(
          desktopNode.description?.includes(
            `Check-in: ${desktopCheckIn.status}`,
          ) === true,
          "session-row-shows-check-in",
          `Desktop session missing its check-in: ${JSON.stringify(desktopNode)}`,
        );
        expect(desktopNode.chipTone, "stuck-check-in-chip-warns").toEqual(
          "warning",
        );
      }

      assert(
        stationNode?.description?.includes("Check-in") !== true,
        "no-check-in-row-without-one",
        `Station session shows a check-in: ${JSON.stringify(stationNode)}`,
      );

      if (offlineNode !== undefined) {
        expect(offlineNode.group, "offline-machine-group").toEqual("Offline");
        expect(offlineNode.chip, "offline-machine-chip").toEqual("Offline");
        expect(offlineNode.disabled, "offline-machine-disabled").toEqual(true);
      }
    }

    // Sending a message in a Desktop session targets Desktop
    if (w.state.desktopMessageMachine !== null) {
      expect(
        w.state.desktopMessageMachine,
        "desktop-action-goes-to-desktop",
      ).toEqual("desktop");
    }
  },
});
