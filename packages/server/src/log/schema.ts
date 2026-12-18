/**
 * The Log service's tables, written by S4: entries, roll-ups and raw run
 * logs. The store's baseline runs these in its fixed order; no other
 * service reads or writes them.
 */
export const statements: ReadonlyArray<string> = [];
