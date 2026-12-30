import { expect, test } from "bun:test";
import { noPosting } from "./posting.ts";

const matches = (pattern: string, value: string) =>
  new RegExp(
    `^${pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  ).test(value);

/** As OpenCode takes a session's rules over an allow-all: the last match wins. */
const effect = (tool: string) =>
  noPosting.findLast(
    (rule) => rule.resource === "*" && matches(rule.action, tool),
  )?.effect ?? "allow";

test("a run has only the reads of Upkeep's and Triage's tools, a new one refused too", () => {
  for (const tool of [
    "upkeep_log_read",
    "upkeep_wiki_page",
    "upkeep_wiki_search",
    "upkeep_work_get",
    "upkeep_work_list",
    "upkeep_checks_fresh",
    "triage_get_issue",
    "triage_list_issues",
  ])
    expect([tool, effect(tool)]).toEqual([tool, "allow"]);

  for (const tool of [
    "upkeep_checks_start",
    "upkeep_checks_finish",
    "upkeep_wiki_propose",
    "upkeep_wiki_saveState",
    "upkeep_inbox_send",
    "upkeep_held_hold",
    "upkeep_summary_add",
    "upkeep_work_create",
    "upkeep_work_release",
    "upkeep_a_tool_yet_to_come",
    "triage_set_issue_status",
    "triage_add_issue_note",
    "triage_a_tool_yet_to_come",
    "ha-bridge_call_action",
    "home-assistant_search__search",
    "spook_spook__whoami",
    "kestrel_status",
  ])
    expect([tool, effect(tool)]).toEqual([tool, "deny"]);
});

test("a run can't reach OpenCode's own server, but for the list of models", () => {
  expect(effect("opencode_models")).toBe("allow");

  for (const action of [
    // A script's `fetch("opencode:///api/…")`
    "opencode_api",
    "opencode_session_create",
    "opencode_session_prompt",
    "opencode_worktree_create",
    "opencode_artifact_create",
    "opencode_a_tool_yet_to_come",
  ])
    expect([action, effect(action)]).toEqual([action, "deny"]);
});
