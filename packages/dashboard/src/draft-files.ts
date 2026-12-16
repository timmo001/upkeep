/**
 * Keeps the chat composer's staged attachments in IndexedDB so a page reload
 * (a new release taking over, a restore) doesn't lose pasted screenshots.
 * IndexedDB rather than web storage because attachments run to 20 MB, well
 * past the few megabytes localStorage and sessionStorage allow. It keeps the
 * files themselves, which IndexedDB stores without copying them through the
 * page, rather than their data URLs, a third bigger and copied on every
 * change. Every call fails soft: without storage the composer just behaves
 * as before.
 */
import { Option, Schema } from "effect";
import { readFileAsDataUrl } from "./ui.ts";

/** A file staged in the composer, ready to send as a data URL. */
export interface DraftFile {
  readonly id: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  /** The file itself, for its preview and for keeping it across a reload. */
  readonly blob: Blob;
  /** The file read once as a data URL, as it's sent. */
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

/**
 * A staged file as saved: with the file itself, or, saved before files were
 * kept, its data URL.
 */
const SavedFile = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mime: Schema.String,
  size: Schema.Number,
  blob: Schema.optionalKey(Schema.instanceOf(Blob)),
  dataUrl: Schema.optionalKey(Schema.String),
});

const decodeSaved = Schema.decodeUnknownOption(Schema.Array(SavedFile));

/** One saved file staged again, its file read as a data URL or its data URL made a file. */
const restore = async ({
  id,
  name,
  mime,
  size,
  blob,
  dataUrl,
}: typeof SavedFile.Type): Promise<ReadonlyArray<DraftFile>> => {
  if (blob !== undefined)
    return [
      { id, name, mime, size, blob, dataUrl: await readFileAsDataUrl(blob) },
    ];

  if (dataUrl !== undefined)
    return [
      {
        id,
        name,
        mime,
        size,
        blob: await (await fetch(dataUrl)).blob(),
        dataUrl,
      },
    ];

  return [];
};

/** Staged files saved before the last reload, or none. */
export const loadDraftFiles = async (): Promise<ReadonlyArray<DraftFile>> => {
  try {
    const saved = decodeSaved(
      await run("readonly", (store) => store.get(recordKey)),
    );

    if (Option.isNone(saved)) return [];

    return (await Promise.all(saved.value.map(restore))).flat();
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
    else
      await run("readwrite", (s) =>
        s.put(
          files.map(({ id, name, mime, size, blob }) => ({
            id,
            name,
            mime,
            size,
            blob,
          })),
          recordKey,
        ),
      );
  } catch {
    // Storage unavailable or full: staged files just won't survive a reload.
  }
};
