/**
 * The dashboard's sessions across machines under Tear in headless Chromium,
 * on the shared harness in `system-harness.ts`: the Sessions & subagents
 * panel docking beside the chat while the window has room for it beside the
 * docked side panel, opening over the chat otherwise (only one panel at a
 * time) and closing on Esc or a pick, each panel's hidden state kept across a
 * reload; the tree nesting workers under their coordinator, a worker on
 * another machine as well as one on the coordinator's own, labelling each
 * session by its machine and showing offline machines, a long turn's
 * check-in as its session's second line with a warning chip while it looks
 * stuck, switching sessions (whose loading skeletons the shared checks
 * cover), and a message sent in another machine's session going to that
 * machine. Move: "Move to another machine" offering every other machine (one
 * that's off waiting for it) and asking for the one picked, a session
 * already moving greyed out with its waiting move and Cancel shown, and "Move
 * all" offered only for machines that are on, to Station.
 */
import { assert, choice, expect, type Choice } from "@anomaly/tear/mbt";
import {
  dashboardTest,
  desktopCheckIn,
  hasNestedChild,
  machineOfSession,
  moveTargets,
  resizeChoices,
  sessionsRoom,
  waitingMove,
  type Action,
} from "./system-harness.ts";

export default dashboardTest({
  id: "dashboard-sessions",
  // The page's boot takes most of 40 steps answering its requests
  maxSteps: 110,
  choices(w, snap) {
    const out: Array<Choice<Action>> = [];

    const picks = [
      choice<Action>({ ui: { kind: "pickSession", session: "ses_coord" } }, 2),
      choice<Action>({ ui: { kind: "pickSession", session: "ses_worker" } }, 2),
      choice<Action>(
        { ui: { kind: "pickSession", session: "ses_desktop" } },
        3,
      ),
    ];

    const moveAll =
      w.state.askedMoveAll === null &&
      snap.moveAllButtons.includes("Move Desktop's to Station")
        ? [choice<Action>({ ui: { kind: "moveAll" } }, 3)]
        : [];

    if (snap.movePopoverOpen) {
      const here = machineOfSession[w.state.activeSession];

      out.push(
        ...moveTargets
          .filter((to) => to !== here)
          .map((to) => choice<Action>({ ui: { kind: "pickMoveTarget", to } })),
      );
    } else if (snap.switcherOpen) {
      out.push(
        ...moveAll,
        ...picks,
        choice<Action>({ ui: { kind: "closeSheet" } }),
      );
    } else if (snap.railDrawerOpen) {
      out.push(choice<Action>({ ui: { kind: "closeSheet" } }));
    } else if (snap.composerVisible) {
      if (snap.sessionsDocked) out.push(...moveAll, ...picks);

      if (
        w.state.activeSession === "ses_desktop" &&
        w.state.desktopMessageMachine === null
      )
        out.push(choice<Action>({ ui: { kind: "sendDesktopMessage" } }, 4));

      if (snap.moveItemDisabled === false && w.state.askedMove === null)
        out.push(choice<Action>({ ui: { kind: "openMove" } }, 2));

      if (snap.moveCancelVisible && w.state.askedCancel === null)
        out.push(choice<Action>({ ui: { kind: "cancelMove" } }, 4));

      out.push(
        choice<Action>({ ui: { kind: "toggleSessions" } }, 3),
        choice<Action>({ ui: { kind: "toggleRail" } }, 2),
        ...resizeChoices(w, 2),
      );

      // The browser keeps which panels were hidden across a reload
      if (!w.state.switched)
        out.push(choice<Action>({ ui: { kind: "reloadPage" } }));
    }

    return out;
  },
  check(w, snap) {
    // Sessions & subagents docks beside the chat while the window has room
    // for it beside whatever else is docked, unless it was hidden there, and
    // otherwise opens over the chat only when asked, closing on Esc or a pick
    if (snap.composerVisible) {
      expect(
        { docked: snap.sessionsDocked, over: snap.switcherOpen },
        "sessions-panel-placed-by-room",
      ).toEqual({
        docked: sessionsRoom(w.state) && !w.state.sessionsHidden,
        over: w.state.sessionsOverlay,
      });

      // Over the chat, only one panel is open at a time
      assert(
        !(snap.switcherOpen && snap.railDrawerOpen),
        "one-panel-over-the-chat",
        "Sessions & subagents and the side panel are both open over the chat",
      );
    }

    // The Sessions & subagents tree nests worker under coordinator, labels
    // sessions from multiple machines, and shows offline machines, once
    // every machine's sessions have come
    if (
      (snap.switcherOpen || snap.sessionsDocked) &&
      !snap.sessionsLoading &&
      snap.sessionTree.some(
        (node) =>
          node.value.startsWith("desktop\0") ||
          node.value.startsWith("offline:"),
      )
    ) {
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

    const here = machineOfSession[w.state.activeSession];

    // Move offers every other machine with an OpenCode, and one that's off
    // says the move waits for it
    if (snap.movePopoverOpen) {
      expect(
        snap.moveTargets.map((target) => target.label),
        "move-offers-each-other-machine",
      ).toEqual(
        moveTargets
          .filter((to) => to !== here)
          .map((to) => `${to.slice(0, 1).toUpperCase()}${to.slice(1)}`),
      );

      for (const target of snap.moveTargets)
        if (target.label === "Laptop")
          assert(
            target.description.includes("waits"),
            "move-to-an-off-machine-waits",
            JSON.stringify(target),
          );
    }

    // A session that's moving can't move again, and shows the move waiting
    // with a way to cancel it; one that isn't shows nothing
    if (snap.composerVisible && snap.moveItemDisabled !== null) {
      if (w.state.activeSession === waitingMove.session) {
        expect(
          {
            disabled: snap.moveItemDisabled,
            waiting: snap.moveStrip?.includes("Waiting for Laptop") ?? false,
            cancel: snap.moveCancelVisible,
          },
          "waiting-move-shown-with-cancel",
        ).toEqual({ disabled: true, waiting: true, cancel: true });
      } else {
        expect(
          { disabled: snap.moveItemDisabled, strip: snap.moveStrip },
          "unmoved-session-can-move",
        ).toEqual({ disabled: false, strip: null });
      }
    }

    // What the dashboard asks for is what was picked
    const { sentMove, sentCancel, sentMoveAll } = w.state;

    if (sentMove !== null)
      expect(
        { asked: w.state.askedMove, sent: sentMove },
        "move-asks-for-the-picked-machine",
      ).toEqual({ asked: sentMove, sent: sentMove });

    if (sentCancel !== null)
      expect(
        { asked: w.state.askedCancel, sent: sentCancel },
        "cancel-names-the-waiting-move",
      ).toEqual({ asked: sentCancel, sent: sentCancel });

    // "Move all" is offered for each other machine that's on, to Station
    if (snap.switcherOpen || snap.sessionsDocked)
      for (const button of snap.moveAllButtons)
        expect(button, "move-all-only-from-machines-that-are-on").toEqual(
          "Move Desktop's to Station",
        );

    if (sentMoveAll !== null)
      expect(
        { asked: w.state.askedMoveAll, sent: sentMoveAll },
        "move-all-asks-for-that-machine",
      ).toEqual({ asked: sentMoveAll, sent: sentMoveAll });
  },
});
