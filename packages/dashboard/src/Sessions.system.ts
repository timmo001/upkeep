/**
 * The dashboard's sessions across machines under Tear in headless Chromium,
 * on the shared harness in `system-harness.ts`: the Sessions & subagents
 * panel docking beside the chat while the window has room for it beside the
 * docked side panel, opening over the chat otherwise (only one panel at a
 * time) and closing on Esc or a pick, each panel's hidden state kept across a
 * reload; the tree nesting workers under their coordinator, a worker on
 * another machine as well as one on the coordinator's own, labelling each
 * session by its machine and showing offline machines, its branches folding
 * one at a time or all at once from an icon in the panel's title row and
 * staying folded across a reload (a search shows matches in folded branches
 * without changing what's kept), the Repo choice naming each repository as
 * Upkeep tracks it with its slug, machines and session count and showing
 * only its sessions, a long turn's check-in as its session's second line
 * with a warning chip while it looks
 * stuck, switching sessions (whose loading skeletons the shared checks
 * cover), a message sent in another machine's session going to that
 * machine, and each row and the Session panel showing a session working
 * while it is: a row from the sessions list read again on the server's
 * `sessions` change, the open session's State from its chat's `Working`
 * events. Move: "Move to another machine" offering every other machine (one
 * that's off waiting for it) and asking for the one picked, a session
 * already moving greyed out with its waiting move and Cancel shown, and "Move
 * all" in the panel's ⋮ beside Collapse all, offered only for machines that
 * are on, to Station. Each session row's own menu, opened by a right-click
 * or its ⋮: Open, Rename, Bring to front, Move, Stop while it's running,
 * "Select all like this" and Archive last, Open picking it and Archive asking
 * for that session, with no foot under the tree. Select, from the panel's ⋮
 * or "Select all like this": its bar shows while it's on with how many are
 * ticked, a row clicked ticks rather than opens, each preset ticks what it
 * says among the rows that show and never a working session or the
 * coordinator with an open task, the Archive dialog lists what goes, Archive
 * asks for exactly those in one request, and Done or Esc leaves it without
 * closing the panel over the chat.
 */
import { assert, choice, expect, type Choice } from "@anomaly/tear/mbt";
import {
  coordTurnChoices,
  dashboardTest,
  desktopCheckIn,
  hasNestedChild,
  isSsePath,
  machineOfSession,
  moveTargets,
  pathOf,
  resizeChoices,
  sessionRepos,
  sessionsRoom,
  waitingMove,
  type Action,
  type SessionTreeNode,
} from "./system-harness.ts";

/** The values of the tree's options with children, which fold. */
const branchesOf = (
  nodes: ReadonlyArray<SessionTreeNode>,
): ReadonlyArray<string> =>
  nodes.flatMap((node) =>
    node.children !== undefined && node.children.length > 0
      ? [node.value, ...branchesOf(node.children)]
      : [],
  );

const sorted = (values: ReadonlyArray<string>) => [...values].toSorted();

/** Every option's value in the tree, nested ones too. */
const valuesOf = (
  nodes: ReadonlyArray<SessionTreeNode>,
): ReadonlyArray<string> =>
  nodes.flatMap((node) => [node.value, ...valuesOf(node.children ?? [])]);

/** Every option in the tree, nested ones too. */
const nodesOf = (
  nodes: ReadonlyArray<SessionTreeNode>,
): ReadonlyArray<SessionTreeNode> =>
  nodes.flatMap((node) => [node, ...nodesOf(node.children ?? [])]);

/** The options whose rows show: none inside a folded branch. */
const shownNodes = (
  nodes: ReadonlyArray<SessionTreeNode>,
  folded: ReadonlyArray<string>,
): ReadonlyArray<SessionTreeNode> =>
  nodes.flatMap((node) => [
    node,
    ...(folded.includes(node.value)
      ? []
      : shownNodes(node.children ?? [], folded)),
  ]);

/** The sessions a row's Open picks, by their row's value. */
const pickable = {
  "station\0ses_coord": "ses_coord",
  "station\0ses_worker": "ses_worker",
  "desktop\0ses_desktop": "ses_desktop",
} as const;

