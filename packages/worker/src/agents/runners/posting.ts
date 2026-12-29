/**
 * The permission rules of a run's session, which keep it from posting on
 * GitHub as the user. Deny, not ask, so no run stops on a prompt.
 *
 * The real stop is that its shell has no GitHub login, which Upkeep's OpenCode
 * plugin sees to (`login.ts`) before it lifts the last rule here. The `gh`
 * Code Mode tools keep the login, so they only read: every write of theirs is
 * denied, but for downloads and clones, which write on this machine.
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

export const noPosting: ReadonlyArray<PermissionRule> = [
  deny("gh.write *"),
  deny("gh.bot *"),
  // Keeps the write tools listed, as some only download: each call still
  // asks `gh.write <tool> …`, which the deny above matches
  { action: "gh.write", resource: "*", effect: "allow" },
  ...["run_download", "release_download", "repo_clone"].map((tool) => ({
    action: `gh.write ${tool} *`,
    resource: "*",
    effect: "allow",
  })),
  // `gh` has no login there, so it's refused with a word rather than a 401
  deny("shell", "gh *"),
  deny("shell", "*/gh *"),
  // The login itself
  ...["*.config/gh", "*.config/gh *", "*.config/gh/*"].map((resource) =>
    deny("*", resource),
  ),
  shellLock,
];
