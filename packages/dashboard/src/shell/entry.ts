/**
 * The page's history entries. Each takes a number one over the entry it was
 * pushed from, so two of them say which way a move through history went and
 * how far. A sheet adds entries over the page's own, so Back closes it and
 * closing it any other way goes back over them. Every entry is pushed through
 * here, to keep count.
 */
import { CoordinatorId } from "@upkeep/api/ids";
import { Effect, Option, Schema } from "effect";

const count = Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0)));

const decode = Schema.decodeUnknownOption(
  Schema.Struct({
    upkeepEntry: Schema.optional(Schema.Int),
    upkeepSheetFrom: Schema.optional(Schema.String),
    upkeepSheetDepth: count,
    upkeepSheetHeight: count,
    upkeepSheetJump: Schema.optional(Schema.Boolean),
    upkeepSheetChat: Schema.optional(CoordinatorId),
  }),
);

/** Sent on the window when an entry is pushed or rewritten here, which no event of the browser's says. */
export const entryChanged = "upkeep-entry";

/**
 * The current entry's place: `number` is absent on one not pushed here, `from`
 * is what its sheet was opened from (a sheet's id or `page`), absent where the
 * page loaded with it; `depth` counts the entries over the sheet's first, and
 * `height` those over the page's, or over the loaded one. `jump` is set while
 * the row the sheet was opened at is still to be shown. `chat` is the
 * coordinator whose chat a sheet opened from the page was opened over, absent
 * where it was opened any other way, a link to a row among them.
 */
export const entryHere = () =>
  Option.match(decode(history.state), {
    onNone: () => ({
      number: undefined,
      from: undefined,
      depth: 0,
      height: 0,
      jump: false,
      chat: undefined,
    }),
    onSome: (found) => ({
      number: found.upkeepEntry,
      from: found.upkeepSheetFrom,
      depth: found.upkeepSheetDepth,
      height: found.upkeepSheetHeight,
      jump: found.upkeepSheetJump === true,
      chat: found.upkeepSheetChat,
    }),
  });

/** What an entry says: its sheet's place, and marks from whoever pushed it. */
type State = Record<string, boolean | number | string | undefined>;

/** A new entry. One over an entry with no number starts far from every other, so no distance is read across it. */
export const pushEntry = (url: URL, state: State = {}) => {
  history.pushState(
    { ...state, upkeepEntry: (entryHere().number ?? Date.now()) + 1 },
    "",
    url,
  );
  window.dispatchEvent(new Event(entryChanged));
};

/** The current entry says something else, and keeps its number. */
export const replaceEntry = (url: URL, state: State = {}) => {
  history.replaceState({ ...state, upkeepEntry: entryHere().number }, "", url);
  window.dispatchEvent(new Event(entryChanged));
};

/** The entry the page loaded on takes a number, unless a reload kept one. */
export const numberEntry = () => {
  if (entryHere().number === undefined)
    history.replaceState(
      { ...history.state, upkeepEntry: Date.now() },
      "",
      location.href,
    );
};

/** A sheet opening takes an entry of its own, over the page or another sheet. */
export const pushSheet = (
  from: string,
  url: URL,
  jump = false,
  chat?: string,
) => {
  pushEntry(url, {
    upkeepSheetFrom: from,
    upkeepSheetDepth: 0,
    upkeepSheetHeight: from === "page" ? 1 : entryHere().height + 1,
    upkeepSheetJump: jump,
    upkeepSheetChat: chat,
  });
};

/** A step further into the open sheet, such as a list's detail, marked for whoever pushed it. */
export const pushDetail = (marks: Record<string, boolean>, url: URL) => {
  const { from, depth, height, chat } = entryHere();

  pushEntry(url, {
    ...marks,
    upkeepSheetFrom: from,
    upkeepSheetDepth: depth + 1,
    upkeepSheetHeight: height + 1,
    upkeepSheetChat: chat,
  });
};

/** Whether the row the sheet was opened at was still to come: it isn't any more, so what's picked from here is the user's own. */
export const spendJump = (url = new URL(location.href)) => {
  const { jump } = entryHere();

  if (jump) replaceEntry(url, { ...history.state, upkeepSheetJump: false });

  return jump;
};

/**
 * A list's row shown as its own page takes an entry, unless it's the row the
 * sheet was opened at, such as by a link to a commit: that keeps to the sheet's
 * entry, so one Back closes it.
 */
export const pushRow = (marks: Record<string, boolean>, url: URL) => {
  if (!spendJump(url)) pushDetail(marks, url);
};
