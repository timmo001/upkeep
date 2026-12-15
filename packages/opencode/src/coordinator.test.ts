/**
 * Which open tasks a coordinator's brief lists when several coordinators run
 * at once: its own, and those no open coordinator is linked to.
 */
import { expect, test } from "bun:test";
import { ownTasks, type Task } from "./coordinator";

const task = (id: string, sessions: ReadonlyArray<string>): Task => ({
  id,
  title: id,
  state: "working",
  summary: null,
  links: [
    ...sessions.map((ref) => ({ kind: "session", ref, machine: null })),
    { kind: "session", ref: `worker_${id}`, machine: null },
  ],
});

test("a coordinator's brief lists its own tasks and unclaimed ones, never another coordinator's", () => {
  const tasks = [
    task("mine", ["ses_a"]),
    task("theirs", ["ses_b"]),
    task("shared", ["ses_a", "ses_b"]),
    task("unclaimed", []),
    // Its coordinator was archived, so it's nobody's now
    task("orphaned", ["ses_archived"]),
  ];

  const open = new Set(["ses_b"]);

  expect(ownTasks(tasks, "ses_a", open).map((one) => one.id)).toEqual([
    "mine",
    "shared",
    "unclaimed",
    "orphaned",
  ]);
});
