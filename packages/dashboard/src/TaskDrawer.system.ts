/**
 * The dashboard's task drawer under Tear in headless Chromium, on the shared
 * harness in `system-harness.ts`: opening a task from the rail, each worker
 * row showing the machine it runs on, the coordinator under its own heading
 * and never under Workers, every worker as its own row with the finished ones
 * after the running ones and no fold to open, each worker's preview showing
 * its latest messages and the parts streamed for it on the page's one chat
 * events stream, Show more expanding it, and jumping from a worker row into
 * that worker's chat.
 */
import { assert, choice, expect, type Choice } from "@anomaly/tear/mbt";
import {
  dashboardTest,
  latestMessageOf,
  type Action,
  workerStream,
  workerStreamChoices,
  workerStreamed,
} from "./system-harness.ts";

/** Steps a task drawer stays open for, at least, so its previews can load. */
const previewSettleSteps = 8;

export default dashboardTest({
  id: "dashboard-task-drawer",
  // Startup takes about 30 steps; the rest leaves room for a drawer to load and stream
  maxSteps: 70,
  choices(w, snap) {
    const out: Array<Choice<Action>> = [...workerStreamChoices(w)];

    if (snap.taskSheetOpen) {
      // Stay until the previews have loaded and the running worker's parts
      // have all streamed, then leave
      const streaming = workerStream(w) !== undefined && !workerStreamed(w);

      const settled =
        w.state.sinceTaskOpened >= previewSettleSteps && !streaming;

      if (snap.previews.some((each) => each.session === "ses_worker"))
        out.push(choice<Action>({ ui: { kind: "togglePreview" } }, 2));

      if (settled) {
        if (snap.workerOpenButtonVisible)
          out.push(choice<Action>({ ui: { kind: "openWorkerFromTask" } }, 3));

        out.push(choice<Action>({ ui: { kind: "closeSheet" } }));
      }
    } else if (snap.switcherOpen) {
      out.push(
        choice<Action>({ ui: { kind: "pickSession", session: "ses_coord" } }),
      );
    } else if (snap.composerVisible) {
      if (snap.taskLinkVisible)
        out.push(choice<Action>({ ui: { kind: "openTask" } }, 3));

      out.push(choice<Action>({ ui: { kind: "toggleSessions" } }));
    }

    return out;
  },
  check(w, snap) {
    for (const sub of snap.workerSubs)
      assert(
        sub.includes("on Station"),
        "worker-row-shows-session-machine",
        `worker row says ${sub}`,
      );

    // The coordinator's own link on a task (worker_start adds it) makes it
    // the task's coordinator: the drawer lists it under its own heading,
    // never under Workers
    if (snap.taskSections.length > 0) {
      const rowsUnder = (heading: string) =>
        snap.taskSections
          .filter((section) => section.heading === heading)
          .flatMap((section) => section.rows);

      assert(
        !rowsUnder("Workers").some((row) => row.includes("Coordinator: auth")),
        "coordinator-not-a-task-worker",
        `coordinator listed as a worker: ${JSON.stringify(snap.taskSections)}`,
      );
      assert(
        rowsUnder("Coordinator").some((row) =>
          row.includes("Coordinator: auth"),
        ),
        "task-shows-its-coordinator",
        `no Coordinator section: ${JSON.stringify(snap.taskSections)}`,
      );

      // Finished workers aren't folded away: each shows as its own row, with
      // no click, after the ones still running
      const workers = rowsUnder("Workers");
      const running = workers.findIndex((row) => row.includes("fix auth"));
      const done = workers.findIndex((row) => row.includes("tidy docs"));

      assert(
        running !== -1 && done > running,
        "finished-workers-shown-after-running",
        `worker rows: ${JSON.stringify(workers)}`,
      );
    }

    expect(snap.taskFoldVisible, "no-finished-workers-fold").toEqual(false);

    // Every preview in an open drawer loads, on screen or scrolled out of
    // view, as they all follow together
    if (w.state.taskOpen && w.state.sinceTaskOpened >= previewSettleSteps) {
      assert(
        snap.previews.every((each) => !each.loading),
        "preview-loads",
        `previews still loading: ${JSON.stringify(snap.previews)}`,
      );
    }

    // Each preview shows its own chat's latest messages, then the parts
    // streamed on that worker's events
    for (const preview of snap.previews) {
      if (preview.loading) continue;

      const expected = latestMessageOf.get(preview.session);

      if (expected !== undefined) {
        assert(
          preview.text.includes(expected),
          "preview-shows-latest-messages",
          `${preview.session} preview reads ${JSON.stringify(preview.text)}`,
        );
      }

      if (preview.session !== "ses_worker") continue;

      expect(preview.expanded, "preview-expands-on-show-more").toEqual(
        w.state.previewExpanded,
      );

      if (workerStream(w) !== undefined && workerStreamed(w)) {
        assert(
          preview.text.includes("Preview live"),
          "preview-shows-streamed-parts",
          `worker preview reads ${JSON.stringify(preview.text)}`,
        );
      }
    }
  },
});
