/**
 * The newest messages of the last chats shown, kept on this device so a reload
 * or a new visit starts with them. Nothing else of a chat is kept, and a
 * browser without IndexedDB, or one that refuses it, works as before. They
 * belong to the token that kept them: another one finds none.
 */
import type { SessionId } from "@upkeep/api/ids";
import { TranscriptMessage } from "@upkeep/api/sessions/Schema";
import { Effect, Hash, Option, Schema } from "effect";
import { chatsDatabase } from "../shell/kept-chats.ts";
import { scopeKey, storedToken, tokenKey } from "../shell/token.ts";
import type { Transcript } from "./transcript.ts";

const store = "chats";
const owners = "owner";

/** Raised when what's kept changes shape, which throws away what's there. */
const form = 2;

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

// The token this page connected with, whose chats are what it holds
const pageToken = storedToken(localStorage.getItem(tokenKey));

/** Who the chats belong to: a hash of the token, or nobody once another or none is signed in. */
const signedIn = () => {
  const token = storedToken(localStorage.getItem(tokenKey));

  return token === undefined || token !== pageToken
    ? undefined
    : Hash.string(token);
};

/**
 * Runs `use` in one transaction, after throwing away what another owner kept,
 * and answers what it left, or nothing when this browser can't.
 */
const within = <A>(use: (chats: IDBObjectStore) => () => A) =>
  Effect.callback<A | undefined>((resume) => {
    let gaveUp = false;

    const failed = () => {
      gaveUp = true;
      resume(Effect.succeed(undefined));
    };

    const owner = signedIn();

    if (owner === undefined) return failed();

    try {
      const opening = indexedDB.open(chatsDatabase, form);

      opening.onerror = failed;
      // Another tab holds an older one open: go without rather than wait on it
      opening.onblocked = failed;

      opening.onupgradeneeded = () => {
        const database = opening.result;

        for (const old of database.objectStoreNames)
          database.deleteObjectStore(old);

        database
          .createObjectStore(store, { keyPath: "id" })
          .createIndex("at", "at");
        database.createObjectStore(owners);
      };

      opening.onsuccess = () => {
        const database = opening.result;

        // So signing out, in this tab or another, isn't held up by it
        database.onversionchange = () => database.close();

        if (gaveUp) return database.close();

        const transaction = database.transaction([store, owners], "readwrite");
        const chats = transaction.objectStore(store);
        const held = transaction.objectStore(owners).get("owner");
        let answer: (() => A) | undefined;

        held.onsuccess = () => {
          if (held.result !== owner) {
            chats.clear();
            transaction.objectStore(owners).put(owner, "owner");
          }

          answer = use(chats);
        };

        transaction.oncomplete = () => resume(Effect.succeed(answer?.()));
        transaction.onabort = failed;
        database.close();
      };
    } catch {
      failed();
    }
  });

export const readChat = (id: SessionId) =>
  within((chats) => {
    const request = chats.get(id);

    return () =>
      Option.getOrUndefined(
        Option.map(
          decodeKept(request.result),
          ({ messages, older }): Transcript => ({
            messages,
            older,
          }),
        ),
      );
  });

/** Keeps a chat's newest messages, and drops the chats left longest ago. */
export const keepChat = (id: SessionId, { messages, older }: Transcript) => {
  // A light user's device keeps nothing, and signed out, `within` does neither
  if (messages.length === 0 || localStorage.getItem(scopeKey) === "light")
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

  return within((chats) => {
    chats.put(kept.value);

    const oldestFirst = chats.index("at").getAllKeys();

    oldestFirst.onsuccess = () => {
      for (const old of oldestFirst.result.slice(0, -keptChats))
        chats.delete(old);
    };

    return () => undefined;
  });
};
