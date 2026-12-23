/**
 * The history entries a sheet adds over the page's own, so Back closes it and
 * closing it any other way goes back over them. Every entry pushed while a
 * sheet is open goes through here, to keep count.
 */
import { Effect, Option, Schema } from "effect";

const count = Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0)));

const decode = Schema.decodeUnknownOption(
  Schema.Struct({
    upkeepSheetFrom: Schema.optional(Schema.String),
    upkeepSheetDepth: count,
    upkeepSheetHeight: count,
    upkeepSheetJump: Schema.optional(Schema.Boolean),
  }),
);

/**
 * The current entry's place: `from` is what its sheet was opened from (a
 * sheet's id or `page`), absent where the page loaded with it; `depth` counts
 * the entries over the sheet's first, and `height` those over the page's, or
 * over the loaded one. `jump` is set while the row the sheet was opened at is
 * still to be shown.
 */
export const entryHere = () =>
  Option.match(decode(history.state), {
    onNone: () => ({ from: undefined, depth: 0, height: 0, jump: false }),
    onSome: (found) => ({
      from: found.upkeepSheetFrom,
      depth: found.upkeepSheetDepth,
      height: found.upkeepSheetHeight,
      jump: found.upkeepSheetJump === true,
    }),
  });

/** A sheet opening takes an entry of its own, over the page or another sheet. */
export const pushSheet = (from: string, url: URL, jump = false) => {
  history.pushState(
    {
      upkeepSheetFrom: from,
      upkeepSheetDepth: 0,
      upkeepSheetHeight: from === "page" ? 1 : entryHere().height + 1,
      upkeepSheetJump: jump,
    },
    "",
    url,
  );
};

/** A step further into the open sheet, such as a list's detail, marked for whoever pushed it. */
export const pushDetail = (marks: Record<string, boolean>, url: URL) => {
  const { from, depth, height } = entryHere();

  history.pushState(
    {
      ...marks,
      upkeepSheetFrom: from,
      upkeepSheetDepth: depth + 1,
      upkeepSheetHeight: height + 1,
    },
    "",
    url,
  );
};

/**
 * A list's row shown as its own page takes an entry, unless it's the row the
 * sheet was opened at, such as by a link to a commit: that keeps to the sheet's
 * entry, so one Back closes it.
 */
export const pushRow = (marks: Record<string, boolean>, url: URL) => {
  const { from, depth, height, jump } = entryHere();

  if (!jump) return pushDetail(marks, url);

  history.replaceState(
    {
      upkeepSheetFrom: from,
      upkeepSheetDepth: depth,
      upkeepSheetHeight: height,
    },
    "",
    url,
  );
};