const pickableOf = (value: string) =>
  Object.entries(pickable).find(([row]) => row === value)?.[1];

/**
 * A session row's menu, in order: Move only once the machines it can go to
 * are in, Stop only while its row shows it working, then "Select all like
 * this" and Archive.
 */
const rowMenuExpected = (moves: boolean, working: boolean) => [
  "Open",
  "Rename session",
  "Bring to front",
  ...(moves ? ["Move to another machine"] : []),
  ...(working ? ["Stop"] : []),
  "Select all like this",
  "Archive session",
];

/** The coordinator with an open task, which no preset ticks. */
const taskedCoordinator = "station\0ses_coord";

/**
 * What a preset ticks among the rows that show: each one that isn't working
 * and isn't the coordinator with an open task, that it matches. No fixture
 * worker has finished.
 */
const presetExpected = (
  preset: string,
  shown: ReadonlyArray<SessionTreeNode>,
  all: ReadonlyArray<SessionTreeNode>,
) => {
  const likeLabel = preset.startsWith("title:")
    ? all.find((node) => node.value === preset.slice("title:".length))?.label
    : undefined;

  return shown.flatMap((node) =>
    !node.value.startsWith("offline:") &&
    node.chipBusy !== true &&
    node.value !== taskedCoordinator &&
    (preset === "idle" ||
      preset.startsWith("older:") ||
      (preset.startsWith("machine:") &&
        node.value.startsWith(`${preset.slice("machine:".length)}\0`)) ||
      (likeLabel !== undefined && node.label === likeLabel))
      ? [node.value]
      : [],
  );
};

/** The Repo options' values: each repository's, as its machine reads it. */
const upkeepRepo = `repo:${sessionRepos[0]?.repo ?? ""}`;
const frontendRepo = `repo:${sessionRepos[1]?.repo ?? ""}`;

/**
 * The Repo choice once the tracked repositories and every machine's sessions
 * are in: All with every session, then each repository by its name, with its
 * slug, the machines its sessions are on and how many it has. The frontend's
 * takes in the agent folder the desktop reads as a checkout of it, and its
 * count and All's go on past what the desktop listed, busy with that
 * folder's running worker.
 */
const repoOptionsExpected = (coordWorking: boolean) => [
  {
    value: "",
    label: "All",
    description: "Every repo · Desktop, Station",
    chip: "4+",
    chipBusy: true,
  },
  {
    value: frontendRepo,
    label: "Acme frontend",
    description: `${sessionRepos[1]?.repo ?? ""} · Desktop`,
    keywords: [
      "frontend",
      "upkeep-agent-heal-1a2b3c4d",
      sessionRepos[1]?.repo ?? "",
    ],
    chip: "2+",
    chipBusy: true,
  },
  {
    value: upkeepRepo,
    label: "Upkeep",
    description: `${sessionRepos[0]?.repo ?? ""} · Station`,
    keywords: ["upkeep", sessionRepos[0]?.repo ?? ""],
    chip: "2",
    chipBusy: coordWorking,
  },
];

