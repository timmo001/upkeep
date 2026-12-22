/**
 * The protocol this plugin was built for, a copy of `protocol` in
 * `packages/api/src/protocol.ts`: the plugin can't import `@upkeep/api` (it's
 * on another `effect`), so the CLI's tests check the two are the same. The
 * plugin refuses a binary whose manifest says another.
 */
export const protocol = 28;
