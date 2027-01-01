/**
 * The database the chats' newest messages are kept in on this device. Apart
 * from what reads and writes it, so signing out loads none of the server's
 * types.
 */
export const chatsDatabase = "upkeep.chats";

/** Throws every kept chat away. */
export const forgetChats = () =>
  new Promise<void>((resolve) => {
    const done = () => resolve();

    try {
      const request = indexedDB.deleteDatabase(chatsDatabase);

      request.onsuccess = done;
      request.onerror = done;
      request.onblocked = done;
    } catch {
      // No IndexedDB here, so there's nothing kept
      done();
    }
  });
