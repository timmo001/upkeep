/**
 * Keeps the chat composer's staged attachments in IndexedDB so a page reload
 * (a new release taking over, a restore) doesn't lose pasted screenshots.
 * IndexedDB rather than web storage because attachments run to 20 MB, well
 * past the few megabytes localStorage and sessionStorage allow. Every call
 * fails soft: without storage the composer just behaves as before.
 */

/** A file staged in the composer, ready to send as a data URL. */
export interface DraftFile {
  readonly id: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly dataUrl: string;
}

const dbName = "upkeep-chat-draft";

const storeName = "files";

const recordKey = "staged";

const open = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, 1);

    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const run = async <A>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<A>,
): Promise<A> => {
  const db = await open();

  try {
    return await new Promise<A>((resolve, reject) => {
      const request = action(
        db.transaction(storeName, mode).objectStore(storeName),
      );

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
};

/** Staged files saved before the last reload, or none. */
export const loadDraftFiles = async (): Promise<ReadonlyArray<DraftFile>> => {
  try {
    const value: ReadonlyArray<DraftFile> | undefined = await run(
      "readonly",
      (store) => store.get(recordKey),
    );

    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
};

/** Save the current staged files, or forget them when there are none. */
export const saveDraftFiles = async (
  files: ReadonlyArray<DraftFile>,
): Promise<void> => {
  try {
    if (files.length === 0) await run("readwrite", (s) => s.delete(recordKey));
    else await run("readwrite", (s) => s.put(files, recordKey));
  } catch {
    // Storage unavailable or full: staged files just won't survive a reload.
  }
};
