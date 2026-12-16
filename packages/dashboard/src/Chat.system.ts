/**
 * The dashboard's chat transcript under Tear in headless Chromium, on the
 * shared harness in `system-harness.ts`:
 * - Streaming chat deltas and local part promotion without triggering full
 *   `GET /api/chat` reloads or dropping earlier turns.
 * - A running tool opening its group and row by default with a square
 *   spinner, staying open through its post-finish hold (default 30s) before
 *   easing closed, and manual toggles winning at any point.
 * - Autoscroll staying pinned to the bottom across streaming text, tool
 *   expand/collapse, resizes and session switches, detaching only on genuine
 *   upward user scroll, and never showing "Jump to latest" when at the bottom
 *   or when the transcript fits in the viewport.
 * - An open thought growing to its full height with no scroll of its own,
 *   and the working line keeping a gap above the message box.
 * - Send while working: a click steers at once, a right-click opens the
 *   Steer and Queue menu and the pick sets the delivery, with no Steer,
 *   Queue or Compact button in the composer and its controls never
 *   overlapping. Hold opens the same menu through Groundwork's context menu,
 *   which the clock standing still here can't time.
 * - Enter pressed twice before the first send is answered sending both
 *   messages, in order, each exactly as typed: never dropped, never joined.
 */
import { assert, choice, expect, type Choice } from "@anomaly/tear/mbt";
import {
  coordTurnChoices,
  dashboardTest,
  pathOf,
  quickPrefix,
  streamChoices,
  tool2RunningStep,
  toolInputGrownStep,
  toolRunningStep,
  type Action,
} from "./system-harness.ts";

/** `--gw-space-3` at the default density, the gap between the dock's rows. */
const statusGapPx = 12;

