/**
 * The dashboard's side panel under Tear in headless Chromium, on the shared
 * harness in `system-harness.ts`:
 * - The Upkeep status block listing every row, Shepherd at 0 included, while
 *   another row has a count.
 * - A task's worker count leaving out its coordinator.
 * - On a 2000px window the panel growing past its old fixed width, its
 *   sections and session stacking in one column while they fit its height
 *   (an upright 2400px window) and going into two, never more, only once one
 *   would overflow it (an 800px window), packed as masonry so no section sits
 *   further below the one above it in its column than the gap, and stacking
 *   them at 1280px.
 * - A resize handle on each docked panel's edge with the chat: the panel
 *   drawn as wide as its handle says, a drag moving it as far as the pointer
 *   went and an arrow key a step, each within its range so the chat keeps
 *   its reading width, the width kept on the device and a double click
 *   resetting it to its default, the side panel's one column of sections
 *   with room for two, which its column rule holds to at any width.
 * - The current session's details docked at the foot of the wide rail and
 *   following the session, with "Session details" out of the session menu,
 *   and back in the menu with no block on a narrow viewport; "All details"
 *   and the menu item both opening the full sheet, each showing the machine
 *   the session runs on, and a Check-in row, "Looks stuck" while it looked
 *   stuck, on the one session with a long turn's check-in. The block has no
 *   Path or Variant row, its Model line carrying the variant, and the sheet
 *   still shows the directory.
 * - Opening a Plannotator Inbox thread from the rail's list, picking an
 *   answer choice, and keeping the unsent draft pick across live changes to
 *   that Inbox on the server's changes stream.
 * - The Inbox list showing only Stopped, Holding, Waiting and New, in that
 *   order, never Sent or Quiet.
 * - A task card's summary showing whole while the card is hovered or holds
 *   the focus, clamped to two lines again once left and while the pointer
 *   only passes over it, with a summary that fits never changing height.
 * - A permission prompt in Needs you showing what it wants once, the command
 *   it runs, where it lands, how far it reaches with a chip for it and why,
 *   offering Allow once, Always (in its project) and Deny, sending the chosen
 *   decision and leaving once answered.
 */
import { assert, choice, expect, type Choice } from "@anomaly/tear/mbt";
import {
  chatReadableWidth,
  dashboardTest,
  desktopCheckIn,
  desktopSummary,
  fixedRailWidth,
  hasDetailsItem,
  inboxRefreshChoices,
  inboxSectionsShown,
  isSsePath,
  panelResized,
  railDefaultWidth,
  resizeChoices,
  sessionsDefaultWidth,
  statusRowLabels,
  waitingPrompt,
  type Action,
  type PanelResize,
} from "./system-harness.ts";

/** Each session the rail can show, by its title: its Model line and directory. */
const sessionByTitle = [
  { title: "Coordinator: auth", model: "Gemini 4 Neon", directory: "/repo" },
  { title: "Worker: fix auth", model: "Default", directory: "/repo/worktree" },
  {
    title: desktopSummary.title,
    model: "Opus 5.5 · xhigh",
    directory: "/home/dev/frontend",
  },
];

/** Each docked panel resize the suite takes, with its weight. */
const panelResizes: ReadonlyArray<readonly [PanelResize, number]> = [
  ["drag-wider", 2],
  ["drag-narrower", 2],
  ["drag-far", 1],
  ["wider", 1],
  ["narrower", 1],
  ["reset", 2],
];

/** A width kept between a least and a most, as the panels keep theirs. */
const within = (width: number, min: number, max: number) =>
  Math.min(max, Math.max(min, width));

