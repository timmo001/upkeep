/**
 * Backups' tables, written by S1: the record of each backup. The store's
 * baseline runs these in its fixed order; only Infra reads or writes them.
 */
export const statements: ReadonlyArray<string> = [];
