/**
 * The Live service's tables. Live derives its view from Sessions, Runs and
 * Checks, so it owns none; S9 adds one here only if it needs its own. The
 * store's baseline runs these in its fixed order.
 */
export const statements: ReadonlyArray<string> = [];
