/**
 * The Runs service's tables, written by S7: open runs, leases, parks and the
 * scheduler's last firings. The store's baseline runs these in its fixed
 * order; no other service reads or writes them.
 */
export const statements: ReadonlyArray<string> = [];