export default dashboardTest({
  id: "dashboard-sessions",
  // The page's boot takes most of 40 steps answering its requests
  maxSteps: 110,
  choices(w, snap) {
    const out: Array<Choice<Action>> = [];

    // A session can be picked while its row shows: in the Repo chosen, not
    // during a search, and the worker only while its coordinator is unfolded
    const coordFolded = snap.sessionsFolded.includes("station\0ses_coord");
    const rows = valuesOf(snap.sessionTree);

    const picks =
      snap.sessionsSearch === "" && !w.state.selecting
        ? (
            [
              ["ses_coord", "station\0ses_coord", 2],
              ["ses_worker", "station\0ses_worker", 2],
              ["ses_desktop", "desktop\0ses_desktop", 3],
            ] as const
          ).flatMap(([session, row, weight]) =>
            rows.includes(row) && !(session === "ses_worker" && coordFolded)
              ? [
                  choice<Action>(
                    { ui: { kind: "pickSession", session } },
                    weight,
                  ),
                ]
              : [],
          )
        : [];

    // "Move all" is in the panel's ⋮, once, after which the ⋮ still opens;
    // while its menu is open it holds the page: Move all, Select sessions,
    // or Esc
    if (w.state.panelMoreOpen)
      return [
        ...(w.state.askedMoveAll === null &&
        snap.panelMore?.items.some(
          (item) => item.label === "Move Desktop's to Station",
        ) === true
          ? [choice<Action>({ ui: { kind: "moveAll" } }, 3)]
          : []),
        ...(w.state.selecting
          ? []
          : [choice<Action>({ ui: { kind: "selectSessions" } }, 3)]),
        choice<Action>({ ui: { kind: "closePanelMore" } }),
      ];

    // Select's Archive dialog holds the page: Archive what it lists, unless
    // that's the open session, or Cancel
    const ticked = snap.select?.ticked ?? [];
    const activeRow = `${machineOfSession[w.state.activeSession]}\0${w.state.activeSession}`;

    if (w.state.archiveDialog)
      return [
        ...(ticked.includes(activeRow)
          ? []
          : [
              choice<Action>(
                { ui: { kind: "answerArchive", answer: "archive", ticked } },
                3,
              ),
            ]),
        choice<Action>({
          ui: { kind: "answerArchive", answer: "cancel", ticked },
        }),
      ];

    // Select's menu holds the page while it's open: a preset, picked once
    // the open tasks are in so the coordinator with one is known
    const presetsReady =
      w.state.tasksReplies > 0 &&
      snap.sessionsSearch === "" &&
      !snap.sessionsLoading;

    if (w.state.presetsOpen)
      return (snap.select?.presets ?? [])
        .filter((item) => item.disabled !== true)
        .map((item) =>
          choice<Action>({ ui: { kind: "pickPreset", value: item.value } }),
        );

    const moveAll =
      snap.panelMore !== null
        ? [
            choice<Action>(
              { ui: { kind: "openPanelMore" } },
              w.state.askedMoveAll === null ? 3 : 1,
            ),
          ]
        : [];

    // A row's menu holds the page while it's open: Open, "Select all like
    // this" once the open tasks are in, Archive for a session other than the
    // open one, once, or Esc
    if (w.state.rowMenu !== null) {
      const value = w.state.rowMenu;
      const session = pickableOf(value);

      return [
        choice<Action>({ ui: { kind: "closeRowMenu" } }),
        ...(session === undefined
          ? []
          : [
              choice<Action>({
                ui: { kind: "pickRowMenu", value, item: "show", session },
              }),
            ]),
        ...(presetsReady
          ? [
              choice<Action>(
                { ui: { kind: "pickRowMenu", value, item: "select-like" } },
                3,
              ),
            ]
          : []),
        ...(w.state.askedArchive === null && value !== activeRow
          ? [
              choice<Action>(
                { ui: { kind: "pickRowMenu", value, item: "archive" } },
                5,
              ),
            ]
          : []),
      ];
    }

    // While Select is on: tick a row that shows, open its menu of presets,
    // Archive once something's ticked, or leave with Done or Esc
    const selectChoices =
      snap.select === null || snap.sessionsLoading
        ? []
        : [
            ...(snap.sessionsSearch === ""
              ? shownNodes(snap.sessionTree, snap.sessionsFolded)
              : []
            )
              .filter((node) => !node.value.startsWith("offline:"))
              .map((node) =>
                choice<Action>({ ui: { kind: "tickRow", value: node.value } }),
              ),
            ...(presetsReady
              ? [choice<Action>({ ui: { kind: "openPresets" } }, 3)]
              : []),
            ...(snap.select.archiveDisabled
              ? []
              : [choice<Action>({ ui: { kind: "askArchive" } }, 2)]),
            choice<Action>({ ui: { kind: "leaveSelect", by: "done" } }),
            choice<Action>({ ui: { kind: "leaveSelect", by: "escape" } }),
          ];

    // A session row's menu opens on a right-click on any row that shows, or
    // on the open session's ⋮, while no search filters the rows
    const rowMenus =
      snap.sessionsSearch === "" && !snap.sessionsLoading
        ? shownNodes(snap.sessionTree, snap.sessionsFolded)
            .filter((node) => (node.menu?.length ?? 0) > 0)
            .flatMap((node) => [
              choice<Action>(
                {
                  ui: {
                    kind: "openRowMenu",
                    value: node.value,
                    by: "right-click",
                  },
                },
                2,
              ),
              ...(node.value === activeRow
                ? [
                    choice<Action>(
                      {
                        ui: {
                          kind: "openRowMenu",
                          value: node.value,
                          by: "more",
                        },
                      },
                      2,
                    ),
                  ]
                : []),
            ])
        : [];

    // Folding a branch, folding or unfolding them all, and a search that
    // shows matches in folded branches, once every machine's sessions are in
    const branches = branchesOf(snap.sessionTree);
    const searching = snap.sessionsSearch !== "";

    const folds = snap.sessionsLoading
      ? []
      : [
          ...snap.sessionTree
            .filter((node) => branches.includes(node.value))
            .map((node) =>
              choice<Action>(
                { ui: { kind: "foldBranch", value: node.value, searching } },
                2,
              ),
            ),
          ...(snap.foldAllLabel === null
            ? []
            : [choice<Action>({ ui: { kind: "foldAll", branches } }, 2)]),
          choice<Action>({
            ui: { kind: "searchSessions", query: searching ? "" : "auth" },
          }),
          // Choosing a Repo, once the choice is drawn
          ...(snap.repoValue === null
            ? []
            : ["", upkeepRepo, frontendRepo].flatMap((value) =>
                value === snap.repoValue
                  ? []
                  : [choice<Action>({ ui: { kind: "pickRepo", value } })],
              )),
        ];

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
        ...folds,
        ...rowMenus,
        ...selectChoices,
        choice<Action>({ ui: { kind: "closeSheet" } }),
      );
    } else if (snap.railDrawerOpen) {
      out.push(choice<Action>({ ui: { kind: "closeSheet" } }));
    } else if (snap.composerVisible) {
      if (snap.sessionsDocked)
        out.push(...moveAll, ...picks, ...folds, ...rowMenus, ...selectChoices);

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

    // The coordinator starting or stopping work, whatever else shows
    out.push(...coordTurnChoices(w, snap));

    return out;
  },
  check(w, snap) {
    // The coordinator's row shows it working exactly while the server says
    // so, read again on each change once the page's reads have settled
    const settled = w.calls.every((call) => isSsePath(pathOf(call)));

    const coordRow = nodesOf(snap.sessionTree).find(
      (node) => node.value === "station\0ses_coord",
    );

    if (
      settled &&
      coordRow !== undefined &&
      !snap.sessionsLoading &&
      (snap.switcherOpen || snap.sessionsDocked)
    )
      expect(
        coordRow.chipBusy === true,
        "coordinator-row-shows-it-working",
      ).toEqual(w.state.coordWorking);

    // The desktop's worker is running throughout
    const desktopWorker = nodesOf(snap.sessionTree).find(
      (node) => node.value === "desktop\0ses_desktop_worker",
    );

    if (desktopWorker !== undefined)
      expect(
        desktopWorker.chipBusy === true,
        "running-worker-row-shows-it-working",
      ).toEqual(true);

    // The Session panel's State follows the open coordinator's turn as its
    // chat hears it start and end, not the state its chat was read with
    const railState = snap.railMetaRows.find((row) => row.label === "State");

    if (
      w.state.activeSession === "ses_coord" &&
      w.state.coordChatWorking !== null &&
      railState !== undefined
    )
      expect(railState.text, "session-panel-state-follows-the-turn").toEqual(
        w.state.coordChatWorking ? "Working" : "Finished",
      );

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

      // The browser keeps the folded branches, across reloads too
      expect(
        sorted(snap.savedSessionFolds ?? []),
        "session-folds-saved",
      ).toEqual(sorted(w.state.sessionFolds));
    }

    if (snap.switcherOpen || snap.sessionsDocked) {
      // The tree holds the folds kept, whatever a search shows for a while
      expect(sorted(snap.sessionsFolded), "session-folds-held").toEqual(
        sorted(w.state.sessionFolds),
      );

      // One button folds every branch while any is open and unfolds them all
      // once they're folded, saying which, and isn't there without branches
      const branches = branchesOf(snap.sessionTree);

      expect(snap.foldAllLabel, "fold-all-says-what-it-does").toEqual(
        branches.length === 0
          ? null
          : branches.some((value) => !w.state.sessionFolds.includes(value))
            ? "Collapse all"
            : "Expand all",
      );

      // It's an icon on the right of the panel's title, docked or over the
      // chat, taking no row of its own
      expect(snap.foldAllPlace, "fold-all-in-the-title-row").toEqual(
        branches.length === 0 ? null : "title-row",
      );

      // The Repo chosen is the one picked, All until one is
      expect(snap.repoValue, "repo-choice-held").toEqual(w.state.sessionsRepo);

      // Each repository goes by its tracked name, with its slug, its
      // sessions' machines and how many, once those are in; Upkeep's is busy
      // while its coordinator works
      if (
        settled &&
        !snap.sessionsLoading &&
        snap.repoOptions.some((option) => option.label === "Upkeep")
      )
        expect(snap.repoOptions, "repo-options-named").toEqual(
          repoOptionsExpected(w.state.coordWorking),
        );

      // A Repo shows only its own sessions: Upkeep's are on Station and the
      // frontend's on the desktop, its agent folder's worker among them
      if (!snap.sessionsLoading && w.state.sessionsRepo !== "") {
        const rows = valuesOf(snap.sessionTree);

        const elsewhere = rows.filter(
          (value) =>
            !value.startsWith("offline:") &&
            !value.startsWith(
              w.state.sessionsRepo === upkeepRepo ? "station\0" : "desktop\0",
            ),
        );

        expect(elsewhere, "repo-filters-the-tree").toEqual([]);

        if (w.state.sessionsRepo === frontendRepo)
          expect(
            rows.includes("desktop\0ses_desktop_worker"),
            "repo-takes-in-its-agent-folders",
          ).toEqual(true);
      }
    }

    // The Sessions & subagents tree nests worker under coordinator, labels
    // sessions from multiple machines, and shows offline machines, once
    // every machine's sessions have come, with every Repo shown
    if (
      (snap.switcherOpen || snap.sessionsDocked) &&
      !snap.sessionsLoading &&
      w.state.sessionsRepo === "" &&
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

    // "Move all" is in the panel's ⋮, icon-only in the title row and named
    // More, one item per other machine that's on, to Station; with none the
    // ⋮ isn't drawn
    if (snap.switcherOpen || snap.sessionsDocked) {
      if (snap.panelMore !== null) {
        expect(
          { label: snap.panelMore.label, place: snap.panelMore.place },
          "panel-more-in-the-title-row",
        ).toEqual({ label: "More", place: "title-row" });

        expect(
          snap.panelMore.items.map((item) => item.label),
          "move-all-only-from-machines-that-are-on",
        ).toEqual([
          "Select sessions",
          ...(snap.panelMore.items.length > 1
            ? ["Move Desktop's to Station"]
            : []),
        ]);
      }

      // Its menu is open only while it was opened
      expect(snap.panelMore?.open ?? false, "panel-more-opens").toEqual(
        w.state.panelMoreOpen,
      );
    }

    if (sentMoveAll !== null)
      expect(
        { asked: w.state.askedMoveAll, sent: sentMoveAll },
        "move-all-asks-for-that-machine",
      ).toEqual({ asked: sentMoveAll, sent: sentMoveAll });

    // Every session row has its own menu, in order with Archive last and in
    // red, Move greyed out for the session already moving; an offline
    // machine's row has none
    if (snap.switcherOpen || snap.sessionsDocked) {
      for (const node of nodesOf(snap.sessionTree)) {
        const row = node.value;
        const menu = node.menu ?? [];

        if (row.startsWith("offline:")) {
          expect({ row, menu }, "offline-row-has-no-menu").toEqual({
            row,
            menu: [],
          });

          continue;
        }

        const labels = menu.map((item) => item.label);

        expect({ row, labels }, "row-menu-items-in-order").toEqual({
          row,
          labels: rowMenuExpected(
            labels.includes("Move to another machine"),
            node.chipBusy === true,
          ),
        });

        expect(
          { row, danger: menu.at(-1)?.danger === true },
          "row-menu-archive-in-red",
        ).toEqual({ row, danger: true });

        const move = menu.find((item) => item.value === "move");
        const [machine = "", id = ""] = row.split("\0");

        if (move !== undefined)
          expect(
            { row, disabled: move.disabled === true },
            "row-menu-move-greyed-while-moving",
          ).toEqual({
            row,
            disabled:
              machine === waitingMove.from && waitingMove.sessions.includes(id),
          });
      }

      // The tree runs to the panel's bottom, with no foot under it
      expect(snap.sessionsFoot, "no-foot-under-the-tree").toEqual(false);
    }

    // The menu a right-click or ⋮ opens is that row's, with its items
    if (w.state.rowMenu !== null || snap.rowMenu !== null) {
      const node = nodesOf(snap.sessionTree).find(
        (each) => each.value === w.state.rowMenu,
      );

      expect(
        {
          for: snap.rowMenu?.for ?? null,
          items: snap.rowMenu?.items.map((item) => item.label) ?? [],
        },
        "row-menu-opens-for-its-row",
      ).toEqual({
        for: w.state.rowMenu,
        items: node?.menu?.map((item) => item.label) ?? [],
      });
    }

    // Archive, from a row's menu or Select, asks for those sessions, each on
    // its machine, in one request
    if (w.state.sentArchive !== null) {
      const key = (each: { readonly id: string; readonly machine: string }) =>
        `${each.machine}\0${each.id}`;

      expect(
        sorted((w.state.sentArchive ?? []).map(key)),
        "archive-asks-for-those-sessions",
      ).toEqual(sorted((w.state.askedArchive ?? []).map(key)));
    }

    if (snap.switcherOpen || snap.sessionsDocked) {
      // Select's bar shows exactly while it's on, named, with how many are
      // ticked among the rows the list holds and Archive only with some
      expect(snap.select !== null, "select-bar-while-selecting").toEqual(
        w.state.selecting,
      );

      if (snap.select !== null) {
        const rows = valuesOf(snap.sessionTree);

        const count = snap.select.ticked.filter((value) =>
          rows.includes(value),
        ).length;

        expect(
          { count: snap.select.count, disabled: snap.select.archiveDisabled },
          "select-says-how-many",
        ).toEqual({ count: `${count} selected`, disabled: count === 0 });

        // Its dialog lists each ticked session before it archives them
        if (snap.select.dialog !== null) {
          const nodes = nodesOf(snap.sessionTree);

          const titles = snap.select.ticked.flatMap((value) => {
            const node = nodes.find((each) => each.value === value);
            const [machine = ""] = value.split("\0");

            return node === undefined
              ? []
              : [
                  `${node.label ?? ""} · ${machine.slice(0, 1).toUpperCase()}${machine.slice(1)}`,
                ];
          });

          expect(
            {
              heading: snap.select.dialog.heading,
              titles: sorted(snap.select.dialog.titles),
            },
            "archive-dialog-lists-what-goes",
          ).toEqual({
            heading: `Archive ${titles.length} session${titles.length === 1 ? "" : "s"}?`,
            titles: sorted(titles),
          });
        }

        // A preset ticks what it says among the rows that show, never one
        // that's working or the coordinator with an open task
        if (w.state.lastPreset !== null && w.state.lastPreset !== "clear") {
          const nodes = nodesOf(snap.sessionTree);

          for (const value of snap.select.ticked) {
            const node = nodes.find((each) => each.value === value);

            assert(
              node?.chipBusy !== true && value !== taskedCoordinator,
              "preset-never-ticks-a-running-session",
              `${w.state.lastPreset} ticked ${value}`,
            );
          }

          expect(
            sorted(snap.select.ticked),
            "preset-ticks-what-it-says",
          ).toEqual(
            sorted(
              presetExpected(
                w.state.lastPreset,
                shownNodes(snap.sessionTree, snap.sessionsFolded),
                nodes,
              ),
            ),
          );
        }

        if (w.state.lastPreset === "clear")
          expect(snap.select.ticked, "clear-unticks-all").toEqual([]);
      }
    }
  },
});
