/**
 * The permission rules of a run's session, which keep it from posting on
 * GitHub as the user. Deny, not ask, so no run stops on a prompt.
 *
 * The real stop is that its shell has no GitHub login, which Upkeep's OpenCode
 * plugin sees to (`login.ts`) before it lifts the last rule here. The `gh`
 * Code Mode tools keep the login, so they only read: every write of theirs is
 * denied, but for downloads, which write on this machine. So are the tools
 * that would reach the login another way, start a program where it is, or act
 * outside the run. Of Upkeep's own tools and Triage's, a run has only the reads
 * named here.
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

/**
 * Held until the plugin has seen that the run's folder has no OpenCode settings.
 * An older plugin leaves it, and the worker then starts no run.
 */
export const coverLock = deny("run-settings");

export const isCoverLock = (rule: PermissionRule) =>
  rule.action === coverLock.action &&
  rule.resource === coverLock.resource &&
  rule.effect === coverLock.effect;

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
  // Its reads load another folder's settings
  "opencode2_*",
  ...["create", "update", "resume", "pause", "delete"].map(
    (tool) => `automation_${tool}`,
  ),
  // Publishes a file
  "files.write *",
  // No run uses these, to read or to change
  "ha-bridge_*",
  "home-assistant_*",
  "homeassistant_*",
  "spook_*",
  "kestrel_*",
];

/** All of a server's tools but those named, so a new one is refused too. */
const only = (
  server: string,
  tools: ReadonlyArray<string>,
): ReadonlyArray<PermissionRule> => [
  deny(`${server}_*`),
  ...tools.map((tool) => ({
    action: `${server}_${tool}`,
    resource: "*",
    effect: "allow" as const,
  })),
];

export const noPosting: ReadonlyArray<PermissionRule> = [
  // OpenCode's own tools start and prompt sessions that still have the login,
  // and publish pages. `opencode_api`, a script's `fetch` of its server, does
  // the same and is no tool, so only its name here refuses it
  ...only("opencode", ["models"]),
  // `repo_clone` isn't kept: a clone over SSH from the shell does the same
  ...writesOnly("gh.write", ["run_download", "release_download"]),
  deny("gh.bot *"),
  ...off.map((action) => deny(action)),
  // Upkeep's own tools change its records, speak to the user or start work
  // elsewhere, so a run only reads
  ...only("upkeep", [
    "log_read",
    "wiki_page",
    "wiki_search",
    "work_get",
    "work_list",
    "checks_fresh",
  ]),
  // The health runs look things up in Triage
  ...only("triage", [
    "list_issues",
    "get_issue",
    "get_issue_events",
    "find_similar_issues",
  ]),
  // `gh` has no login there, so it's refused with a word rather than a 401.
  // The others reach the Inbox or a browser, `dot`'s own one among them
  ...["gh", "plannotator", "browse", "dot agent browser"].flatMap((command) => [
    deny("shell", `${command} *`),
    deny("shell", `*/${command} *`),
  ]),
  // Code Mode's `fetch`, which runs in the server, to this machine's ports.
  // Only as these are written: other spellings of the address get through
  ...["localhost", "127.", "0.0.0.0", "[::"].map((host) =>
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
    // A run has no key for these, so this only says so sooner: a script runs them
    "ssh",
    "scp",
    "sftp",
    "rsync",
    "ssh-add",
    "git push",
    "git -C * push",
    "git -c * push",
  ].map((command) => deny("shell", `${command} *`)),
  // The login itself
  ...[
    "*.config/gh",
    "*.config/gh *",
    "*.config/gh/*",
    "*.config/github-bot*",
  ].map((resource) => deny("*", resource)),
  shellLock,
  coverLock,
];
