/**
 * How an agent may use each operation, following Groundwork's behavior
 * conventions: https://groundwork.timmo.dev/behavior. The operations
 * themselves are the MCP tools in `mcp.ts`; Code Mode and MCP both read this.
 */
import { Record, Schema } from "effect";
import type { Tools } from "./mcp";

export const Access = Schema.Literals(["read", "write", "ask", "power"]);

export type Access = typeof Access.Type;

export type ToolName = keyof typeof Tools.tools;

export const access = {
  status: "read",
  jobs: "read",
  runs: "read",
  activity: "read",
  log: "read",
  run: "write",
  cancel: "write",
  retry: "write",
  dismiss: "write",
  unpark: "write",
  pause: "write",
  resume: "write",
  schedules: "read",
  schedule: "write",
  schedule_add: "write",
  repos: "read",
  track: "write",
  rename: "write",
  untrack: "write",
  notes: "read",
  note_add: "write",
  note_edit: "write",
  note_delete: "ask",
  note_stale: "write",
  note_keep: "write",
  tasks: "read",
  task: "read",
  task_add: "write",
  task_edit: "write",
  task_link: "write",
  task_unlink: "write",
  task_delete: "ask",
  worker_start: "write",
  workers: "read",
  worker: "read",
  worker_read: "read",
  worker_send: "write",
  worker_focus: "write",
  worker_take: "write",
  worker_stop: "write",
  opencode_restart: "write",
  swarm_start: "write",
  swarm: "read",
  swarm_stop: "write",
  wiki_add: "write",
  wiki_entries: "read",
  wiki_search: "read",
  wiki_page: "read",
  reports: "read",
  report_get: "read",
  report_add: "write",
  report_edit: "write",
  report_delete: "ask",
  report_export: "read",
  report_run: "write",
  proposals: "read",
  proposal_answer: "ask",
  shepherd: "read",
  shepherd_events: "read",
  shepherd_stop: "write",
  shepherd_resume: "write",
  shepherd_hold: "write",
  shepherd_release: "write",
  shepherd_pause: "write",
  shepherd_answer: "ask",
} satisfies { readonly [Name in ToolName]: Access };

/** An operation's access class. */
export const accessOf = (name: ToolName): Access => access[name];

export const toolNames = Record.keys(access);
