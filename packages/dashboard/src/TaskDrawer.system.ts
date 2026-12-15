/**
 * The dashboard's task drawer under Tear in headless Chromium, on the shared
 * harness in `system-harness.ts`: opening a task from the rail, unfolding its
 * workers, each worker row showing the machine it runs on, the coordinator
 * under its own heading and never under Workers, and jumping from a worker
 * row into that worker's chat.
 */
import { assert, choice, type Choice } from "@anomaly/tear/mbt";
import { dashboardTest, type Action } from "./system-harness.ts";

export default dashboardTest({
  id: "dashboard-task-drawer",
  maxSteps: 45,
  choices(_w, snap) {
    const out: Array<Choice<Action>> = [];

    if (snap.taskSheetOpen) {
      if (snap.workerOpenButtonVisible)
        out.push(choice<Action>({ ui: { kind: "openWorkerFromTask" } }, 3));
      else if (snap.taskFoldVisible)
        out.push(choice<Action>({ ui: { kind: "expandTaskWorkers" } }, 3));

      out.push(choice<Action>({ ui: { kind: "closeSheet" } }));
    } else if (snap.switcherOpen) {
      out.push(
        choice<Action>({ ui: { kind: "pickSession", session: "ses_coord" } }),
      );
    } else if (snap.composerVisible) {
      if (snap.taskLinkVisible)
        out.push(choice<Action>({ ui: { kind: "openTask" } }, 3));

      out.push(choice<Action>({ ui: { kind: "openSwitcher" } }));
    }

    return out;
  },
  check(_w, snap) {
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
    }
  },
});
