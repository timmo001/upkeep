/**
 * The newest messages of the last chats shown, kept on this device so a reload
 * or a new visit starts with them. Nothing else of a chat is kept, and a
 * browser without IndexedDB, or one that refuses it, works as before.
 */
import type { SessionId } from "@upkeep/api/ids";
import { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import { Effect, Option, Schema } from "effect";
import { chatsDatabase } from "../shell/kept-chats.ts";
import { scopeKey, storedToken, tokenKey } from "../shell/token.ts";
import type { Transcript } from "./transcript.ts";

const store = "chats";

/** Raised when what's kept changes shape, which throws away what's there. */
const form = 1;

const keptChats = 20;
const keptMessages = 40;

const Kept = Schema.Struct({
  id: Schema.String,
  at: Schema.Finite,
  messages: Schema.Array(TranscriptMessage),
  older: Schema.optionalKey(Schema.String),
});

const encodeKept = Schema.encodeOption(Kept);
const decodeKept = Schema.decodeUnknownOption(Kept);

/** Runs `use` in one transaction and answers what it left, or nothing when this browser can't. */
const within = <A>(
  mode: IDBTransactionMode,
  use: (chats: IDBObjectStore) => () => A,
) =>
  Effect.callback<A | undefined>((resume) => {
    const failed = () => resume(Effect.succeed(undefined));

    try {
      const opening = indexedDB.open(chatsDatabase, form);

      opening.onerror = failed;

      opening.onupgradeneeded = () => {
        const database = opening.result;

        for (const old of database.objectStoreNames)
          database.deleteObjectStore(old);

        database
          .createObjectStore(store, { keyPath: "id" })
          .createIndex("at", "at");
      };

      opening.onsuccess = () => {
        const database = opening.result;

        // So signing out, in this tab or another, isn't held up by it
        database.onversionchange = () => database.close();

        const transaction = database.transaction(store, mode);
        const answer = use(transaction.objectStore(store));

        transaction.oncomplete = () => resume(Effect.succeed(answer()));
        transaction.onabort = failed;
        database.close();
      };
    } catch {
      failed();
    }
  });

export const readChat = (id: SessionId) =>
  within("readonly", (chats) => {
    const request = chats.get(id);

    return () =>
      Option.getOrUndefined(
        Option.map(
          decodeKept(request.result),
          ({ messages, older }): Transcript => ({ messages, older }),
        ),
      );
  });

/** Keeps a chat's newest messages, and drops the chats left longest ago. */
export const keepChat = (id: SessionId, { messages, older }: Transcript) => {
  // Signed out, or a light user's device, which keeps nothing
  if (
    messages.length === 0 ||
    storedToken(localStorage.getItem(tokenKey)) === undefined ||
    localStorage.getItem(scopeKey) === "light"
  )
    return Effect.void;

  const newest = messages.slice(-keptMessages);
  const cursor = newest.length < messages.length ? newest[0]?.id : older;

  const kept = encodeKept({
    id,
    at: Date.now(),
    messages: newest,
    ...(cursor !== undefined && { older: cursor }),
  });

  if (Option.isNone(kept)) return Effect.void;

  return within("readwrite", (chats) => {
    chats.put(kept.value);

    const oldestFirst = chats.index("at").getAllKeys();

    oldestFirst.onsuccess = () => {
      for (const old of oldestFirst.result.slice(0, -keptChats))
        chats.delete(old);
    };

    return () => undefined;
  });
};