export default dashboardTest({
  id: "dashboard-chat",
  maxSteps: 130,
  choices(w, snap) {
    const out: Array<Choice<Action>> = [...streamChoices(w, snap)];

    // The Steer and Queue menu from Send, once asked for, is answered first
    if (snap.sendMenuItems.length > 0)
      return [
        ...out,
        choice<Action>({ ui: { kind: "pickSendMenu", pick: "steer" } }, 4),
        choice<Action>({ ui: { kind: "pickSendMenu", pick: "queue" } }, 4),
      ];

    if (snap.composerVisible && w.state.activeSession === "ses_coord") {
      out.push(...coordTurnChoices(w, snap));

      // While the coordinator works and every earlier send is answered, a
      // click sends at once and a right-click asks for the menu, never over
      // a draft restored after a reload
      if (
        w.state.coordChatWorking === true &&
        w.state.reloadPhase !== 1 &&
        w.state.chatSends.length === w.state.sendsExpected.length
      )
        out.push(
          choice<Action>({ ui: { kind: "sendWhileWorking", via: "click" } }, 2),
          choice<Action>(
            { ui: { kind: "sendWhileWorking", via: "contextmenu" } },
            3,
          ),
        );
    }

    // Enter twice before the first send is answered, once the last pair
    // has gone, a few times a run
    const quickSettled = w.state.quickSent.length === w.state.quickTyped.length;

    if (
      snap.composerVisible &&
      w.state.reloadPhase !== 1 &&
      quickSettled &&
      w.state.quickTyped.length < 6
    ) {
      const pair = w.state.quickTyped.length / 2 + 1;

      out.push(
        choice<Action>(
          {
            ui: {
              kind: "enterTwice",
              texts: [
                `${quickPrefix}${pair} first`,
                `${quickPrefix}${pair} second`,
              ],
            },
          },
          3,
        ),
      );
    }

    if (w.state.reloadPhase === 1) {
      out.push(choice<Action>({ ui: { kind: "sendRestored" } }, 5));
    } else if (snap.switcherOpen) {
      out.push(
        choice<Action>(
          { ui: { kind: "pickSession", session: "ses_coord" } },
          3,
        ),
        choice<Action>({ ui: { kind: "pickSession", session: "ses_worker" } }),
      );
    } else if (snap.composerVisible) {
      // Not while a quick pair is still going out, which a reload would cut off
      if (
        w.state.reloadPhase === 0 &&
        w.state.activeSession === "ses_coord" &&
        !w.state.narrow &&
        quickSettled
      )
        out.push(choice<Action>({ ui: { kind: "reloadWithAttachment" } }, 30));

      if (snap.toolGroupPresent)
        out.push(choice<Action>({ ui: { kind: "toggleToolGroup" } }, 2));

      if (snap.toolRowPresent)
        out.push(choice<Action>({ ui: { kind: "toggleToolRow" } }, 2));

      if (snap.thoughtToggle)
        out.push(choice<Action>({ ui: { kind: "toggleThought" } }, 3));

      if (
        snap.logScrollHeight > snap.logClientHeight + 80 &&
        !w.state.userScrolledUp
      )
        out.push(choice<Action>({ ui: { kind: "scrollUp" } }, 2));

      if (snap.jumpToLatestVisible)
        out.push(
          choice<Action>({ ui: { kind: "clickJumpToLatest" } }, 3),
          choice<Action>({ ui: { kind: "scrollToBottom" } }, 2),
        );

      out.push(
        choice<Action>({
          ui: { kind: "resize", to: w.state.narrow ? "wide" : "narrow" },
        }),
        choice<Action>({ ui: { kind: "toggleSessions" } }),
      );
    }

    return out;
  },
  check(w, snap) {
    // Steer and Queue live on Send's hold or right-click, never as a button,
    // and Compact is in the session's details, so the footer keeps to Attach,
    // the model, Stop and Send without crowding
    for (const label of snap.composerToolbar)
      assert(
        !["Steer", "Queue", "Compact", "Compact session"].includes(label),
        "no-steer-queue-or-compact-in-composer",
        `the composer toolbar has ${label}`,
      );

    expect(snap.composerOverlap, "composer-controls-never-overlap").toEqual(
      false,
    );

    // A click sends at once, and only a right-click opens the menu
    if (snap.sendMenuItems.length > 0) {
      assert(
        w.state.sendMenuAsked,
        "send-menu-opens-only-when-asked",
        "the Steer and Queue menu opened without a right-click",
      );
      expect(snap.sendMenuItems, "send-menu-offers-steer-and-queue").toEqual([
        "steer",
        "queue",
      ]);
    }

    // Enter pressed twice before the first send is answered sends both, in
    // order, each exactly as typed: the second waits for the first, is never
    // dropped and never joins the next text
    expect(
      w.state.quickSent,
      "quick-enters-send-each-in-order-never-joined",
    ).toEqual(w.state.quickTyped.slice(0, w.state.quickSent.length));

    if (!w.calls.some((call) => pathOf(call) === "/api/chat/messages"))
      expect(w.state.quickSent, "quick-enters-all-sent-once-answered").toEqual(
        w.state.quickTyped,
      );

    // Each message carries the delivery that was picked, or Steer by click
    expect(w.state.chatSends, "send-delivery-matches-pick").toEqual(
      w.state.sendsExpected.slice(0, w.state.chatSends.length),
    );

    // The New session and Move popovers' controls keep their options while
    // the chat draws again, as a new array redraws and re-measures them each
    // time, which froze the page while a long run streamed
    expect(
      snap.popoverOptionsKept,
      "popover-options-kept-across-draws",
    ).toEqual(true);

    // Streaming deltas, part end and turn end never trigger a full GET /api/chat reload
    if (w.state.chatGetCountAtStreamStart !== null) {
      expect(w.state.chatGetCount, "no-full-chat-reload-on-deltas").toEqual(
        w.state.chatGetCountAtStreamStart,
      );
    }

    // Promoted streamed assistant text stays in the transcript without losing earlier messages
    if (
      w.state.streamPromoted &&
      w.state.activeSession === "ses_coord" &&
      snap.composerVisible
    ) {
      const joined = snap.assistantTexts.join("\n");

      assert(
        joined.includes("Coordinator ready"),
        "earlier-turn-preserved",
        `lost earlier turn after promotion: ${JSON.stringify(snap.assistantTexts)}`,
      );
      assert(
        joined.includes("Streamed reply"),
        "streamed-text-promoted",
        `promoted text missing from transcript: ${JSON.stringify(snap.assistantTexts)}`,
      );
    }

    // A running tool opens its group and row with a square spinner, stays open
    // through its 30s hold after completing (so it doesn't snap shut), and
    // manual toggles always win
    const toolStarted = w.state.streamStep >= toolRunningStep;

    const firstRowRunning =
      w.state.streamStep === toolRunningStep ||
      w.state.streamStep === toolInputGrownStep;

    const groupActive =
      firstRowRunning || w.state.streamStep === tool2RunningStep;

    if (
      toolStarted &&
      w.state.activeSession === "ses_coord" &&
      !w.state.toolPinsStale &&
      snap.toolGroupPresent &&
      snap.composerVisible
    ) {
      if (groupActive && snap.toolSpinner !== null) {
        assert(
          snap.toolSpinner.width > 0 &&
            Math.abs(snap.toolSpinner.width - snap.toolSpinner.height) < 0.5,
          "running-tool-spinner-square",
          `spinner is ${snap.toolSpinner.width}x${snap.toolSpinner.height}`,
        );
      }

      expect(
        snap.toolGroupOpen,
        "tool-group-stays-open-while-running-and-held-unless-pinned",
      ).toEqual(w.state.groupPin ?? true);

      if (snap.toolGroupOpen) {
        expect(
          snap.toolRowOpen,
          "tool-row-stays-open-while-running-and-held-unless-pinned",
        ).toEqual(w.state.rowPin ?? true);

        if (w.state.streamStep < tool2RunningStep) {
          expect(snap.toolDetailVisible, "tool-detail-matches-row").toEqual(
            snap.toolRowOpen,
          );
        }
      }
    }

    // Autoscroll:
    // - Never show "Jump to latest" when at the bottom (or when content fits)
    // - While pinned (user has not scrolled up), streaming and tool
    //   expand/collapse keep the transcript pinned at the bottom with
    //   "Jump to latest" hidden
    // - Genuine upward scroll detaches and shows "Jump to latest"
    if (snap.composerVisible && snap.logClientHeight > 0) {
      const distanceFromBottom = Math.max(
        0,
        snap.logScrollHeight - snap.logScrollTop - snap.logClientHeight,
      );

      const isOverflowing = snap.logScrollHeight > snap.logClientHeight + 1;
      const atBottom = distanceFromBottom <= 32;

      if (atBottom) {
        expect(snap.jumpToLatestVisible, "jump-hidden-at-bottom").toEqual(
          false,
        );
      }

      if (!w.state.userScrolledUp) {
        assert(
          atBottom,
          "pinned-stays-at-bottom",
          `expected pinned at bottom, got distance=${distanceFromBottom} (top=${snap.logScrollTop}, height=${snap.logScrollHeight}, client=${snap.logClientHeight}, streamStep=${w.state.streamStep})`,
        );
        expect(snap.jumpToLatestVisible, "jump-hidden-while-pinned").toEqual(
          false,
        );
      } else if (isOverflowing && !atBottom) {
        expect(snap.jumpToLatestVisible, "jump-shown-when-scrolled-up").toEqual(
          true,
        );
      }
    }

    // An open thought grows to its full height with no scroll of its own
    for (const thought of snap.openThoughts) {
      assert(
        thought.scrollHeight <= thought.clientHeight + 1,
        "open-thought-has-no-inner-scroll",
        `an open thought scrolls inside itself: scrollHeight ${thought.scrollHeight}, clientHeight ${thought.clientHeight}`,
      );
    }

    // The working line keeps the same gap above the message box as the rows
    // above it, not sitting on the box's edge
    if (snap.statusGap !== null) {
      assert(
        snap.statusGap >= statusGapPx - 0.5,
        "working-line-gap",
        `the working line is ${snap.statusGap}px above the message box, wanted ${statusGapPx}px`,
      );
    }
  },
});