export default dashboardTest({
  id: "dashboard-rail",
  maxSteps: 50,
  prompt: true,
  choices(w, snap) {
    const out: Array<Choice<Action>> = [...inboxRefreshChoices(w, snap)];

    if (snap.prompts.length > 0)
      out.push(
        choice<Action>({ ui: { kind: "answerPrompt", decision: "once" } }, 2),
        choice<Action>({ ui: { kind: "answerPrompt", decision: "always" } }),
        choice<Action>({ ui: { kind: "answerPrompt", decision: "reject" } }),
      );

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

      // The task cards sit in the wide rail; a narrow one keeps it in a drawer
      if (!w.state.narrow && snap.taskSummaries.length > 0)
        out.push(
          choice<Action>(
            { ui: { kind: "hoverTask", task: "long", by: "pointer" } },
            2,
          ),
          choice<Action>({
            ui: { kind: "hoverTask", task: "long", by: "focus" },
          }),
          choice<Action>({
            ui: { kind: "hoverTask", task: "short", by: "pointer" },
          }),
          choice<Action>({ ui: { kind: "passOverTask" } }),
          choice<Action>({ ui: { kind: "leaveTask" } }),
        );

      out.push(
        ...resizeChoices(w, 2),
        ...(w.state.tall
          ? []
          : [choice<Action>({ ui: { kind: "resize", to: "tall" } }, 6)]),
        choice<Action>({ ui: { kind: "toggleSessions" } }, 2),
        // Each docked panel's handle: dragged, stepped with the keyboard and
        // reset
        ...snap.panelHandles.flatMap(({ panel }) =>
          panelResizes.map(([how, weight]) =>
            choice<Action>(
              {
                ui: {
                  kind: "resizePanel",
                  panel: panel === "rail" ? "rail" : "sessions",
                  how,
                },
              },
              weight,
            ),
          ),
        ),
      );
    }

    return out;
  },
  check(w, snap) {
    // A permission prompt an agent waits on shows in Needs you with what it
    // wants once (not its action read back), the command it runs, where it
    // lands, how far it reaches with a chip for it, why, and Allow once,
    // Always (saying which project it's saved for) and Deny; it's gone once
    // an answer has been sent and the status read again
    const settledNow = !w.calls.some(
      (call) =>
        !isSsePath(new URL(call.path, "http://api.tear.localhost").pathname),
    );

    if (snap.prompts.length > 0)
      expect(snap.prompts, "needs-you-prompt-shows-detail-and-choices").toEqual(
        [
          {
            id: "per_1",
            buttons: ["Allow once", "Always, in worktree", "Deny"],
            title: "Fix auth wants gh.write repo_clone octo/demo",
            command: waitingPrompt.command,
            where: `Where: ${waitingPrompt.where}, on station`,
            exposure: waitingPrompt.exposure,
            reach: "local",
            chip: "Local",
            reason: `Why: ${waitingPrompt.reason}`,
          },
        ],
      );

    if (w.state.promptAnswers.length > 0 && settledNow)
      expect(snap.prompts, "answered-prompt-leaves-needs-you").toEqual([]);

    if (w.state.promptAnswers.length > 0)
      assert(
        ["once", "always", "reject"].includes(w.state.promptAnswers[0] ?? ""),
        "prompt-answer-is-an-opencode-decision",
        `sent ${w.state.promptAnswers[0]}`,
      );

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

    // On a big monitor the side panel grows past its old fixed width. Its
    // sections and session stack in one column while they fit its height,
    // and go into two, never more, only once one column would overflow it,
    // folding back only once one leaves railFoldRem (4rem) free; a panel too
    // narrow for two, at its least or resized there, always stacks them
    if (snap.composerVisible && snap.railColumns > 0) {
      assert(
        snap.railColumns <= 2,
        "rail-never-more-than-two-columns",
        `the rail has ${snap.railColumns} columns`,
      );

      if (snap.railWidth < railDefaultWidth + snap.railInset - 0.5)
        expect(snap.railColumns, "narrow-rail-stacks-its-sections").toEqual(1);
      else {
        if (w.state.huge && !w.state.panelSet.rail)
          expect(
            snap.railWidth > fixedRailWidth,
            "wide-window-rail-grows",
          ).toEqual(true);

        if (w.state.tall)
          expect(snap.railColumns, "tall-window-rail-one-column").toEqual(1);

        if (snap.railColumns === 1)
          assert(
            snap.railHeight <= snap.railRoom + 1,
            "wide-rail-one-column-only-while-it-fits",
            `one column is ${snap.railHeight}px in ${snap.railRoom}px`,
          );
        else {
          // One column as the panel works it out from two: each item's
          // height there, with a gap, a divider and a gap between each two
          const items = snap.railSectionHeights.length;

          const oneColumn =
            snap.railSectionHeights.reduce((sum, height) => sum + height, 0) +
            Math.max(0, items - 1) * (2 * snap.railGap + 1);

          // Each height is rounded, so allow a pixel each; the panel folds
          // back once one column leaves railFoldRem (4rem, 64px) free
          assert(
            oneColumn > snap.railRoom - 64 - items,
            "wide-rail-two-columns-only-on-overflow",
            `one column would be ${oneColumn}px in ${snap.railRoom}px`,
          );
        }
      }
    }

    // From two columns up the sections pack as masonry: each sits straight
    // under the one above it in its column, its sections being of different
    // heights, so nothing leaves more than the gap (--gw-space-4) and a pixel
    // of rounding above the next one
    if (
      snap.composerVisible &&
      snap.railColumns >= 2 &&
      new Set(snap.railSectionHeights).size > 1
    )
      expect(
        snap.railStackGaps.filter((gap) => gap > snap.railGap + 1),
        "wide-rail-packs-sections-as-masonry",
      ).toEqual([]);

    // Each docked panel is drawn as wide as its handle says, the chat keeping
    // its reading width beside them. A handle someone moved keeps its width
    // on the device, within what the window leaves; one never moved or reset
    // sits at its default: the side panel one column of sections with room
    // for two, Sessions & subagents its old 22rem, each within its range
    for (const handle of snap.panelHandles) {
      assert(
        Math.abs(handle.shown - handle.value) <= 1,
        "docked-panel-follows-its-handle",
        `${handle.panel} is ${handle.shown}px with its handle at ${handle.value}`,
      );
      expect(handle.fallback, `${handle.panel}-default-width`).toEqual(
        within(
          handle.panel === "rail"
            ? Math.ceil(railDefaultWidth + snap.railInset)
            : sessionsDefaultWidth,
          handle.min,
          handle.max,
        ),
      );

      if (w.state.panelSet[handle.panel === "rail" ? "rail" : "sessions"])
        assert(
          handle.stored !== null &&
            Math.abs(
              handle.value -
                within(Number(handle.stored), handle.min, handle.max),
            ) <= 1,
          "moved-panel-keeps-its-width",
          `${handle.panel} at ${handle.value}, kept as ${handle.stored}`,
        );
      else
        expect(
          { value: handle.value, stored: handle.stored },
          "unmoved-panel-at-its-default",
        ).toEqual({ value: handle.fallback, stored: null });
    }

    if (snap.panelHandles.length > 0)
      assert(
        snap.chatWidth >= chatReadableWidth - 1,
        "chat-keeps-its-reading-width-beside-docked-panels",
        `the chat is ${snap.chatWidth}px`,
      );

    // A drag moves a handle by as far as the pointer went, an arrow key a
    // step (16px), each within its range, and a double click resets it
    const resized = w.state.panelResize;
    const before = snap.panelBefore;

    const moved = snap.panelHandles.find(
      (handle) => handle.panel === resized?.panel,
    );

    if (
      resized !== null &&
      before !== null &&
      before.panel === resized.panel &&
      moved !== undefined
    )
      assert(
        Math.abs(
          moved.value - panelResized(resized.how, before, moved.fallback),
        ) <= 1,
        `panel-${resized.how}-resizes`,
        `${resized.panel} went from ${before.value} to ${moved.value}`,
      );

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

    // The rail block leaves the path to the full sheet and writes the
    // variant on the Model line after a dot: the desktop session's
    // "Opus 5.5 · xhigh", the coordinator's model alone, the worker's Default
    const shownSession = (title: string | null) =>
      sessionByTitle.find((each) => each.title === title);

    const railShown = shownSession(snap.railSessionTitle);

    if (railShown !== undefined && snap.railMetaRows.length > 0) {
      const labels = snap.railMetaRows.map((row) => row.label);

      expect(
        { path: labels.includes("Path"), variant: labels.includes("Variant") },
        "rail-block-has-no-path-or-variant-row",
      ).toEqual({ path: false, variant: false });
      expect(
        snap.railMetaRows.find((row) => row.label === "Model")?.text,
        "rail-model-line-shows-variant",
      ).toEqual(railShown.model);
    }

    // The full sheet still shows where the session runs
    const sheetShown = snap.detailsSheetOpen
      ? shownSession(snap.detailsSheetHeading)
      : undefined;

    if (sheetShown !== undefined && snap.detailsMetaRows.length > 0) {
      const directory = snap.detailsMetaRows.find(
        (row) => row.label === "Directory",
      )?.text;

      assert(
        directory?.includes(sheetShown.directory) === true,
        "sheet-keeps-session-path",
        `sheet directory reads ${directory}`,
      );
    }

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

    // A task card's summary shows whole while the card is hovered or holds
    // the focus, and clamps to two lines again once left; one that fits
    // never changes height
    const hovered = w.state.summaryHover;

    for (const summary of snap.taskSummaries) {
      const task = summary.title === "Fix login flow" ? "short" : "long";

      if (task === "short") {
        expect(
          summary.clientHeight,
          "short-task-summary-keeps-its-height",
        ).toEqual(summary.scrollHeight);
      }

      if (hovered === null) continue;

      expect(summary.open, "hover-action-opens-its-card").toEqual(
        hovered === task,
      );

      if (task === "long")
        expect(
          {
            whole: summary.clientHeight >= summary.scrollHeight,
            lineClamp: summary.lineClamp,
          },
          hovered === "long"
            ? "hovered-task-summary-shows-whole"
            : "left-task-summary-clamps-again",
        ).toEqual(
          hovered === "long"
            ? { whole: true, lineClamp: "none" }
            : { whole: false, lineClamp: "2" },
        );
    }

    // Passing over a card on the way somewhere else doesn't open it
    if (snap.passOverGrew !== null)
      expect(snap.passOverGrew, "passing-over-task-stays-clamped").toEqual(
        false,
      );

    // An unsent Inbox draft pick survives live changes to that Inbox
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
