/**
 * The Inbox service's tables, written by S11: thread links and the replies
 * already routed, so none is delivered twice. The store's baseline runs
 * these in its fixed order; no other service reads or writes them.
 */
export const statements: ReadonlyArray<string> = [];
