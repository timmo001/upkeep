/**
 * Kept chats against an IndexedDB of maps, as Bun has none: what another
 * token kept is gone before anything is read.
 */
import { afterAll, expect, test } from "bun:test";
import { SessionId } from "@upkeep/api/ids";
import { Effect } from "effect";

const storage = new Map([["upkeep.token", "second"]]);

// What the first token left behind
const chats = new Map<string, object>([
  ["ses_first", { id: "ses_first", at: 1, messages: [] }],
]);

const owner = new Map<string, number>([["owner", 1]]);

interface Asked<A> {
  result?: A;
  onsuccess?: () => void;
}

interface Open {
  oncomplete?: () => void;
}

/** A request, answered on a later turn as IndexedDB's are. */
const request = <A>(answer: () => A, then?: () => void) => {
  const asked: Asked<A> = {};

  queueMicrotask(() => {
    asked.result = answer();
    asked.onsuccess?.();
    then?.();
  });

  return asked;
};

const transaction = () => {
  const open: Open = {};

  const done = () => setTimeout(() => open.oncomplete?.());

  return Object.assign(open, {
    objectStore: (name: string) =>
      name === "owner"
        ? {
            get: (key: string) => request(() => owner.get(key), done),
            put: (value: number, key: string) => owner.set(key, value),
          }
        : {
            get: (key: string) => {
              // As it stands when asked, after any clear queued before it
              const found = chats.get(key);

              return request(() => found);
            },
            clear: () => chats.clear(),
          },
  });
};

const globals = {
  localStorage: { getItem: (key: string) => storage.get(key) ?? null },
  indexedDB: {
    open: () => request(() => ({ transaction, close: () => undefined })),
  },
};

for (const [name, value] of Object.entries(globals))
  Object.defineProperty(globalThis, name, { configurable: true, value });

afterAll(() => {
  for (const name of Object.keys(globals))
    Reflect.deleteProperty(globalThis, name);
});

const { readChat } = await import("./device.ts");

test("another owner's chats are cleared before one is read", async () => {
  const read = await Effect.runPromise(readChat(SessionId.make("ses_first")));

  expect(read).toBeUndefined();
  expect(chats.size).toBe(0);
  expect(owner.get("owner")).not.toBe(1);
});
