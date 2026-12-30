/**
 * The permission rules of a run's session, which keep it from posting on
 * GitHub as the user. Deny, not ask, so no run stops on a prompt.
 *
 * The real stop is that its shell has no GitHub login, which Upkeep's OpenCode
 * plugin sees to (`login.ts`) before it lifts the last rule here. The `gh`
 * Code Mode tools keep the login, so they only read: every write of theirs is
 * denied, but for downloads, which write on this machine. So are the tools
 * that would reach the login another way, start a program where it is, or act
 * outside the run.
 */
import type { PermissionRule } from "@upkeep/opencode-client/Schema";

const deny = (action: string, resource = "*"): PermissionRule => ({
  action,
  resource,
  effect: "deny",
});

/** No shell at all, until the plugin has taken the login out of it. */
export const shellLock = deny("shell");

export const isShellLock = (rule: PermissionRule) =>
  rule.action === shellLock.action &&
  rule.resource === shellLock.resource &&
  rule.effect === shellLock.effect;

/** Denies a namespace's write tools but those named, which stay listed. */
const writesOnly = (
  action: string,
  tools: ReadonlyArray<string>,
): ReadonlyArray<PermissionRule> => [
  deny(`${action} *`),
  // Keeps the write tools listed: each call still asks `<action> <tool> …`,
  // which the deny above matches
  { action, resource: "*", effect: "allow" },
  ...tools.map((tool) => ({
    action: `${action} ${tool} *`,
    resource: "*",
    effect: "allow" as const,
  })),
];

/**
 * Tools that run in the server, where the login is, and can start a program a
 * repository's own files name: a commit hook, `core.fsmonitor`, a diff driver,
 * a template in `mise.toml`, `.pnpmfile.cjs`. A read starts one too, and asks
 * nothing, so each is denied by its tool's name. The shell does the same work
 * with the login hidden.
 */
const startPrograms = [
  ...[
    "mise",
    "git",
    "context",
    "aube",
    "bun",
    "npm",
    "pnpm",
    "yarn",
    "skill-maintenance",
  ].map((namespace) => `${namespace}_*`),
  // The `dot` reads that work through a repository's files
  ...[
    "git_commit",
    "git_diff",
    "git_log_show",
    "git_issues",
    "agent_lint",
    "agent_oxlint",
    "skills_validate",
    "skills_check",
    "doctor",
    "herdr_context",
    "updates_status",
  ].map((tool) => `dot_${tool}`),
];

/** Tools a run's session has none of. */
const off = [
  // Drives a browser
  "browse_*",
  "browse.write *",
  "browser",
  "chrome-devtools_*",
  "github_*",
  // Starts and messages agents that still have the login, and posts to the user
  "plannotator",
  "plannotator_*",
  "plannotator-inbox_*",
  // Can hold a copied token
  "system-bridge_get_clipboard",
  // Runs something outside the shell, where the login still is
  ...[
    "aube",
    "bun",
    "context",
    "dot",
    "git",
    "hyprctl",
    "jobs",
    "mise",
    // Writes a note and commits it, with the vault's hooks
    "notes",
    "npm",
    "omarchy",
    "pitchfork",
    "pnpm",
    "skill-maintenance",
    "system-bridge",
    "systemd",
    "yarn",
  ].map((namespace) => `${namespace}.write *`),
  ...startPrograms,
  // Starts or wakes a session, or runs a prompt later
  "opencode2.write *",
  "opencode_session_*",
  ...["create", "update", "resume", "pause", "delete"].map(
    (tool) => `automation_${tool}`,
  ),
  // Publishes a page or a file
  ...["create", "update", "delete"].map((tool) => `opencode_artifact_${tool}`),
  "files.write *",
  // Upkeep's: answers or clears what's held, starts or ends sessions and
  // runs, hands work to Shepherd, or speaks for a coordinator
  ...[
    "held_answer",
    "held_withdraw",
    "requests_reply",
    "sessions_start",
    "sessions_wake",
    "sessions_end",
    "runs_queue",
    "automations_tryIt",
    "github_shepherdAdd",
    "github_shepherdStop",
    "coordinators_send",
    "coordinators_reply",
    "coordinators_accept",
    "coordinators_decline",
    "coordinators_markRead",
    "coordinators_checkpoint",
    "coordinators_freshSession",
  ].map((tool) => `upkeep_${tool}`),
];

export const noPosting: ReadonlyArray<PermissionRule> = [
  // `repo_clone` isn't kept: a clone over SSH from the shell does the same
  ...writesOnly("gh.write", ["run_download", "release_download"]),
  deny("gh.bot *"),
  ...off.map((action) => deny(action)),
  // `gh` has no login there, so it's refused with a word rather than a 401.
  // The others reach the Inbox or a browser, `dot`'s own one among them
  ...["gh", "plannotator", "browse", "dot agent browser"].flatMap((command) => [
    deny("shell", `${command} *`),
    deny("shell", `*/${command} *`),
  ]),
  // Code Mode's `fetch`, which runs in the server, to this machine's ports.
  // Only as these are written: other spellings of the address get through
  ...["localhost", "127.", "[::1]"].map((host) =>
    deny("webfetch", `*://${host}*`),
  ),
  // The same as the tools above, from the shell, by name only
  ...[
    "upkeep held answer",
    "upkeep requests reply",
    "upkeep sessions start",
    "upkeep sessions wake",
    "files upload",
    "files link",
    "files delete",
    "opencode2 api",
    "opencode2 run",
  ].map((command) => deny("shell", `${command} *`)),
  // The login itself
  ...[
    "*.config/gh",
    "*.config/gh *",
    "*.config/gh/*",
    "*.config/github-bot*",
  ].map((resource) => deny("*", resource)),
  shellLock,
];
