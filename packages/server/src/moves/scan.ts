/**
 * Reads a pack's JSON a chunk at a time, keeping none of it: whether it's one
 * whole object, and the ids its `sessions` carry. A copy goes to disk as it
 * arrives (`Snapshots.ts`), and this is how it's checked on the way.
 */
const enum Byte {
  Quote = 34,
  Comma = 44,
  Colon = 58,
  OpenList = 91,
  Backslash = 92,
  CloseList = 93,
  OpenObject = 123,
  CloseObject = 125,
}

type Expect = "value" | "first-value" | "key" | "first-key" | "colon" | "next";

interface Frame {
  readonly list: boolean;
  /** The key whose value is being read, in an object. */
  key: string;
}

// Longer than any key or id looked for, so a longer string isn't kept
const mostKept = 200;

const space = (byte: number) =>
  byte === 32 || byte === 9 || byte === 10 || byte === 13;

const scalar = /^(true|false|null|-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?)$/;

export const scanPack = () => {
  const stack: Array<Frame> = [];
  const ids: Array<string> = [];
  const decoder = new TextDecoder();

  let expect: Expect = "value";
  let broken = false;
  let done = false;
  let folders = false;
  let sessions = false;
  let inString = false;
  let escaped = false;
  let kept: Array<number> | undefined;
  let word = "";

  /** Whether the next value is a session's `id`: `{ sessions: [ { id` */
  const atId = () =>
    stack.length === 3 &&
    stack[0]?.key === "sessions" &&
    stack[1]?.list === true &&
    stack[2]?.list === false &&
    stack[2].key === "id";

  const ended = () => {
    expect = "next";

    if (stack.length === 0) done = true;
  };

  const endString = () => {
    const text =
      kept === undefined || kept.length > mostKept
        ? undefined
        : decoder.decode(new Uint8Array(kept));

    const frame = stack.at(-1);

    kept = undefined;
    inString = false;

    if (expect === "key" || expect === "first-key") {
      if (frame !== undefined) frame.key = text ?? "";
      expect = "colon";

      return;
    }

    if (atId() && text !== undefined) ids.push(text);

    ended();
  };

  const endWord = () => {
    if (word === "") return;

    if (!scalar.test(word)) broken = true;
    word = "";
    ended();
  };

  const value = () => expect === "value" || expect === "first-value";

  const open = (list: boolean) => {
    if (!value() || done || (stack.length === 0 && list)) {
      broken = true;

      return;
    }

    if (stack.length === 1 && list) {
      if (stack[0]?.key === "sessions") sessions = true;

      if (stack[0]?.key === "folders") folders = true;
    }

    stack.push({ list, key: "" });
    expect = list ? "first-value" : "first-key";
  };

  const close = (list: boolean) => {
    const frame = stack.at(-1);
    const empty = expect === (list ? "first-value" : "first-key");

    if (frame?.list !== list || (expect !== "next" && !empty)) {
      broken = true;

      return;
    }

    stack.pop();
    ended();
  };

  const structural = (byte: number) => {
    switch (byte) {
      case Byte.Quote:
        if (done || stack.length === 0 || expect === "next") broken = true;
        else if (expect === "colon") broken = true;
        else {
          inString = true;
          kept =
            expect === "key" || expect === "first-key" || atId()
              ? []
              : undefined;
        }

        return;
      case Byte.OpenObject:
        return open(false);
      case Byte.OpenList:
        return open(true);
      case Byte.CloseObject:
        return close(false);
      case Byte.CloseList:
        return close(true);
      case Byte.Colon:
        if (expect !== "colon") broken = true;
        expect = "value";

        return;
      case Byte.Comma:
        if (expect !== "next" || done) broken = true;
        expect = stack.at(-1)?.list === true ? "value" : "key";

        return;
      default:
        if (!value() || stack.length === 0) broken = true;
        else word = String.fromCharCode(byte);
    }
  };

  const push = (chunk: Uint8Array) => {
    let at = 0;
    // Where the next quote and backslash are, looked for again once passed
    let quote = -1;
    let backslash = -1;

    while (at < chunk.length && !broken) {
      const byte = chunk[at] ?? 0;

      if (inString) {
        if (escaped) {
          escaped = false;
          kept?.push(byte);
          at += 1;
          continue;
        }

        if (quote < at) quote = chunk.indexOf(Byte.Quote, at);

        if (quote === -1) quote = chunk.length;

        if (backslash < at) backslash = chunk.indexOf(Byte.Backslash, at);

        if (backslash === -1) backslash = chunk.length;

        const stop = Math.min(quote, backslash);

        if (kept !== undefined)
          for (let i = at; i < stop && kept.length <= mostKept; i += 1)
            kept.push(chunk[i] ?? 0);

        at = stop + 1;

        if (stop === chunk.length) return;

        if (stop === backslash) escaped = true;
        else endString();

        continue;
      }

      at += 1;

      if (word !== "") {
        if (
          !space(byte) &&
          byte !== Byte.Comma &&
          byte !== Byte.CloseList &&
          byte !== Byte.CloseObject
        ) {
          word += String.fromCharCode(byte);

          if (word.length > mostKept) broken = true;
          continue;
        }

        endWord();
      }

      if (!space(byte)) structural(byte);
    }
  };

  /** The ids carried, or nothing when what arrived isn't one whole pack. */
  const result = (): ReadonlyArray<string> | undefined =>
    !broken && done && sessions && folders ? ids : undefined;

  return { push, result };
};
